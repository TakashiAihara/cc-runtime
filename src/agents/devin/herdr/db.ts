// hook herdr が sessions.db から引く値。Devin が書いている最中の db なので read-only で開き、lock は持ち時間の中でしか待たない。
// db の場所は ${CHISEL_SESSION_DB} > ${DEVIN_SESSIONS_DIR}/cli/sessions.db > ${XDG_DATA_HOME:-~/.local/share}/devin/cli/sessions.db
// (paths.ts の sessionsDbPath)。DEVIN_SESSION_STORE=files は sqlite を使わないので、開けない → 「db 由来の値が無い」経路に乗る。
//
// Python 版との違い: python は mode=ro で開けない (WAL の db で -shm が無いなど) とき immutable=1 に落としていたが、
// ここは落とさず、read-only で開けなければ「読めない」(一時障害) として扱う (理由は sessions-db.ts)。
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { sessionsDbPath } from "../paths.ts";
import { openSessionsDb } from "../sessions-db.ts";
import type { Hk } from "./hk.ts";

/** session_info の答え。title が空・prompts が 0 でも「データ無し」として返す */
export type SessionInfo = { title?: string; createdAt?: number; prompts?: number };

function connect(hk: Hk): Database | undefined {
  return openSessionsDb(sessionsDbPath(hk.env), Math.min(2, Math.max(0.1, hk.remaining())) * 1000);
}

function setBusy(db: Database, sec: number): void {
  db.run(`pragma busy_timeout=${Math.max(1, Math.floor(sec * 1000))}`);
}

function close(db: Database): void {
  try {
    db.close();
  } catch {
    // 閉じられなくてもよい
  }
}

/**
 * sessions.db から title / prompt の数 / 始まった時刻を引く。
 *   SessionInfo  正常 (title / prompts が無くても、行が無くても「データ無し」で返す。呼び手は clear の経路へ)
 *   null         db が開けない・query が投げた等のインフラ失敗 (呼び手は db 由来の値を触らない。一時的な失敗で表示を
 *                clear → 復帰の flicker にしない)
 * title と prompt の集計は別々に失敗させる (prompt_history 側のスキーマずれで title まで捨てない)。列の型も信用せず typeof で絞る。
 * 各 query の前に busy_timeout を残りの持ち時間で更新し、lock 待ちが持ち時間を超えて引きずらないようにする
 */
export function sessionInfo(hk: Hk, sid: string): SessionInfo | null {
  if (sid === "") return {};
  if (hk.remaining() < 0.2) return null;
  const db = connect(hk);
  if (db === undefined) return null;
  const info: SessionInfo = {};
  let row: unknown[] | undefined;
  try {
    setBusy(db, hk.remaining());
    row = db.query("select title, created_at from sessions where id=?").values(sid)[0];
  } catch {
    // query 自体の失敗 (lock の残り・スキーマの改名・sqlite でないファイルなど。開けるかは最初の読みでしか分からない) は
    // 「データ無し」ではなくインフラの失敗
    close(db);
    return null;
  }
  if (row !== undefined) {
    const [title, created] = row;
    info.title = typeof title === "string" ? title : "";
    info.createdAt = typeof created === "number" ? created : 0;
  }
  info.prompts = 0;
  if (hk.remaining() > 0.2) {
    try {
      setBusy(db, hk.remaining());
      const n = db.query("select count(*) from prompt_history where session_id=? and is_shell=0").values(sid)[0]?.[0];
      info.prompts = typeof n === "number" ? n : 0;
    } catch {
      info.prompts = 0;
    }
  }
  close(db);
  if (!info.title && !info.prompts) return {};
  return info;
}

/** sessions.db から session_id=? の 1 行を引く (sql の ? は全部 sid)。読めなければ undefined。lock は hk.dbWait までしか待たない */
function dbRow(hk: Hk, sid: string, name: string, sql: string, nparams = 1): unknown[] | undefined {
  if (sid === "" || hk.remaining() < 0.2) return undefined;
  const db = connect(hk);
  if (db === undefined) return undefined;
  try {
    setBusy(db, Math.min(hk.dbWait, hk.remaining()));
    return db.query(sql).values(...Array<string>(nparams).fill(sid))[0];
  } catch (e) {
    hk.log(`${name}: ${e instanceof Error ? e.name : "Error"}`);
    return undefined;
  } finally {
    close(db);
  }
}

function dbText(hk: Hk, sid: string, name: string, sql: string, nparams = 1): string {
  const v = dbRow(hk, sid, name, sql, nparams)?.[0];
  return typeof v === "string" ? v : "";
}

/** この session の最後の人の入力 (shell の入力を除く)。読めなければ空 */
export function lastPrompt(hk: Hk, sid: string): string {
  return dbText(hk, sid, "_last_prompt", "select content from prompt_history where session_id=? and is_shell=0 order by id desc limit 1");
}

/**
 * この session の (prompt_history の最大 id, message_nodes の最大 row_id) を比べられる形にしたもの。どちらかが進めば
 * 新しい入力か応答があったということで、同じ文面の入力を出し直した場合も変わる。読めなければ undefined
 */
export function generation(hk: Hk, sid: string): string | undefined {
  const row = dbRow(
    hk,
    sid,
    "_generation",
    "select (select max(id) from prompt_history where session_id=?), (select max(row_id) from message_nodes where session_id=?)",
    2,
  );
  return row === undefined ? undefined : JSON.stringify(row);
}

// resume のたびに devin が末尾へ足す system の行 (数えない)
const RESUME_ROWS =
  "json_extract(chat_message, '$.role') IS 'system' AND (" +
  "instr(coalesce(json_extract(chat_message, '$.content'), ''), '<system_info>')=1" +
  " OR instr(coalesce(json_extract(chat_message, '$.content'), ''), '<available_skills>')=1" +
  " OR instr(coalesce(json_extract(chat_message, '$.content'), ''), '<rules ')=1)";
// assistant の最終文 (本文が空でない文字列で tool_calls が無い行)
const FINAL_REPLY =
  "json_extract(chat_message, '$.role') IS 'assistant'" +
  " AND json_type(chat_message, '$.content') IS 'text'" +
  " AND json_extract(chat_message, '$.content')<>''" +
  " AND coalesce(json_array_length(chat_message, '$.tool_calls'), 0)=0";

/**
 * この session の最後の message node が assistant の最終文ならその本文。そうでなければ空。resume の SessionStart が、
 * 止まった時の応答を Stop の payload の代わりに引くために使う。
 * 最後の node だけを見るのは、ターンの終わりの状態だけが「止まった時の応答」だから。最後の入力の後に tool の呼び出しや結果が
 * 続いていれば、前の本文は途中経過 (「CI を待ちます」と書いて tool を呼んだ後に落ちた) で、入力に答えていないターンなら
 * 最後の node は入力か tool で、前のターンの報告も拾わない。
 * 数えない (飛ばす) のは、devin が resume のたびに末尾へ足す system の行だけ: content が <system_info> / <available_skills> /
 * <rules で始まるもの。数えると resume した session は必ず ❔ になる (2026-11-29 の開発機の db で、最後が system の 65 本中 45 本が
 * system_info / available_skills で、その手前は 30 本が最終文)。
 * それ以外の system の行 (エラー・[Response interrupted by user]・知らないもの) と、壊れた JSON / オブジェクトでない行 /
 * role の無い行は最後の node として数え、外側の検査で落ちて ❔ になる (読めない行を飛ばして古い本文を拾わない)。
 * json_extract は壊れた JSON で例外になるので、どの式も CASE で json_valid を通ってから評価する。読めなくても空
 */
export function lastAssistantText(hk: Hk, sid: string): string {
  return dbText(
    hk,
    sid,
    "_last_assistant_text",
    "select json_extract(chat_message, '$.content') from message_nodes" +
      " where session_id=? and row_id=(select max(row_id) from message_nodes where session_id=?" +
      ` and not case when json_valid(chat_message) then (${RESUME_ROWS}) else 0 end)` +
      ` and case when json_valid(chat_message) then (${FINAL_REPLY}) else 0 end`,
    2,
  );
}

/**
 * db 由来の値が永続的に取れないか。files backend (DEVIN_SESSION_STORE=files。config.json の session_store でも同じ症状) か、
 * 解決した db のファイル自体が無いとき true。ファイルがあるのに開けない・読めない・lock 中なのは一時障害の可能性があるので false
 * (title を clear → 復帰の flicker に巻き込まない)
 */
export function dbPermanentlyAbsent(hk: Hk): boolean {
  if (hk.env.DEVIN_SESSION_STORE === "files") return true;
  try {
    return !existsSync(sessionsDbPath(hk.env));
  } catch {
    return false;
  }
}
