// PreToolUse(Bash): 既定 cwd と同じ場所への cd を拒否する。claude-config の hook-scripts/block-redundant-cd.py を移したもの。
//
// Bash ツールの cwd は既定でセッションのプロジェクトルートにある (cd するとそこから動き、次の呼び出しにも残る。2026-09-25 実測)。
// プロジェクトルートで打つコマンドの先頭に `cd <絶対パス> &&` を付けるのは、毎回同じパス文字列を打ち直しているだけ。
// CLAUDE.md は「cwd が既に目的地なら cd を付けない」と規定しているが守られなかった (2026-08-19 のセッションで Bash 292 回中 128 回、
// 2026-07-20 以降の 1 か月で 22,529 呼び出し中 5,842 回 (25.9%) が絶対パスの cd で始まっていた)。ルールでは効かないのでゲートで塞ぐ。
//
// 判定は決定的で、cd 先を解決した結果が cwd と一致するときだけ拒否する。別 repo / repodir / notes への移動、
// 変数展開を含む cd "$RD"、cd - は通す (解決できないものは通す。冗長さの除去が目的で、cd 自体は破壊的ではない)。
//   - ヒアドキュメントの中身は落とす (commit message や python スクリプトに cd を含む文章を書くことがある)
//   - 入力が読めなければ素通りさせず止める (壊れた瞬間にゲートが消えるのを防ぐ)
//   - 引用符は落とさない (cd の引数はクォートされることがある)。代わりに区切りで分けたセグメントの先頭が cd であることを要求する
//     ので、文章中の cd (echo "cd /x" 等) は拾われない
//
// 同じ理由で `git -C <既定 cwd>` も拒否する。cd を塞がれた反動で `V=/abs/path; git -C "$V" ...` に逃げるが、
// -C の先が cwd ならそのまま打つのと等価で、repodir の ULID を焼き込むぶん次のセッションで壊れる
// (2026-08-23 の vault セッションで Bash 58 回のうち 31 回)。-C の引数は同一コマンド内の `NAME=/abs/path` 代入まで遡って解決し、
// 解決できない変数は通す。
//
// cwd を外に渡すのは agy (workspace として登録する) と claude (その repo の CLAUDE.md を読む) だけなので、
// それ以外のための `cd /tmp` も拒否する (2026-09-07 の 1 セッションで 33 回中 29 回が不要、過去 1 か月で 668 回)。
//
// Python 版と同じく、main() で受けていない例外 (tool_input が dict でない、command が文字列でない、パスに NUL など) は
// traceback を出して exit 1 (Claude Code は止めずに続ける)。
import type { Handler } from "../../../core/io.ts";
import { PyError } from "../../../core/py-error.ts";
import { expanduser, isabs, pathJoin, realpath } from "../../../core/py-os.ts";
import { isDict, type PyDict, pyGet, pyTypeName, type PyVal } from "../../../core/py-value.ts";
import { pyRstrip, pyStrip, pySplit, pyTruthy } from "../../../core/text.ts";
import { PyRe, loadStdinPayload, notStr, stderrText, uncaught } from "./py-bash-gate.ts";
import { dropHeredocs, surface } from "./shell-c.ts";

const SEGMENT_SPLIT = new PyRe(String.raw`\|\||&&|[;\n|&]`);
const ASSIGN = new PyRe(String.raw`^([A-Za-z_][A-Za-z0-9_]*)=(.+)$`);
const VAR_REF = new PyRe(String.raw`^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$`);
const DASH_C = new PyRe(String.raw`(?:^|\s)-C\s+(\S+)`);
const CD_SEGMENT = new PyRe(String.raw`^cd\s+(?:--\s+)?(.+)$`);
const REDIRECT_TAIL = new PyRe(String.raw`\s+\d*[<>]{1,2}&?\s*[^\s<>]*$`);
const UNRESOLVABLE = new PyRe(String.raw`[$` + "`" + String.raw`*?\[]`);
const CWD_AWARE = new PyRe(String.raw`(?:^|[\s;&|(])(agy|claude)(?:\s|$)`);

const DENIAL_TEMPLATE = (target: string) => `BLOCKED: 既定 cwd と同じ場所へ cd しています (${target})。

Bash ツールの cwd はセッションのプロジェクトルートに固定されており、harness が毎回
そこへ戻します。この cd は何も変えていません。

先頭の \`cd ... &&\` を外してコマンドだけ書いてください。
別ディレクトリを触るなら cd ではなく -C / 絶対パスを使います:

  git -C <path> status
  cat <path>/file

cd が要るのは repodir・notes・他 repo など既定 cwd の外に出るときだけです。

詳細は global CLAUDE.md の「Shell / cwd」節を参照。
`;

const CD_TMP_DENIAL = `BLOCKED: 用の無い \`cd /tmp\` です。

cwd を外部に渡すのは agy (workspace として登録する) と claude (その repo の
CLAUDE.md を読む) だけです。それ以外の CLI は cwd を送らないので、\`cd /tmp\` を
付けても打鍵が増えるだけです。

  cd /tmp && agy -p '...'      # OK (workspace 汚染を避ける)
  cd /tmp && claude -p '...'   # OK (repo の CLAUDE.md を読ませない)
  cd /tmp && gh api ...        # NG -> gh api ...
  cd /tmp && akapen comments X # NG -> akapen comments X

一時ファイルが要るなら \`/tmp\` ではなく \`$(scratchpad)\` を使います
(並列セッションと名前が衝突しません)。

実測: 2026-09-07 の 1 セッションで 33 回中 29 回が不要でした。過去 1 か月では
全体 668 回。CLAUDE.md は「cd /tmp が要るのは agy だけ」と明記していますが、
/tmp は cwd の外なので冗長 cd の判定に掛からず、気づく契機がありませんでした。

詳細は global CLAUDE.md の「よく使う外部 CLI」節 (agy) を参照。
`;

const DASH_C_DENIAL_TEMPLATE = (target: string) => `BLOCKED: 既定 cwd を \`-C\` に渡しています (${target})。

-C の先が cwd なら、そのコマンドをそのまま打つのと等価です。同じパス文字列を
打ち直しているだけで、repodir の ULID を焼き込むぶん次のセッションで壊れます。

  git -C "$V" status   ->   git status
  git -C "$V" add X     ->   git add X

-C / 絶対パスが要るのは repodir・notes・他 repo など既定 cwd の外を触るときだけです。

詳細は global CLAUDE.md の「Shell / cwd」節を参照。
`;

type Env = Readonly<Record<string, string | undefined>>;

/** os.fspath(v): str でなければ TypeError (os.path.join / realpath が投げるもの) */
function fspath(v: PyVal): string {
  if (typeof v === "string") return v;
  throw new PyError("TypeError", `expected str, bytes or os.PathLike object, not ${pyTypeName(v)}`);
}

/** Python の s.lstrip("({") */
const lstripParen = (s: string) => s.replace(/^[({]+/, "");

/** seg.strip().lstrip("({").strip() */
const cleanSegment = (seg: string) => pyStrip(lstripParen(pyStrip(seg)));

function unquote(arg0: string): string {
  const arg = pyStrip(arg0);
  if (arg.length >= 2 && arg[0] === arg.at(-1) && (arg[0] === "'" || arg[0] === '"')) return arg.slice(1, -1);
  return arg;
}

/**
 * cd の引数から末尾のリダイレクトを落とす。CD_SEGMENT は行末までを引数として拾うので、`cd /tmp 2>/dev/null` だと
 * "/tmp 2>/dev/null" が引数になりパス比較が必ず外れる (2026-09-09 実測: この形だけ素通りし、gh を git repo の外で走らせた)
 */
function stripRedirects(arg0: string): string {
  let arg = arg0;
  let prev: string | undefined;
  while (prev !== arg) {
    prev = arg;
    arg = pyRstrip(REDIRECT_TAIL.sub(arg, () => ""));
  }
  return arg;
}

/** arg が cwd と同じ場所を指すか (os.path.realpath で比べる)。字面の展開は Python と同じ順 */
function sameRealpath(arg: string, cwd: PyVal, env: Env): boolean {
  let expanded = expanduser(arg, env);
  if (!isabs(expanded)) expanded = pathJoin(fspath(cwd), expanded);
  // realpath は無い・読めない部分を字面のまま残す (OSError を投げない)。NUL は ValueError で、Python でも受けない
  return pyRealpath(expanded) === pyRealpath(fspath(cwd));
}

/** os.path.realpath。NUL の ValueError の文言は lstat のもの */
function pyRealpath(p: string): string {
  try {
    return realpath(p);
  } catch (e) {
    if (e instanceof PyError && e.name === "ValueError") throw new PyError("ValueError", "lstat: embedded null character in path");
    throw e;
  }
}

/** cwd と同じ場所を指す cd があればその引数を返す */
function redundantTarget(command: string, cwd: PyVal, env: Env): string | undefined {
  for (const seg of SEGMENT_SPLIT.split(dropHeredocs(command))) {
    const m = CD_SEGMENT.match(cleanSegment(seg));
    if (m === null) continue;
    const arg = stripRedirects(unquote(m[1] ?? ""));
    if (!arg || arg === "-" || UNRESOLVABLE.search(arg)) continue;
    if (sameRealpath(arg, cwd, env)) return arg;
  }
  return undefined;
}

function sameAsCwd(arg: string, cwd: PyVal, env: Env): boolean {
  if (!arg || UNRESOLVABLE.search(arg)) return false;
  return sameRealpath(arg, cwd, env);
}

/** cwd を指す `-C` があればその引数を返す。同一コマンド内の `NAME=/abs/path` 代入まで遡って `-C "$NAME"` を解決する */
function redundantDashCTarget(command: string, cwd: PyVal, env: Env): string | undefined {
  const segments = SEGMENT_SPLIT.split(dropHeredocs(command)).map(cleanSegment);
  const assigns = new Map<string, string>();
  for (const seg of segments) {
    const m = ASSIGN.match(seg);
    if (m === null) continue;
    const words = pySplit(m[2] ?? "");
    const value = words.length > 0 ? unquote(words[0] ?? "") : "";
    if (value && !UNRESOLVABLE.search(value)) assigns.set(m[1] ?? "", value);
  }
  for (const seg of segments) {
    // 代入が前置された `V=/x git -C ...` も拾えるよう、先頭の代入を剥がす
    let body = seg;
    for (;;) {
      const m = ASSIGN.match(body);
      const rhs = m?.[2];
      if (m === null || rhs === undefined || !rhs.includes(" ")) break;
      body = pyStrip(rhs.slice(rhs.indexOf(" ") + 1));
    }
    if (!body.startsWith("git")) continue;
    for (const m of DASH_C.finditer(body)) {
      const raw = m[1] ?? "";
      let arg = unquote(raw);
      const ref = VAR_REF.match(arg);
      if (ref !== null) {
        arg = assigns.get(ref[1] ?? "") ?? "";
        if (!arg) continue;
      }
      if (sameAsCwd(arg, cwd, env)) return raw;
    }
  }
  return undefined;
}

/**
 * agy / claude 以外を実行するための `cd /tmp` か。/tmp 直下ちょうどのときだけ見る
 * (/tmp/<dir> への移動は作業ディレクトリとしての利用なので通す)
 */
function pointlessCdTmp(command: string): boolean {
  const stripped = dropHeredocs(command);
  let hasCdTmp = false;
  for (const seg of SEGMENT_SPLIT.split(stripped)) {
    const m = CD_SEGMENT.match(cleanSegment(seg));
    if (m === null) continue;
    if (pyRstrip(stripRedirects(unquote(m[1] ?? "")), "/") === "/tmp") {
      hasCdTmp = true;
      break;
    }
  }
  if (!hasCdTmp) return false;
  return CWD_AWARE.search(stripped) === null;
}

function check(payload: PyDict, env: Env): { code: number; err?: string } {
  const raw = pyGet(pyGet(payload, "tool_input", new Map()), "command", "");
  // _shell_c.surface: 偽の値はそのまま返し、文字列でない真の値は re が TypeError を投げる
  if (!pyTruthy(raw)) return { code: 0 };
  if (typeof raw !== "string") throw notStr(raw);
  const command = surface(raw);
  const cwdVal = pyGet(payload, "cwd", null);
  const cwd: PyVal = pyTruthy(cwdVal) ? cwdVal : (env.CLAUDE_PROJECT_DIR ?? "");
  if (!command || !pyTruthy(cwd)) return { code: 0 };

  const target = redundantTarget(command, cwd, env);
  if (target !== undefined) return { code: 2, err: DENIAL_TEMPLATE(target) };
  if (pointlessCdTmp(command)) return { code: 2, err: CD_TMP_DENIAL };
  const dashC = redundantDashCTarget(command, cwd, env);
  if (dashC !== undefined) return { code: 2, err: DASH_C_DENIAL_TEMPLATE(dashC) };
  return { code: 0 };
}

export const blockRedundantCd: Handler = async (ctx) => {
  let payload: PyVal;
  try {
    payload = await loadStdinPayload(ctx);
  } catch {
    ctx.err("BLOCKED: hook input could not be parsed; refusing to guess.\n");
    return 2;
  }
  if (!isDict(payload)) {
    ctx.err("BLOCKED: hook input is not a JSON object; refusing to guess.\n");
    return 2;
  }
  let r: { code: number; err?: string };
  try {
    r = check(payload, ctx.env);
  } catch (e) {
    return uncaught(ctx, e);
  }
  if (r.err !== undefined) ctx.err(stderrText(r.err));
  return r.code;
};
