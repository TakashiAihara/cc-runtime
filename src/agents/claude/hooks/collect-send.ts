// hook の payload をマスクしてから収集基盤 (Vector) に送る。shell 版 hook-scripts/collect-send.sh。
// 28 個の event の入口と hook-run が同じことをするので 1 か所にまとめている。理由は送る前のマスクを 1 か所に置くため
// (同じマスク処理を何か所にも複製すると、必ずどれかが腐る)。
//
// マスクできなかった payload は送らない。収集が 1 件欠けるほうが、秘密が機械の外に出るより軽い。
// 送信そのものの失敗は黙って捨てる (収集は関門ではないので、非 0 を返すと PreToolUse では tool 呼び出しが止まりうる)。
//
// 宛先は env CLAUDE_HOOKS_VECTOR_URL で渡す。収集基盤の在りかは使う人ごとに違うので既定は持たず、未設定・空なら何も送らない。
import type { Ctx, Handler } from "../../../core/io.ts";
import { absoluteHome, homeOf } from "../../../core/proc.ts";
import { pyTryLoads, WALKED_MAX_DEPTH } from "../../../core/py-json-loads.ts";
import { hasLoneSurrogate, isDict, type PyDict, type PyVal } from "../../../core/py-value.ts";
import { chompAll } from "../../../core/shell-env.ts";
import { pyStrip } from "../../../core/text.ts";
import { jqCompact } from "./collect-jq.ts";
import { Redactor } from "./collect-redact.ts";
import { secretsEnvGet } from "./collect-secrets.ts";
import { redactMapPath } from "./redact-hook.ts";

type Env = Readonly<Record<string, string | undefined>>;

/** hook-run の record の stdout / stderr を切る長さ (byte) */
const CUT_BYTES = 2048;

/** date -u +%Y-%m-%dT%H:%M:%SZ */
export function isoSecondsUtc(d = new Date()): string {
  return `${d.toISOString().slice(0, 19)}Z`;
}

/** $(cmd) と同じく、末尾の改行を落とした stdout。走らなければ空 */
function capture(argv: string[], env: Env): string {
  try {
    const r = Bun.spawnSync(argv, { env: { ...env }, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    return chompAll(r.stdout.toString());
  } catch {
    return "";
  }
}

/**
 * 先頭 n byte に収まるところまで、文字の境目で切る (jq の cut と同じ)。
 * 先頭 n 文字は n byte 以上あるので、全体を数える前にそこまで絞る
 */
export function cutUtf8(s: string, n: number): string {
  let bytes = 0;
  let out = "";
  let count = 0;
  for (const ch of s) {
    if (count++ >= n) break;
    const c = ch.codePointAt(0)!;
    const w = c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
    if (bytes + w > n) break;
    bytes += w;
    out += ch;
  }
  return out;
}

/** redact-payload.py: payload 全体をマスクする。マスクできなければ undefined (送らない) */
function mask(input: string, env: Env): PyDict | undefined {
  // Python の str.strip() で空なら JSON として読まずに失敗
  if (pyStrip(input) === "") return undefined;
  // payload.get(...) は dict でなければ AttributeError。Python 版はそこで落ち、送らなかった
  const payload = pyTryLoads(input, { depth: WALKED_MAX_DEPTH });
  if (!isDict(payload)) return undefined;
  let masked: PyVal;
  try {
    masked = new Redactor(env, redactMapPath(payload, env)).redactValue(payload);
  } catch {
    return undefined;
  }
  // 対になっていない surrogate は Python が UTF-8 に書き出せず落ちる。同じく送らない
  if (!isDict(masked) || hasLoneSurrogate(masked)) return undefined;
  return masked;
}

/** jq の段: _collected_at と _host を足し、hook-run の record は stdout / stderr を 2048 byte に切る */
function finish(masked: PyDict, host: string, ts: string): PyDict {
  // `. + {...}` と同じく、既にある key は位置を保って値だけ替える
  masked.set("_collected_at", ts);
  masked.set("_host", host);
  // 切り詰めはマスクの後: 先に切ると境界をまたぐ token が半端な断片になってルールに当たらず、そのまま送られる
  if (masked.get("_kind") === "hook_result") {
    for (const k of ["stdout", "stderr"]) {
      const v = masked.get(k);
      if (typeof v === "string") masked.set(k, cutUtf8(v, CUT_BYTES));
    }
  }
  return masked;
}

/**
 * payload を 1 件送る。何があっても投げない (送れなかったら捨てる)。
 * curl を待つ (最大 --max-time 5 秒)。待たせたくない呼び手は切り離したプロセスから呼ぶ
 */
export async function collectSend(input: string, env: Env): Promise<void> {
  try {
    const url = env.CLAUDE_HOOKS_VECTOR_URL;
    if (!url) return;
    // 受け口の Bearer token。env が空なら secrets.env (claude-mcp-secrets-sync) をその都度読む。
    // 無ければヘッダを付けずに送る (認証を掛ける前の Vector はそれで受け、掛けた後は 401 で落ちるだけ)
    const home = absoluteHome(homeOf(env));
    const token = env.CLAUDE_HOOKS_VECTOR_TOKEN || (home !== undefined ? secretsEnvGet(home, "CLAUDE_HOOKS_VECTOR_TOKEN") : undefined) || "";
    const masked = mask(input, env);
    if (masked === undefined) return;
    const body = jqCompact(finish(masked, capture(["hostname"], env), isoSecondsUtc()));
    const curl = Bun.which("curl", { PATH: env.PATH ?? "" });
    if (curl === null) return;
    // token は stdin 経由 (-H @-) で渡す。引数に置くと ps から全ユーザーに見える。
    // token が空なら stdin も空になり、curl はヘッダを足さない (curl 7.55+)
    const proc = Bun.spawn(
      [
        curl,
        "-s",
        "-o",
        "/dev/null",
        "--connect-timeout",
        "1",
        "--max-time",
        "5",
        "-X",
        "POST",
        url,
        "-H",
        "Content-Type: application/json",
        "-H",
        "@-",
        "--data-raw",
        body,
      ],
      {
        argv0: "curl",
        env: { ...env },
        stdin: new Blob([token ? `Authorization: Bearer ${token}` : ""]),
        stdout: "inherit",
        stderr: "inherit",
      },
    );
    await proc.exited;
  } catch {
    // 送れなかった (argv が長すぎて exec が E2BIG で落ちた場合も含む)。収集は関門ではないので捨てる
  }
}

/** `cc-runtime hook collect-send [payload]`: 引数が空なら stdin を読む */
export const collectSendHook: Handler = async (ctx: Ctx) => {
  const arg = ctx.argv[0];
  const input = arg ? arg : chompAll(await ctx.stdin());
  await collectSend(input, ctx.env);
  return 0;
};
