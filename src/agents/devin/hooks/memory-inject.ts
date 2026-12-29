// Devin の hook → memory の index (MEMORY.md) を入れる。Devin CLI には memory の機能が無いが、SessionStart の hook が
// stdout に出す hookSpecificOutput.additionalContext はモデルに届く (devin 3000.17.16 で 8.5KB が欠けずに届くのを測った)。
// 入れる index は 2 つ (どちらも無くてよい): 今の repo の Claude Code の memory (<memory の置き場>/memory/<repo>/MEMORY.md) と、
// Devin 自身の memories (<claude-config>/devin/memories/MEMORY.md)。note の本文は入れない (index の行から Devin が自分で開く)。
//
// payload に cwd は無い。repo は hook のプロセスの cwd (Devin の作業 dir) から .git を遡り、.git/config の origin の URL の
// 最後の要素で決める。dir 名から推し量らない (別の repo の index を入れるより、入れない方がまし)。
//
// 2 つは独立している。Claude 側の置き場を引く cc-path が使えなくても Devin の index は入れ、省いたことを
// `devin-memory-inject: Claude Code memory index skipped: ...` の 1 行で context と stderr に出す。hook は Devin を止めず、
// 黙って失敗もしない。読めない入力などは `devin-memory-inject failed: ...` として context と stderr に出し、exit 0 で終わる。
// (文面の頭の devin-memory-inject は、Python 版から続けて同じにしている。モデルや人が読む印なので変えない)
//
// テストは DEVIN_MEMORY_INJECT_CLAUDE_ROOT / DEVIN_MEMORY_INJECT_DEVIN_ROOT で置き場を、DEVIN_MEMORY_INJECT_CC_PATH で cc-path を
// 箱の中の偽物に向ける。指していなければ claude-config の live clone (core/live-clone.ts) の中を見る。
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDir, isFile, isOsError } from "../../../core/fsx.ts";
import type { Ctx, Handler } from "../../../core/io.ts";
import { liveCloneDir } from "../../../core/live-clone.ts";
import { homeOf, runTimed } from "../../../core/proc.ts";
import { pyTryLoads } from "../../../core/py-json-loads.ts";
import { pyDumpsAscii } from "../../../core/py-json.ts";
import { isDict } from "../../../core/py-value.ts";
import { pyRstrip, pyStrip, splitLines, utf8Length } from "../../../core/text.ts";

type Env = Ctx["env"];

const NAME = "devin-memory-inject";
const MAX_INDEX_LINES = 200;
const MAX_INDEX_BYTES = 25600;
const CC_PATH_TIMEOUT_SEC = 3;
const PREAMBLE =
  "These are memory indexes. Each line links to a note in the same directory; " +
  "open a note with the file-read tool when the task touches it.";

/** Claude 側の index を省いた理由 (Devin 側は巻き込まない) */
class SourceSkipped extends Error {}

function emit(ctx: Ctx, event: string, text: string): void {
  ctx.out(`${pyDumpsAscii({ hookSpecificOutput: { hookEventName: event, additionalContext: text } })}\n`);
}

/** open(path, encoding="utf-8", errors="replace").read(): 先頭の BOM は残す */
function readText(path: string): string {
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(path);
  } catch (e) {
    // 開いた後の失敗 (EISDIR など) はパスを持たないので、理由に出せるように足す
    (e as NodeJS.ErrnoException).path ??= path;
    throw e;
  }
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

/** 頭から max_lines 行、区切りの改行を含めて max_bytes までに収まる行だけ残す */
function cut(lines: readonly string[], maxLines: number, maxBytes: number): string[] {
  const kept: string[] = [];
  let size = 0;
  for (const line of lines.slice(0, maxLines)) {
    size += utf8Length(line) + 1;
    if (size - 1 > maxBytes) break;
    kept.push(line);
  }
  return kept;
}

/** cwd から .git を遡り、origin の URL の最後の要素を repo 名にする。決められなければ undefined */
function repoName(start: string): string | undefined {
  let d = resolve(start);
  while (!existsSync(join(d, ".git"))) {
    const parent = dirname(d);
    if (parent === d) return undefined;
    d = parent;
  }
  const git = join(d, ".git");
  // worktree / submodule の .git はファイルで、config はそこに無い
  if (!isDir(git)) return undefined;
  let inOrigin = false;
  let url: string | undefined;
  for (const line of splitLines(readText(join(git, "config")))) {
    const s = pyStrip(line);
    if (s.startsWith("[")) {
      inOrigin = /^\[\s*remote\s+"origin"\s*\]$/.test(s);
    } else if (inOrigin) {
      const m = /^url\s*=\s*(.+)$/.exec(s);
      if (m) {
        url = pyStrip(m[1] ?? "");
        break;
      }
    }
  }
  if (!url) return undefined;
  url = pyRstrip(url, "/");
  if (url.endsWith(".git")) url = url.slice(0, -".git".length);
  const name = pyRstrip(url, "/").split(/[/:]/).at(-1) ?? "";
  return name === "" || name === "." || name === ".." ? undefined : name;
}

/** Claude Code の memory の置き場 (cc-path --memory)。自分の process group に入れ、期限で孫ごと止める */
async function memoryRoot(env: Env): Promise<string> {
  const root = env.DEVIN_MEMORY_INJECT_CLAUDE_ROOT;
  if (root) return root;
  const live = liveCloneDir(homeOf(env));
  const ccPath = env.DEVIN_MEMORY_INJECT_CC_PATH || (live === undefined ? undefined : join(live, "bin", "cc-path"));
  // live clone が引けないとき cwd の bin/cc-path を走らせない (cc-path が実行できないときと同じ扱い)
  if (ccPath === undefined) throw new SourceSkipped("cc-path not runnable: no live clone");
  const r = await runTimed([ccPath, "--memory"], {
    env,
    timeoutSec: CC_PATH_TIMEOUT_SEC,
    killAfterSec: 0,
    captureStdout: true,
    captureStderr: true,
  });
  if (r.notFound) throw new SourceSkipped(`cc-path not runnable: ${r.spawnError ?? "cannot execute"}`);
  if (r.timedOut) throw new SourceSkipped(`cc-path timed out after ${CC_PATH_TIMEOUT_SEC}s`);
  if (r.exitCode !== 0) throw new SourceSkipped(`cc-path exited ${r.exitCode}`);
  const out = r.stdout.trim();
  if (out === "") throw new SourceSkipped("cc-path printed nothing");
  return out;
}

async function claudeIndex(env: Env): Promise<[string, string] | undefined> {
  const repo = repoName(process.cwd());
  // repo が決まらないのは失敗ではない
  if (repo === undefined) return undefined;
  return [`Claude Code memory for ${repo}`, join(await memoryRoot(env), "memory", repo, "MEMORY.md")];
}

function devinIndex(env: Env): [string, string] | undefined {
  const root = env.DEVIN_MEMORY_INJECT_DEVIN_ROOT || liveCloneDir(homeOf(env));
  // live clone が引けなければ、index ファイルが無いときと同じく入れない
  if (root === undefined) return undefined;
  return ["Devin memories", join(root, "devin", "memories", "MEMORY.md")];
}

/** 失敗の理由。fs の message は code で始まるので重ねず、message にパスが無ければ足す */
function describe(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const { code, path } = e as NodeJS.ErrnoException;
  if (code === undefined) return `${e.name}: ${e.message}`;
  const head = e.message.startsWith(`${code}:`) ? e.message : `${code}: ${e.message}`;
  return path === undefined || head.includes(path) ? head : `${head} '${path}'`;
}

async function sessionStart(ctx: Ctx): Promise<void> {
  let skipped: string | undefined;
  let claude: [string, string] | undefined;
  try {
    claude = await claudeIndex(ctx.env);
  } catch (e) {
    if (!(e instanceof SourceSkipped) && !isOsError(e)) throw e;
    skipped = `${NAME}: Claude Code memory index skipped: ${e instanceof SourceSkipped ? e.message : describe(e)}`;
  }
  if (skipped !== undefined) ctx.err(`${skipped}\n`);

  const blocks: string[] = [];
  for (const source of [claude, devinIndex(ctx.env)]) {
    if (source === undefined) continue;
    const [label, path] = source;
    if (!isFile(path)) continue;
    const lines = splitLines(readText(path));
    const kept = cut(lines, MAX_INDEX_LINES, MAX_INDEX_BYTES);
    let text = kept.join("\n");
    if (kept.length < lines.length) text += `\n(truncated: ${kept.length} of ${lines.length} lines)`;
    blocks.push(`## Memory index: ${label} (${resolve(path)})\n${text}`);
  }
  const parts = [...(blocks.length > 0 ? [PREAMBLE, ...blocks] : []), ...(skipped !== undefined ? [skipped] : [])];
  if (parts.length > 0) emit(ctx, "SessionStart", parts.join("\n\n"));
}

export const memoryInject: Handler = async (ctx) => {
  try {
    const payload = pyTryLoads(await ctx.stdin());
    if (payload === undefined) throw new Error("payload is not valid JSON");
    if (!isDict(payload)) throw new Error("payload is not a JSON object");
    if (payload.get("hook_event_name") === "SessionStart") await sessionStart(ctx);
  } catch (e) {
    const msg = `${NAME} failed: ${describe(e)}`;
    ctx.err(`${msg}\n`);
    emit(ctx, "SessionStart", msg);
  }
  return 0;
};
