// Devin の Stop hook: 「done」の合図のあとの marker の付け忘れを 1 回だけ押し戻す。
//
// devin/rules/reporting.md の Wrap-up は、ユーザーがスコープの終わりを合図した ("done" / "終わり") とき、残りが無ければ
// `devin-session-done on` で 🏁 の marker を立てる決まり。ただ実行は agent の記憶頼みで、報告を書いて終わる前に立て忘れることがある。
// この hook は Stop で次の全部が成り立つときだけ `{"decision":"block","reason":...}` を返して続けさせる:
//   1. stop_hook_active が無い (押し戻しは 1 turn に 1 回)
//   2. sessions.db の prompt_history の、人の最新の入力 (is_shell=0) が done の合図
//   3. ${XDG_STATE_HOME:-~/.local/state}/devin/session-done/<sid> が無い (もう立っていれば何もしない)
//   4. session-remaining --json が remaining 0 / undecided false / cleanup 空 / kaneo のコメントを全部読めた
//      (読めない・残っている・判断できないときは押し戻さない = fail-open)
// 祖先の devin が -p / --print (非対話) なら最初に抜ける。どこで失敗しても session を止める向きには壊れない (exit 0)。
//
// session-remaining は KANEO_API_KEY が要るので `inf-run --only KANEO_API_KEY --` で呼ぶ。inf-run は ~/.local/bin → PATH の順に引き、
// session-remaining は claude-config の live clone の bin/ のものを使う (Python 版は script の隣を見ていた)。
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isFile } from "../../../core/fsx.ts";
import { computeHumanId } from "../../../core/human-id.ts";
import type { Ctx, Handler } from "../../../core/io.ts";
import { liveCloneDir } from "../../../core/live-clone.ts";
import { parseJson, type Json } from "../../../core/payload.ts";
import { homeOf, runTimed, which } from "../../../core/proc.ts";
import { pyDumps } from "../../../core/py-json.ts";
import { pyTruthy } from "../../../core/text.ts";
import { sessionDoneFlagPath, sessionsDbPath } from "../paths.ts";
import { devinIsPrintMode } from "../print-mode.ts";
import { openSessionsDb } from "../sessions-db.ts";

type Env = Ctx["env"];

// ── done の合図 ─────────────────────────────────────────
// 判定は意図して荒い。押し戻しは agent が文脈を見て「合図ではない」と言える soft なもので、外したときの損は 1 往復。
// 取りこぼすと marker が立たないまま終わるので、境界は広めに取る。
//   - 強い合図 (done / retro / wrap up / 振り返り) は文中どこでも。\b は ASCII の単語の境目 (「doneです」も合図にする)
//   - 「終わり / おわり」は文末の側だけ (「ログの終わりを確認して」のような依頼を拾わない)
//   - 否定・継続・質問の語がどこかにあれば合図にしない
const SIGNAL_STRONG = /(\bdone\b|\bretro\b|wrap[ \t\n\r\f\v_-]*up|振り返り)/i;
const SIGNAL_TAIL = /(終わり|おわり)[かなですだで。．.!！?？\s]*$/;
// 「確認」は依頼の形だけを止める (「確認できました」のような完了の報告で本物の合図を落とさない)。
// 裸の「ない」も外す (「問題ないです、done で」を落とさない)。done を直に打ち消す形だけを残す
const NOT_DONE = new RegExp(
  "(まだ|やめ|待って|ちょっと|あとで|あとまわし" +
    "|continue|続け|つづけ|続き|つづき|もう少し|再開|resume" +
    "|status|ステータス|状況|どうなって|どうなった|教えて|忘れ" +
    "|じゃない|ではない|じゃなくて|ではなくて|できない|できません" +
    "|わからない|分からない" +
    "|確認して|確認したい|確認お願い|確認をお願い|確認中|要確認)",
  "i",
);

/** prompt_history の内容が done の合図か */
export function isDoneSignal(text: string): boolean {
  const t = text.trim();
  if (t === "") return false;
  if (NOT_DONE.test(t)) return false;
  return SIGNAL_STRONG.test(t) || SIGNAL_TAIL.test(t);
}

/** この session の、人の最後の入力 (shell の入力を除く)。読めなければ空 */
function lastPrompt(env: Env, sid: string): string {
  const path = sessionsDbPath(env);
  if (!existsSync(path)) return "";
  const db = openSessionsDb(path, 2000);
  if (db === undefined) return "";
  try {
    const row = db
      .query("select content from prompt_history where session_id=? and is_shell=0 order by id desc limit 1")
      .get(sid) as { content?: unknown } | null;
    return row !== null && typeof row.content === "string" ? row.content : "";
  } catch {
    return "";
  } finally {
    try {
      db.close();
    } catch {
      // 閉じられなくてもよい
    }
  }
}

/** ~/.local/bin/<name> があればそれ、無ければ PATH から。HOME が相対なら live clone も引けず、呼び手が先に抜けるので走らない */
function tool(env: Env, name: string): string | undefined {
  const local = join(homeOf(env), ".local", "bin", name);
  if (isFile(local)) return local;
  return which(name, env);
}

type Remaining = { data: Json; err?: undefined } | { data?: undefined; err: string | undefined };

/** session-remaining --json を inf-run --only KANEO_API_KEY 経由で叩く */
async function remaining(env: Env, sid: string): Promise<Remaining> {
  const inf = tool(env, "inf-run");
  const live = liveCloneDir(homeOf(env));
  if (inf === undefined || live === undefined) return { err: "session-remaining / inf-run が見つからない" };
  const binDir = join(live, "bin");
  const script = join(binDir, "session-remaining");
  if (!isFile(script)) return { err: "session-remaining / inf-run が見つからない" };
  // 6 文字の sid は payload の session_id から導く (cc-sid と同じ導き方)。親の agent から継いだ env に左右されない
  const inner = [script, "--json", "--sid", computeHumanId(sid), "--session", sid];
  // session-remaining の中 (notes-dir / cc-sid / gh) が親の agent の session の env を拾うと、別の session の判断キューを
  // 読んでしまうので落とす。PATH は同じ install の道具 (live clone の bin/) を先に引く
  const childEnv: Record<string, string | undefined> = { ...env };
  delete childEnv.CLAUDE_CODE_SESSION_ID;
  delete childEnv.DEVIN_SESSION_ID;
  childEnv.PATH = `${binDir}:${env.PATH ?? ""}`;
  const r = await runTimed([inf, "--only", "KANEO_API_KEY", "--", ...inner], {
    env: childEnv,
    timeoutSec: 90,
    captureStdout: true,
    captureStderr: true,
  });
  if (r.notFound) return { err: "session-remaining が実行できない" };
  if (r.exitCode !== 0) return { err: `session-remaining exit ${r.exitCode}: ${r.stderr.trim().slice(0, 200)}` };
  const data = parseJson(r.stdout);
  if (data === undefined) return { err: "session-remaining の出力が JSON でない" };
  if (data === null || typeof data !== "object" || Array.isArray(data)) return { err: "session-remaining の出力が object でない" };
  return { data };
}

/**
 * Wrap-up の「残り無し」と同じ判定: remaining が 0、判断できないでない、片付けの残りも無く、kaneo のコメントを全部読めた
 * (kaneo_comments_reason が null でなければ一部を読めておらず、remaining が少なく出ている)。
 * remaining・undecided・cleanup が欠けていたら残り無しと読まない。kaneo_comments_reason は欠けていれば null と同じ
 * (Python 版の d.get(...) is None と同じ)。remaining は Python の == 0 と同じく false も 0 と読む
 */
function isClean(d: Json): boolean {
  if (d === null || typeof d !== "object" || Array.isArray(d)) return false;
  const cleanup = d.cleanup;
  const kaneo = d.kaneo_comments_reason;
  return (
    (d.remaining === 0 || d.remaining === false) &&
    d.undecided === false &&
    Array.isArray(cleanup) &&
    cleanup.length === 0 &&
    (kaneo === undefined || kaneo === null)
  );
}

const REASON =
  "ユーザーはこのセッションのスコープ終了 (done / 終わり) を合図していますが、" +
  "done marker が未設定です。devin/rules/reporting.md の Wrap-up に従ってください: " +
  "セッションの学びを恒久的な場所へ配線し、残タスクが本当に無いことを確認したら " +
  "`devin-session-done on` を実行してから終了報告してください。" +
  "残タスク・判断待ち・未回答の質問が残っている、またはこの合図が誤検知 " +
  "(done が別の意味で使われた等) だと判断した場合は、報告にその旨を 1 行書いて " +
  "marker は立てずに終了してください。この差し戻しは 1 ターンに 1 回だけです。";

async function guard(ctx: Ctx): Promise<number> {
  const payload = parseJson(await ctx.stdin());
  if (payload === undefined || payload === null || typeof payload !== "object" || Array.isArray(payload)) return 0;
  if (payload.hook_event_name !== "Stop") return 0;
  if (pyTruthy(payload.stop_hook_active)) return 0;
  if (devinIsPrintMode()) return 0;
  const raw = payload.session_id;
  const sid = typeof raw === "string" ? raw : "";
  // 印字できる ASCII 以外の sid は弾く (実の sid は ASCII の slug。flag の名前と揃えるため)
  if (sid === "" || !/^[\x20-\x7e]+$/.test(sid)) return 0;
  const flag = sessionDoneFlagPath(ctx.env, sid);
  if (flag === undefined || existsSync(flag)) return 0;
  if (!isDoneSignal(lastPrompt(ctx.env, sid))) return 0;
  const r = await remaining(ctx.env, sid);
  if (r.data === undefined) {
    // 一度も効かないまま気づけないことの無いよう、理由は stderr に残す
    if (r.err) ctx.err(`devin-done-guard: session-remaining を読めず通す: ${r.err}\n`);
    return 0;
  }
  if (!isClean(r.data)) return 0;
  ctx.out(`${pyDumps({ decision: "block", reason: REASON })}\n`);
  return 0;
}

export const doneGuard: Handler = async (ctx) => {
  try {
    return await guard(ctx);
  } catch {
    // session を止める向きには壊れない
    return 0;
  }
};
