// PreToolUse(Read|Edit|Write|NotebookEdit|Grep|Glob|Bash): ~/.config/infisical/ に触る呼び出しを止める。
// claude-config の hook-scripts/block-infisical-read.py を移したもの。
//
// permissions.deny の `Read(~/.config/infisical/**)` の置き換え。Read / Bash の deny と PermissionRequest の hook が 1 本でも
// あると、Claude Code は CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS を無効にする (2.1.329 / 2.1.339 で実測)。
// PreToolUse の hook は無効にする条件に入らないので、守りをこの hook に移した。
// 旧 deny は Read の道具だけでなく Bash の cat も止めていたので、Bash は命令の文字列に .config/infisical
// (と $XDG_CONFIG_HOME/infisical、引用符・// ・/./ を挟んだ綴り) を含むものを止める。字面の一致なので、そのパスを本文に含む
// heredoc・commit message・grep の引数も止まり、app.config/infisical のような別のパスも止まる。cd してから相対で読む形、
// .. を挟んだ綴り、祖先を起点にした grep -r / find は見ない。Bash の cwd は見ない (cwd が中にあると cd ~ まで止まり、
// そのセッションで Bash が使えなくなる)。
//
// 塞ぐのは道具が受け取ったパス (file_path / path / notebook_path。path の無い Grep / Glob は cwd) が ~/.config/infisical/ の
// 中にあるもの (symlink を解く前と後のどちらかで)。祖先を起点にした Grep / Glob の検索は見ない。
// 相手に想定するのは agent の事故で、わざと避ける形ではない。比べるときは大文字小文字を畳む (macOS の既定の fs は区別しない)。
// どの段で例外が出ても exit 2 にする (exit 1 なら Claude Code は呼び出しを通す)。
// REMOVE WHEN: 本体が deny / ask の規則を持ったまま env を効かせるようになったら permissions.deny に戻す。
import type { Handler } from "../../../core/io.ts";
import { PyError } from "../../../core/py-error.ts";
import { isDict, pyGet, type PyVal } from "../../../core/py-value.ts";
import { pyCasefold } from "../../../core/py-casefold.ts";
import { expanduser, getcwd, isabs, normpath, pathJoin, realpath } from "../../../core/py-os.ts";
import { pyCompile } from "./collect-pyregex.ts";
import { loadPayload, PARSE_DENIAL } from "./py-gate.ts";

const PATH_KEYS = ["file_path", "path", "notebook_path"] as const;
// ~/ / $HOME/ / 絶対パス / home を cwd にした相対 / $XDG_CONFIG_HOME のどれでも出る部分 (casefold の後)。
// infisical-backup は別の名前なので通す
const BASH_PATTERN = String.raw`(?:\.config|xdg_config_home)[}"']*/+(?:\./+)*["']?infisical(?![\w.-])`;

const DENIAL = `BLOCKED: ~/.config/infisical/ は読み書きしません (machine identity の credential)。

secret は inf-run --only <KEY> -- <cmd> で使ってください。
このパスを文章として含む本文 (commit message / PR 本文) は、ファイルに書いて -F / --body-file で渡してください。
credential の有無と権限は bin/check-setup.sh の Infisical の節が見ます。
詳細は global CLAUDE.md の「Secret 受け渡し (Infisical channel)」節を参照。
`;

/** POSIX の normpath は先頭の // を残すので / に畳む (realpath は畳む) */
function norm(p: string): string {
  const n = normpath(p);
  return n.startsWith("//") ? `/${n.replace(/^\/+/, "")}` : n;
}

/** symlink を解く前 (字面を畳んだだけ) と解いた後。中の file が外への symlink でも塞ぐ */
function candidates(p0: string, cwd: string, env: Readonly<Record<string, string | undefined>>): string[] {
  let p = expanduser(p0, env);
  if (!isabs(p)) p = pathJoin(cwd, p);
  return [norm(p), realpath(p)];
}

function inside(r: string, roots: readonly string[]): boolean {
  const f = pyCasefold(r);
  return roots.some((root) => f === root || f.startsWith(`${root}/`));
}

function blocked(payload: Map<string, PyVal>, env: Readonly<Record<string, string | undefined>>): boolean {
  let toolInput = pyGet(payload, "tool_input");
  if (toolInput === null) toolInput = new Map();
  if (!isDict(toolInput)) throw new PyError("ValueError", "tool_input is not an object");
  let cwd = pyGet(payload, "cwd");
  if (cwd === null || cwd === "") cwd = getcwd();
  if (typeof cwd !== "string") throw new PyError("ValueError", "cwd is not a string");
  const raw = pathJoin(expanduser("~", env), ".config", "infisical");
  const roots = [pyCasefold(norm(raw)), pyCasefold(realpath(raw))];
  const toolName = pyGet(payload, "tool_name");

  if (toolName === "Bash") {
    const command = pyGet(toolInput, "command");
    if (command === null) return false;
    // 後ろの casefold の例外に頼らず、型の誤りは型の誤りとして止める
    if (typeof command !== "string") throw new PyError("ValueError", "command is not a string");
    return pyCompile(BASH_PATTERN).test(pyCasefold(command));
  }

  const paths: string[] = [];
  for (const key of PATH_KEYS) {
    const p = pyGet(toolInput, key);
    if (p === null || p === "") continue;
    if (typeof p !== "string") throw new PyError("ValueError", `${key} is not a string`);
    paths.push(p);
  }
  // path の無い Grep / Glob は cwd を検索する
  if (paths.length === 0 && (toolName === "Grep" || toolName === "Glob")) paths.push(cwd);

  // Python の any(... for p in paths for c in candidates(p, cwd)) と同じく、当たったところで後ろのパスは解かない
  for (const p of paths) {
    if (candidates(p, cwd, env).some((c) => inside(c, roots))) return true;
  }
  return false;
}

export const blockInfisicalRead: Handler = async (ctx) => {
  const loaded = await loadPayload(ctx);
  if (!loaded.ok || !isDict(loaded.value)) {
    ctx.err(PARSE_DENIAL);
    return 2;
  }
  let hit: boolean;
  try {
    hit = blocked(loaded.value, ctx.env);
  } catch (e) {
    // Python は except Exception で型の名前だけを出す。JS 側だけで起きる例外 (起きないはず) も止める側に倒す
    const name = e instanceof PyError ? e.name : "Exception";
    ctx.err(`BLOCKED: hook could not judge this call (${name}); refusing to guess.\n`);
    return 2;
  }
  if (!hit) return 0;
  ctx.err(DENIAL);
  return 2;
};
