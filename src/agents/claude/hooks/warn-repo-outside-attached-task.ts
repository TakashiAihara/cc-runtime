// PreToolUse (Bash): attach 中の kaneo タスクが名指ししていない repo に書き込み始めたら警告する。
// claude-config の hook-scripts/warn-repo-outside-attached-task.py を移したもの。
//
// global CLAUDE.md の kaneo 節は「attach 中のタスクの題に無い repo へ書き込みを始める (repo の作成・PR・release) のは
// 主題の変更として扱う」と決めている。文章だけでは、同じ流れの続きに見える作業でこの判断が発火しない
// (実例: 「openrouter-review を作る」に attach したまま ollama-cloud-review を作って release まで進めた)。
// そこでユーザーが道具で拾うことを決めた。
//
// 止めずに警告だけを返す (additionalContext)。警告はコマンドが走った後にモデルへ届くので、防げるのはその警告を
// 読んだ後の書き込みだけで、同じ Bash 呼び出しや同じ turn に並べた書き込みは防げない。
//
// 「名指し」はタスクの題・project 名・project slug のどれかに repo 名が語として含まれること。比較は `-` / `_` を
// 同じ文字に、それ以外の記号と日本語を区切りに畳んでから語の境界で見る (`OpenRouter_Review` を `openrouter-review` と
// 同じに読み、`ccx` を `ccx-center` には当てない。題に空白で書いた名前は名指しに数えない)。
//
// 対象は `gh repo create` / `gh pr create` / `gh release create` の 3 つ。repo は `--repo` / `-R`、`repo create` は
// 位置引数、どちらも無ければ cwd (同じ呼び出しの `cd <リテラル>` を反映) の origin。
// 見ない形 (過去の transcript で 0 件だったもの): `gh -R x pr create`、`GH_REPO` / `gh repo set-default`、
// `repo create` で値を取るフラグを位置引数より前に置く形と位置引数の無い形、fork で origin と base が違う形。
// `cd "$R"` のような変数の cd は展開できないので cwd が分からず黙って通す。`bash <<EOF` で流す script の中身と
// `` `gh …` `` のバッククォートは見ない。`$(gh …)` と `( … )` は読む。`( cd x && gh … )` の cd は括弧の外にも効いたものとして扱う。
// repo は名前 (owner を除いた部分) だけで照合する。行末のコメントはコマンドの一部として読む。
// `"$(gh …)"`、`f() { gh …; }` / `{ gh …; }` / `then gh …` / `time gh …` も見ない。bin の中の `gh pr create` は見ない。
//
// attach 中のタスクは `kaneo session status --json` で引く (ローカルの記録を読むだけ。inf-run で包まない)。
// kaneo / git が答えないとき、attach が無いときは黙って通す。kaneo の出力の形が変わって attach を読めないときは、
// 黙らずにそのことを警告に出す。hook 入力そのものが読めないときだけ兄弟の hook と揃えて fail-closed にする。
//
// Python 版から写した癖 (直していない): payload が dict でない、tool_input が真の非 dict、command が文字列でない真の値、
// cd する cwd が文字列でない、のときは Python では例外で落ちる (traceback を出して exit 1)。ここでも同じ終わり方にする。
import type { Handler } from "../../../core/io.ts";
import { pyDumps } from "../../../core/py-json.ts";
import { PyError } from "../../../core/py-error.ts";
import { pyTryLoads } from "../../../core/py-json-loads.ts";
import { expanduser, getcwd, normpath, pathJoin } from "../../../core/py-os.ts";
import { shlexTokens } from "../../../core/py-shlex.ts";
import { isDict, type PyDict, pyStr, pyTypeName, type PyVal } from "../../../core/py-value.ts";
import { pyStrip, pyTruthy } from "../../../core/text.ts";
import { pyCompile } from "./collect-pyregex.ts";
import { crashText, pyRun, pyStdinText, pyWhich } from "./py-hook.ts";
import { dropHeredocs, surface } from "./shell-c.ts";

type Env = Readonly<Record<string, string | undefined>>;

const PREFILTER = pyCompile(String.raw`\bgh\s+(?:repo|pr|release)\s+create\b`);
const SEPARATORS = new Set([";", "&&", "||", "|", "&", "\n"]);
const COMMENT_LINE = pyCompile(String.raw`(?m)^[ \t]*#.*$`);
const ASSIGNMENT = pyCompile(String.raw`^[A-Za-z_]\w*=`);
const ORIGIN = pyCompile(String.raw`[:/]([^/:]+/[^/]+?)(?:\.git)?/?$`);

function segments(text0: string): string[][] {
  // 行全体のコメントを先に落とす: `# don't` の ' が字句解析を壊す
  let text = text0.replace(COMMENT_LINE, "");
  text = text.replaceAll("\\\n", " ").replaceAll("\n", " ; ");
  // 改行はもう ; なので、shlex のコメントは後ろの行を全部飲む。# を普通の字にして `# note` を 1 つの区切りに残す
  const tokens = shlexTokens(text, { punctuationChars: ";&|()", whitespaceSplit: true, commenters: "" });
  const out: string[][] = [];
  let cur: string[] = [];
  for (const tok of tokens) {
    // `--body ""` は空の token になる。空の集合は何の部分集合でもあるので、空は区切りにしない
    if (SEPARATORS.has(tok) || (tok !== "" && /^[;&|()]+$/.test(tok))) {
      if (cur.length > 0) out.push(cur);
      cur = [];
    } else {
      cur.push(tok);
    }
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

function flagValue(tokens: string[], ...names: string[]): string | undefined {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    for (const n of names) {
      if (t === n && i + 1 < tokens.length) return tokens[i + 1];
      if (t.startsWith(`${n}=`)) return t.slice(t.indexOf("=") + 1);
    }
  }
  return undefined;
}

async function originRepo(cwd: PyVal, env: Env): Promise<string | undefined> {
  // subprocess.run に文字列でない cwd を渡すと例外 (捕まえて None)
  if (typeof cwd !== "string") return undefined;
  const done = await pyRun(["git", "-C", cwd, "remote", "get-url", "origin"], { env, timeoutSec: 5 });
  if (done === undefined || done.returncode !== 0) return undefined;
  ORIGIN.lastIndex = 0;
  const m = ORIGIN.exec(pyStrip(done.stdout));
  return m === null ? undefined : m[1];
}

/** gh repo / pr / release create で書き込む repo を、出てくる順に */
async function targets(command: string, cwd0: PyVal, env: Env): Promise<string[]> {
  let cwd = cwd0;
  const out: string[] = [];
  for (let tokens of segments(command)) {
    while (tokens.length > 0) {
      ASSIGNMENT.lastIndex = 0;
      if (!ASSIGNMENT.test(tokens[0]!)) break;
      tokens = tokens.slice(1);
    }
    if (tokens.length >= 2 && tokens[0] === "cd") {
      if (typeof cwd !== "string") throw new PyError("TypeError", `expected str, bytes or os.PathLike object, not ${pyTypeName(cwd)}`);
      cwd = normpath(pathJoin(cwd, expanduser(tokens[1]!, env)));
      continue;
    }
    if (tokens.length < 3 || tokens[0] !== "gh" || tokens[2] !== "create") continue;
    let repo: string | undefined;
    if (tokens[1] === "repo") {
      repo = tokens.slice(3).filter((t) => !t.startsWith("-"))[0];
    } else if (tokens[1] === "pr" || tokens[1] === "release") {
      repo = flagValue(tokens, "--repo", "-R") || (await originRepo(cwd, env));
    } else {
      continue;
    }
    if (repo) out.push(repo);
  }
  return out;
}

const UNREADABLE = Symbol("unreadable");

/** attach 中のタスク。無い・kaneo が答えないときは undefined、出力の形が変わったときは UNREADABLE */
async function attached(sessionId: PyVal | undefined, env: Env): Promise<PyDict | typeof UNREADABLE | undefined> {
  if (pyWhich("kaneo", env) === undefined) return undefined;
  const childEnv: Record<string, string | undefined> = { ...env };
  if (pyTruthy(sessionId)) {
    // env に文字列でない値を入れると subprocess.run が例外 (捕まえて None)
    if (typeof sessionId !== "string") return undefined;
    childEnv.KANEO_SESSION_ID = sessionId;
  }
  const done = await pyRun(["kaneo", "session", "status", "--json"], { env: childEnv, timeoutSec: 10 });
  if (done === undefined || done.returncode !== 0) return undefined;
  const status = pyTryLoads(done.stdout);
  if (status === undefined) return UNREADABLE;
  if (!isDict(status) || !status.has("attached")) return UNREADABLE;
  const task = status.get("attached")!;
  if (task !== null && (!isDict(task) || task.size === 0)) return UNREADABLE;
  return task === null ? undefined : task;
}

/** `-` / `_` は repo 名の語をつなぐ。それ以外は語を区切る */
function fold(text: string): string {
  const joined = text.toLowerCase().replace(/[-_]+/g, "-");
  return joined
    .replace(/[^a-z0-9-]+/g, " ")
    .split(" ")
    .filter((w) => w !== "")
    .join(" ");
}

function named(repo: string, task: PyDict): boolean {
  const name = fold(repo.replace(/\/+$/, "").split("/").at(-1) ?? "");
  const hay = fold(
    ["title", "projectName", "projectSlug"]
      .map((k) => {
        const v = task.get(k);
        return pyTruthy(v) ? pyStr(v) : "";
      })
      .join(" "),
  );
  if (name === "") return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
  return new RegExp(`(?<![a-z0-9-])${escaped}(?![a-z0-9-])`).test(hay);
}


async function main(raw: Uint8Array, env: Env, out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const text = pyStdinText(raw, env);
  const payload: PyVal | undefined = text === undefined ? undefined : pyTryLoads(text);
  if (payload === undefined) {
    err("BLOCKED: hook input could not be parsed; refusing to guess.\n");
    return 2;
  }
  // payload.get(...) は dict でなければ AttributeError で落ちる
  if (!isDict(payload)) throw new PyError("AttributeError", `'${pyTypeName(payload)}' object has no attribute 'get'`);

  // (payload.get("tool_input") or {}).get("command") or ""
  const ti = payload.get("tool_input");
  const toolInput = pyTruthy(ti) ? ti! : new Map<string, PyVal>();
  if (!isDict(toolInput)) throw new PyError("AttributeError", `'${pyTypeName(toolInput)}' object has no attribute 'get'`);
  const given = toolInput.get("command");
  if (!pyTruthy(given)) return 0;
  if (typeof given !== "string") throw new PyError("TypeError", `expected string or bytes-like object, got '${pyTypeName(given)}'`);
  const command = surface(given);
  PREFILTER.lastIndex = 0;
  if (!command || !PREFILTER.test(command)) return 0;

  const cwdGiven = payload.get("cwd");
  let repos: string[];
  try {
    repos = await targets(dropHeredocs(command), pyTruthy(cwdGiven) ? cwdGiven! : getcwd(), env);
  } catch (e) {
    // shlex の閉じない引用符などは ValueError で、黙って通す。それ以外は Python と同じく落ちる
    if (e instanceof PyError && e.name === "ValueError") return 0;
    throw e;
  }
  if (repos.length === 0) return 0;

  const task = await attached(payload.has("session_id") ? payload.get("session_id") : "", env);
  if (task === undefined) return 0;
  let message: string;
  if (task === UNREADABLE) {
    message =
      "WARNING: `kaneo session status --json` の出力に attached がありません (kaneo の出力の形が" +
      "変わった)。hook-scripts/warn-repo-outside-attached-task.py は attach 中のタスクと repo を" +
      "照合できていません。ユーザーに報告してください。";
  } else {
    const outside = [...new Set(repos.filter((r) => !named(r, task)))];
    if (outside.length === 0) return 0;
    const slug = task.get("projectSlug");
    const ref = `${pyStr(pyTruthy(slug) ? slug : task.get("projectName"))}#${pyStr(task.get("number"))}`;
    message =
      `WARNING: attach 中の kaneo タスク ${ref}「${pyStr(task.get("title"))}」は ` +
      `repo ${outside.join(", ")} を名指ししていません。\n` +
      "global CLAUDE.md の kaneo 節: 題に無い repo への書き込み (repo の作成・PR・release) は、" +
      "同じ流れの続きでも主題の変更として扱い、書く前に新しいタスクとセッションを提案する。\n" +
      "この警告はコマンドを止めていません。この repo へ次に書き込む前に、" +
      "新しいタスクとセッションをユーザーに提案してください。";
  }
  // print() は stdout を UTF-8 に書くので、対になっていない surrogate があると UnicodeEncodeError で落ちる (何も出ない)
  if (!message.isWellFormed()) throw new PyError("UnicodeEncodeError", "'utf-8' codec can't encode character: surrogates not allowed");
  out(`${pyDumps({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: message } })}\n`);
  return 0;
}

export const warnRepoOutsideAttachedTask: Handler = async (ctx) => {
  const raw = ctx.stdinBytes !== undefined ? await ctx.stdinBytes() : new TextEncoder().encode(await ctx.stdin());
  try {
    return await main(raw, ctx.env, ctx.out, ctx.err);
  } catch (e) {
    ctx.err(crashText(e instanceof Error ? e : new Error(String(e))));
    return 1;
  }
};
