// Stop: kaneo のタスクに一度も attach していないセッションを、1 セッションに 1 回だけ押し戻す。
// claude-config の hook-scripts/kaneo-attach-nudge.py を移したもの。
//
// 利用者のルール (global CLAUDE.md の kaneo 節) は、対話セッションに、依頼の規模に関係なく最初の作業の前に
// `kaneo session attach <N>` を求める。2026-12-06 に開発機で直近 14 日を測ると、対話セッション 253 件のうち 110 件が
// 最初の turn で attach していなかった。文章のルールだけでは守られないので、Stop で機械的に確かめる。
//
// Stop のたびに、セッションごとの marker (`${XDG_STATE_HOME:-$HOME/.local/state}/claude-kaneo-attach-nudge/<session_id>`) を見る。
// あれば何もしない。無ければ `kaneo session status --json` で、このセッションが今 task を持つか、過去に持ったか (history) を
// 確かめる。どちらも無いときだけ、marker に `nudged` を先に書いてから `{"decision": "block", "reason": ...}` を返し、
// モデルに attach させてから turn を終えさせる。押し戻しは 1 セッションに 1 回。marker があるので、以後の Stop は stat 1 回で
// 終わり、kaneo は呼ばない。90 日より古い marker は、どれかのセッションが marker を書くときに消す。
//
// `unknown` もそのセッションでは恒久。kaneo が無い・起動できない・時間切れ・非 0 で終わる・想定外の出力は、そのセッションでは
// 続くと見ている (kaneo session status はローカルの記録を読む)。やり直すと Stop のたびに警告が出て、時間切れなら 5 秒ずつ待つ。
//
// これは注意を促す nudge で、安全の境界ではない。入力が壊れていても、kaneo が無い・遅い・壊れていても、予期しない例外でも、
// 何も出さずに exit 0 で通す (fail open)。止めるのは marker を書けた `nudged` の 1 回だけ。marker を書けないまま止めると、
// 以後の Stop で毎回止めかねないので、そのときは止めない。
//
// 対象外: 他の Stop hook が既に押し戻した Stop (stop_hook_active)、`claude -p` の子 (CLAUDE_CODE_ENTRYPOINT が cli 以外)、
// cloud セッション、retro の fork、手動の逃げ道の `KANEO_ATTACH_NUDGE_DISABLE=1`。
//
// Python 版と同じ結果にするため: 入力と kaneo の出力は python の json.loads(bytes) と同じく読み (NaN を受け、BOM を外す)、
// 押し戻しは python の json.dumps (ensure_ascii) の形で出す。kaneo / git は python の subprocess と同じ PATH の探し方で起こし
// (core/py-subprocess.ts)、起動できないときの理由も python の文言 (`[Errno 8] Exec format error: 'kaneo'`) で出す。
import { lstatSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { exists, isDir } from "../../../core/fsx.ts";
import type { Handler } from "../../../core/io.ts";
import { PyError } from "../../../core/py-error.ts";
import { pyDumpsAscii } from "../../../core/py-json.ts";
import { pyTryLoads } from "../../../core/py-json-loads.ts";
import { expanduser, pathJoin, pathSplit } from "../../../core/py-os.ts";
import { pyOsError, pyPopen } from "../../../core/py-subprocess.ts";
import { isDict, type PyVal } from "../../../core/py-value.ts";
import { decodeUtf8, pyStrip, pyTruthy } from "../../../core/text.ts";

const SESSION_ID_RE = /^[A-Za-z0-9-]{1,128}$/;
const STATE_DIR_NAME = "claude-kaneo-attach-nudge";
const PRUNE_SECONDS = 90 * 24 * 60 * 60;
const KANEO_TIMEOUT = 5;
const GIT_TIMEOUT = 3;

// 許可する形を列挙するのは、URL の変な形で広がらないため。パターンで判定すると、変な形に当たり続けた
const VAULT_ORIGINS = new Set([
  "https://github.com/takashiaihara/vault",
  "git@github.com:takashiaihara/vault",
  "ssh://git@github.com/takashiaihara/vault",
]);

const REASON =
  "[kaneo-attach] このセッションはまだ kaneo のタスクに attach していません。" +
  " global CLAUDE.md の kaneo 節は、依頼の規模に関係なく最初の作業の前に主題 1 件をタスクにして" +
  " kaneo session attach することを求めています" +
  " (「軽い質問だから kaneo も記録も省く」は自己反証の表で退けた言い訳です)。" +
  " 既存のタスクを探して attach するか、無ければ作って attach し、何をしたかを 1 行報告してから turn を終えてください。" +
  " 既存のタスクの担当セッションが生きているなら attach せず、材料をその担当に渡したことを 1 行報告して終えてください。";
const VAULT_REASON =
  " vault の作業なので、チャットで答えた調査も vault の md に書いて PR にします。";

type Env = Readonly<Record<string, string | undefined>>;

/** os.makedirs(name, mode, exist_ok=True)。途中の dir は既定の mode (0o777)、最後だけ mode */
function makedirs(name: string, mode = 0o777): void {
  let [head, tail] = pathSplit(name);
  if (tail === "") [head, tail] = pathSplit(head);
  if (head !== "" && tail !== "" && !exists(head)) {
    try {
      makedirs(head);
    } catch (e) {
      if (!(e instanceof PyError && e.name === "FileExistsError")) throw e;
    }
    if (tail === ".") return;
  }
  try {
    mkdirSync(name, { mode });
  } catch (e) {
    if (!isDir(name)) throw pyOsError(e, name);
  }
}

function writeMarker(stateDir: string, sessionId: string, content: string): void {
  makedirs(stateDir, 0o700);
  const p = pathJoin(stateDir, sessionId);
  try {
    writeFileSync(p, content);
  } catch (e) {
    throw pyOsError(e, p);
  }
}

/** 90 日より古い marker を消す。失敗は飲む */
function prune(stateDir: string): void {
  const cutoff = Date.now() / 1000 - PRUNE_SECONDS;
  let names: string[];
  try {
    names = readdirSync(stateDir);
  } catch {
    return;
  }
  for (const name of names) {
    const p = pathJoin(stateDir, name);
    try {
      const st = lstatSync(p);
      if (st.isFile() && st.mtimeMs / 1000 < cutoff) unlinkSync(p);
    } catch {
      // 先に消えた・読めない
    }
  }
}

type Out = { err(s: string): void };

const warn = (out: Out, msg: string) => out.err(`kaneo-attach-nudge: ${msg}\n`);

/** marker を書けたら true。書けなければ理由を stderr に 1 行出して false */
function record(out: Out, stateDir: string, sessionId: string, content: string): boolean {
  try {
    writeMarker(stateDir, sessionId, content);
  } catch (e) {
    if (!(e instanceof PyError) || !isOsErrorName(e.name)) throw e;
    warn(out, `marker を書けません (${e.message})`);
    return false;
  }
  prune(stateDir);
  return true;
}

const OS_ERRORS = new Set([
  "OSError", "FileNotFoundError", "PermissionError", "FileExistsError", "IsADirectoryError", "NotADirectoryError",
  "BlockingIOError", "ChildProcessError", "BrokenPipeError", "ConnectionAbortedError", "ConnectionRefusedError",
  "ConnectionResetError", "InterruptedError", "ProcessLookupError", "TimeoutError",
]);
const isOsErrorName = (n: string) => OS_ERRORS.has(n);

/** run_limited: (終了コード, stdout)。時間切れは子を process group ごと SIGKILL して undefined */
async function runLimited(argv: string[], timeout: number, env: Env): Promise<{ code: number; out: Uint8Array } | undefined> {
  const r = await pyPopen(argv, { env, stdin: "ignore", captureStdout: true, newSession: true, timeoutSec: timeout, killOnTimeout: "group" });
  return r.timedOut ? undefined : { code: r.returncode, out: r.stdout };
}

async function isVault(cwd: string, env: Env): Promise<boolean> {
  try {
    const r = await runLimited(["git", "-C", cwd, "remote", "get-url", "origin"], GIT_TIMEOUT, env);
    let origin = pyStrip(decodeUtf8(r?.out ?? new Uint8Array())).toLowerCase();
    if (origin.endsWith(".git")) origin = origin.slice(0, -4);
    return VAULT_ORIGINS.has(origin);
  } catch {
    return false;
  }
}

/** held (task を持つ・持っていた) か、判定できないときは理由 */
async function kaneoState(sessionId: string, env: Env): Promise<{ held: boolean } | { why: string }> {
  let r: { code: number; out: Uint8Array } | undefined;
  try {
    r = await runLimited(["kaneo", "session", "status", "--json"], KANEO_TIMEOUT, { ...env, KANEO_SESSION_ID: sessionId });
  } catch (e) {
    if (e instanceof PyError && isOsErrorName(e.name)) return { why: `kaneo を起動できませんでした (${e.message})` };
    throw e;
  }
  if (r === undefined) return { why: `kaneo session status が ${KANEO_TIMEOUT} 秒で終わりませんでした` };
  if (r.code !== 0) return { why: `kaneo session status が exit ${r.code} で終わりました` };
  const data = pyTryLoads(r.out);
  if (data === undefined) return { why: "kaneo session status の出力が JSON ではありません" };
  if (!isDict(data) || !data.has("attached") || !Array.isArray(data.get("history"))) {
    return { why: "kaneo session status の出力に attached / history (list) がありません" };
  }
  const attached = data.get("attached");
  if (attached !== null && !isDict(attached)) return { why: "kaneo session status の attached が null でも object でもありません" };
  return { held: attached !== null || (data.get("history") as PyVal[]).length > 0 };
}

async function main(ctx: Parameters<Handler>[0]): Promise<void> {
  const env = ctx.env;
  const bytes = ctx.stdinBytes !== undefined ? await ctx.stdinBytes() : new TextEncoder().encode(await ctx.stdin());
  const data = pyTryLoads(bytes);
  if (data === undefined || !isDict(data)) return;
  const sessionId = data.get("session_id");
  if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) return;
  const entrypoint = env.CLAUDE_CODE_ENTRYPOINT ?? "";
  if (
    pyTruthy(data.get("stop_hook_active")) ||
    (entrypoint !== "" && entrypoint !== "cli") ||
    env.CLAUDE_CODE_REMOTE === "true" ||
    (env.RETRO_FORK ?? "") !== "" ||
    env.KANEO_ATTACH_NUDGE_DISABLE === "1"
  ) {
    return;
  }

  const stateHome = env.XDG_STATE_HOME || pathJoin(expanduser("~", env), ".local", "state");
  const stateDir = pathJoin(stateHome, STATE_DIR_NAME);
  if (exists(pathJoin(stateDir, sessionId))) return;

  const state = await kaneoState(sessionId, env);
  if ("why" in state) {
    warn(ctx, state.why);
    record(ctx, stateDir, sessionId, "unknown");
    return;
  }
  if (state.held) {
    record(ctx, stateDir, sessionId, "held");
    return;
  }

  if (!record(ctx, stateDir, sessionId, "nudged")) return;
  const cwd = data.get("cwd");
  const vault = typeof cwd === "string" && cwd !== "" && (await isVault(cwd, env));
  ctx.out(`${pyDumpsAscii({ decision: "block", reason: REASON + (vault ? VAULT_REASON : "") })}\n`);
}

export const kaneoAttachNudge: Handler = async (ctx) => {
  try {
    await main(ctx);
  } catch (e) {
    const name = e instanceof Error ? e.name : "Exception";
    const msg = e instanceof Error ? e.message : String(e);
    warn(ctx, `予期しない例外 (${name}: ${msg})`);
  }
  return 0;
};
