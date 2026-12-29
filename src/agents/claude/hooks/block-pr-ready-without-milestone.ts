// PreToolUse (Bash): milestone の付いていない PR を ready に上げるのを止める。
// claude-config の hook-scripts/block-pr-ready-without-milestone.py を移したもの。
//
// `ta.pr.ready-check` が 5 点 (rebase behind 0 / draft 解除 / milestone / CI green / 未解決スレッド 0) を見る。
// CLAUDE.md には「draft → ready に上げる前は必ず使う」と書いてあるが、それでも手で 4 点だけ確認して ready に上げてしまう。
// 実測 2026-08-27 akapen: PR 2 本とも `ta.pr.ready-check` の実行 0 回。手でやった 4 点は正しく、
// 落としたのは milestone だけ。skill の価値がまさに忘れた 1 点に集中していたので、文章ではなくゲートで拾う。
//
// 止めるのは ready に上げる瞬間だけ。draft のまま作業するのも、merge するのも対象外。
// milestone を使っていない repo では通す (repo に milestone が 1 つも無ければ、守る規約が無い)。
// gh が答えないとき (ネットワーク断・未認証・repo 不明) も通す。利便のためのゲートで、GitHub が遅いことを理由に
// 作業を止めるほうが害が大きい。hook 入力そのものが読めないときだけ fail-closed にする (兄弟の hook と揃えてある)。
//
// ループの中 (`do gh pr ready $p`) や `then` / `else` の後ろも見る。番号が変数で引けないときは milestone を
// 定義している repo に限り止める (引けないまま通すと、ループで束ねた ready が丸ごと素通りする)。
// ヒアドキュメントと引用符の中身は判定前に落とす (規約を説明する文章や commit message の引用を拒否しない)。
//
// Python 版から写した癖 (直していない): tool_input が dict でない・command が文字列でも空でもないときは
// Python では例外で落ちる (traceback を出して exit 1)。ここでも同じ終わり方にする。
import type { Handler } from "../../../core/io.ts";
import { PyError } from "../../../core/py-error.ts";
import { pyTryLoads } from "../../../core/py-json-loads.ts";
import { isDict, pyTypeName, type PyVal } from "../../../core/py-value.ts";
import { pySplit, pyStrip, pyTruthy } from "../../../core/text.ts";
import { pyCompile } from "./collect-pyregex.ts";
import { crashText, pyRun, pyStdinText, pyWhich } from "./py-hook.ts";
import { dropHeredocs, surface } from "./shell-c.ts";

type Env = Readonly<Record<string, string | undefined>>;

const READY = pyCompile(String.raw`\bgh\s+pr\s+ready\b`);

const DENIAL = `BLOCKED: milestone の付いていない PR を ready に上げようとしています。

\`ta.pr.ready-check\` を使ってください。rebase behind 0 / draft 解除 / milestone /
CI green / 未解決スレッド 0 の 5 点を見て、不足があれば解消まで実行します。

  /ta.pr.ready-check <PR_NUMBER>

milestone だけ付けて進めるなら:

  gh pr edit <PR_NUMBER> --milestone '<title>'

この hook は実行前の PR 状態を gh に問い合わせるので、同じ Bash 呼び出しに
\`gh pr edit --milestone\` を並べても拒否されます。edit は別の呼び出しで先に打ってください。

この repo が milestone を使っていなければ、このゲートは何も言いません。止まったのは
milestone が定義されている repo で、その PR にだけ付いていないからです。

詳細は global CLAUDE.md の「PR を draft → ready に上げる前は必ず ta.pr.ready-check」を参照。
`;

// 展開するものを含む二重引用 ("$p") は解決できない引数の代わり。消すと `gh pr ready "$p"` が
// 「引数なし」(= 今のブランチの PR) に読めてしまう
const UNRESOLVED = "$_";

/** 引用の中を伏せる (コマンドを引用した文章でゲートが発火しないように) */
function dropQuoted(text: string): string {
  return text.replace(/'[^']*'|"[^"]*"/g, (span) => (span[0] === '"' && /\$|`/.test(span) ? ` ${UNRESOLVED} ` : " "));
}

// 1 つの区切りの中でコマンドの前に置ける語: `do gh ...`、`then gh ...`、`! gh ...`
const LEADING = new Set(["do", "then", "else", "!"]);

/** `gh pr ready ...` の区切りごとの token。走らせないなら空 */
function readyInvocations(text: string): string[][] {
  const out: string[][] = [];
  for (const segment of text.split(/[;&|]+|\n/)) {
    let tokens = pySplit(segment);
    while (tokens.length > 0 && LEADING.has(tokens[0]!)) tokens = tokens.slice(1);
    if (tokens.length >= 3 && tokens[0] === "gh" && tokens[1] === "pr" && tokens[2] === "ready") out.push(tokens);
  }
  return out;
}

/** gh の stdout。答えられなければ undefined (呼ぶ側は通す) */
async function gh(args: string[], env: Env): Promise<string | undefined> {
  const done = await pyRun(["gh", ...args], { env, timeoutSec: 15 });
  if (done === undefined) return undefined;
  return done.returncode === 0 ? done.stdout : undefined;
}

function repoFlag(tokens: string[]): string[] {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t === "--repo" && i + 1 < tokens.length) return ["--repo", tokens[i + 1]!];
    if (t.startsWith("--repo=")) return ["--repo", t.slice("--repo=".length)];
  }
  return [];
}

/**
 * Python の str.isdigit() と int() > 0。数字は Unicode の 10 進の字 (\p{Nd}) で数え、値は字の並びの何番目かで取る
 * (Nd は 0〜9 が続けて並ぶ)。shortcut: Python の isdigit は上付きの ² のような字も数字に数え、int() で落ちる。ここでは数えない
 */
function positiveCount(s: string): boolean {
  const isNd = (cp: number) => /^\p{Nd}$/u.test(String.fromCodePoint(cp));
  if (!/^\p{Nd}+$/u.test(s)) return false;
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    let zero = cp;
    while (isNd(zero - 1)) zero--;
    if ((cp - zero) % 10 !== 0) return true;
  }
  return false;
}

async function blocks(tokens: string[], env: Env): Promise<boolean> {
  const repo = repoFlag(tokens);
  let target = tokens.slice(3).filter((t) => !t.startsWith("-"));
  // `--repo x` の値は上の位置引数に混ざるので戻す
  if (repo.length > 0) target = target.filter((t) => t !== repo[1]);

  // 変数に入った番号 (ループの中) はここでは引けない。milestone が付いているか分からないので、下の repo の検査で決める:
  // milestone を定義している repo なら止め (fail-closed)、無い repo なら前と同じく通す
  const unresolved = target.length > 0 && /[$`]/.test(target[0]!);
  if (!unresolved) {
    const view = await gh(["pr", "view", ...target.slice(0, 1), ...repo, "--json", "milestone"], env);
    if (view === undefined) return false;
    const parsed = pyTryLoads(view);
    // json.loads(view).get("milestone"): 読めない・dict でない (AttributeError) は通す
    if (parsed === undefined || !isDict(parsed)) return false;
    if (pyTruthy(parsed.get("milestone"))) return false;
  }

  // PR に milestone が無い。それが抜けになるのは milestone を定義している repo だけ。
  // `gh api` に --repo は無い: `{owner}/{repo}` は作業ディレクトリから引き、--repo を渡すと呼び出しごと失敗する
  const path = repo.length > 0 ? `repos/${repo[1]}/milestones` : "repos/{owner}/{repo}/milestones";
  const listed = await gh(["api", path, "--jq", "length"], env);
  if (listed === undefined) return false;
  return positiveCount(pyStrip(listed));
}

async function main(raw: Uint8Array, env: Env, err: (s: string) => void): Promise<number> {
  const text = pyStdinText(raw, env);
  const payload: PyVal | undefined = text === undefined ? undefined : pyTryLoads(text);
  if (payload === undefined) {
    err("BLOCKED: hook input could not be parsed; refusing to guess.\n");
    return 2;
  }
  if (!isDict(payload)) {
    err("BLOCKED: hook input is not a JSON object; refusing to guess.\n");
    return 2;
  }

  // payload.get("tool_input", {}).get("command", "")
  const toolInput = payload.has("tool_input") ? payload.get("tool_input")! : new Map<string, PyVal>();
  if (!isDict(toolInput)) throw new PyError("AttributeError", `'${pyTypeName(toolInput)}' object has no attribute 'get'`);
  const given: PyVal = toolInput.has("command") ? toolInput.get("command")! : "";
  // _surface_shell_c(command): 偽の値はそのまま返り、文字列でない真の値は正規表現に渡して落ちる
  if (!pyTruthy(given)) return 0;
  if (typeof given !== "string") throw new PyError("TypeError", `expected string or bytes-like object, got '${pyTypeName(given)}'`);
  const command = surface(given);
  if (!command || pyWhich("gh", env) === undefined) return 0;

  const stripped = dropQuoted(dropHeredocs(command));
  READY.lastIndex = 0;
  if (!READY.test(stripped)) return 0;

  for (const tokens of readyInvocations(stripped)) {
    if (await blocks(tokens, env)) {
      err(DENIAL);
      return 2;
    }
  }
  return 0;
}

export const blockPrReadyWithoutMilestone: Handler = async (ctx) => {
  const raw = ctx.stdinBytes !== undefined ? await ctx.stdinBytes() : new TextEncoder().encode(await ctx.stdin());
  try {
    return await main(raw, ctx.env, ctx.err);
  } catch (e) {
    ctx.err(crashText(e instanceof Error ? e : new Error(String(e))));
    return 1;
  }
};
