// SessionStart: 依頼元のセッションを ccx の metadata requested-by=<host>:<親 session id> として刻む。
//
// 値は起動した側 (bin/spawn-task) が env CCX_REQUESTED_BY で渡す。子の session id は起動するまで決まらないので、
// 親からは子の状態に書けず、子が自分に書く。
// 使い道は照会や返事の宛先を id で引くこと (名前で ListAgents を探さずに済む)。返すかどうかはこれでは決めない。
//
// 書くのは source=startup のときだけ。env は起動したプロセスが生きている間ずっと残るので、同じプロセスの中で
// /resume・/clear・compact の後にも同じ値が見える。startup 以外で書くと、別セッションの依頼元を上書きする。
// 既知の制約: 子が hook の効く claude (claude -p 等) を起動すると、env を継いだ子孫はどれも startup として
// 祖父母を依頼元に書く。値を見て自動で動く処理は無いので、1 回きりのトークンや親プロセスの判定は持たない。
//
// center が答えないと ccx は数秒待つので、起動を待たせないよう書き込みは切り離す (自分を `__bg` で起こし直し、
// そちらが ccx を待って失敗を log に残す)。切り離した側の出力は捨てる: hook の stdout を握ったまま残ると、
// 読む側 (Claude Code) が EOF まで待つ。書けなかったときはセッションを止めず、log に残す。
import { appendFileSync, mkdirSync } from "node:fs";
import type { Handler } from "../../../core/io.ts";
import { type Json, parseJson } from "../../../core/payload.ts";
import { homeOf, runTimed, selfCommand, spawnDetached } from "../../../core/proc.ts";
import { pyRstrip } from "../../../core/text.ts";

const VALUE_RE = /^[A-Za-z0-9._-]+:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** 切り離した書き込みの入口 (settings.json からは呼ばない) */
const BG = "__bg";

const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
/** log は 1 件 1 行のタブ区切り。値はまだ検査前なので改行とタブを潰してから書く */
const flat = (s: string) => s.replace(/[\n\t]/g, " ");

function fail(home: string, msg: string): void {
  const log = `${home}/.claude/requested-by.log`;
  try {
    mkdirSync(log.slice(0, log.lastIndexOf("/")), { recursive: true });
    appendFileSync(log, `${now()}\tfailed\t${msg}\n`);
  } catch {
    // log も書けない。セッションは止めない
  }
}

/** jq の @tsv が文字列に掛ける escape */
const tsvEscape = (s: string) => s.replace(/\\/g, "\\\\").replace(/\t/g, "\\t").replace(/\n/g, "\\n").replace(/\r/g, "\\r");

/**
 * jq の `[.source // "", .session_id // ""] | @tsv` と同じ読み方。読めない (JSON でない・object でない・
 * 値が object / array) なら undefined
 */
function parseFields(text: string): [string, string] | undefined {
  // 空の入力では jq は何も出さない
  const input = parseJson(text);
  if (input === undefined) return undefined;
  if (input !== null && (typeof input !== "object" || Array.isArray(input))) return undefined;
  const field = (v: Json | undefined): string | undefined => {
    if (v === undefined || v === null || v === false) return "";
    if (typeof v === "string") return tsvEscape(v);
    if (typeof v === "number" || v === true) return String(v);
    return undefined;
  };
  const src = field(input === null ? undefined : input.source);
  const id = field(input === null ? undefined : input.session_id);
  return src === undefined || id === undefined ? undefined : [src, id];
}

export const requestedBy: Handler = async (ctx) => {
  const env = ctx.env;
  const home = homeOf(env);
  if (ctx.argv[0] === BG) {
    // 切り離された側: ccx の終わりを待ち、失敗なら stderr を 1 行に潰して残す
    const [, id = "", value = ""] = ctx.argv;
    const r = await runTimed(["ccx", "session", "meta", "set", `requested-by=${value}`, id], { env, captureStderr: true });
    if (r.exitCode !== 0) fail(home, `${id}\t${value}\t${flat(pyRstrip(r.stderr, "\n"))}`);
    return 0;
  }

  const requested = env.CCX_REQUESTED_BY ?? "";
  if (requested === "") return 0;
  const fields = parseFields(await ctx.stdin());
  if (fields === undefined) {
    fail(home, `cannot parse hook input (jq)\t${flat(requested)}`);
    return 0;
  }
  const [src, id] = fields;
  if (src !== "startup") return 0;
  if (id === "") {
    fail(home, `no session_id in hook input\t${flat(requested)}`);
    return 0;
  }
  // host の文字種はバイトで見る (ロケールで é が [A-Za-z] に当たらないように)。JS の正規表現はロケールに依らない
  if (!VALUE_RE.test(requested)) {
    fail(home, `${id}\tmalformed value ${flat(requested)}`);
    return 0;
  }
  // session id は ccx が小文字に揃えて持つので、値の id 側も小文字にする (host はそのまま)
  const colon = requested.indexOf(":");
  const value = `${requested.slice(0, colon)}:${requested.slice(colon + 1).replace(/[A-F]/g, (c) => c.toLowerCase())}`;
  await spawnDetached([...selfCommand(), "hook", "requested-by", BG, id, value], { env, newSession: false });
  return 0;
};
