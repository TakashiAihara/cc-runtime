// PreToolUse(Bash): git worktree の「作成」を止める。claude-config の hook-scripts/block-git-worktree.py を移したもの。
//
// CLAUDE.md に禁止と書いても破られたので、規則ではなく関門で塞ぐ。実例: 2026-07-13、repodir (worktree を
// 使わないための仕組み) を作っていたセッション自身が worktree を作った。
// permissions.deny の Bash の pattern は前方一致なので `git -C <path> ...` の形を取りこぼす。ここでは命令の文字列を見る。
// ただし素朴に探すと、PR 本文や commit message で「使うな」と説明した文字列まで止めてしまう (実際に踏んだ)。
// そこで引用符と heredoc の中身を落としてから、命令の位置に出るものだけを見る。
// 読み取り (list) と後始末 (remove / prune) は通す。塞ぐのは作成だけ。
import type { Handler } from "../../../core/io.ts";
import { PyError } from "../../../core/py-error.ts";
import { pyGet } from "../../../core/py-value.ts";
import { pyTruthy } from "../../../core/text.ts";
import { pyCompile } from "./collect-pyregex.ts";
import { loadPayload, PARSE_DENIAL, pyCrash, pyIgnoreCaseI, stripLiterals, surfaceAny } from "./py-gate.ts";

const NAME = "block-git-worktree";

// 命令の位置の git だけを見る。文頭 / 改行 / ; / | / & / $( の直後
const COMMAND_START = String.raw`(?:\A|[\n;|&]|\$\()`;
const GIT_OPTS = String.raw`(?:\s+-[^\s]+(?:\s+[^\s-][^\s]*)?)*`;
const CREATE_SRC = pyIgnoreCaseI(String.raw`${COMMAND_START}\s*git${GIT_OPTS}\s+worktree\s+add\b`);

const DENIAL = `BLOCKED: worktree の作成は禁止されています。

理由 (どれも並列セッション運用を壊す):
  1. 同一ブランチを 2 箇所で checkout できない (fatal: already used by worktree)
  2. 親 repo の .git/worktrees/ に書き込むため、親を汚し dangling エントリを残す
  3. submodule との相性が悪い

代わりに独立した clone を使ってください:

  cd "$(ccx rd new <owner>/<repo> --task '<何をするか>')"

ccx が無い環境なら git clone --local で代替できます (同一 fs なら hardlink)。

詳細は global CLAUDE.md の該当節を参照。
`;

export const blockGitWorktree: Handler = async (ctx) => {
  const loaded = await loadPayload(ctx);
  if (!loaded.ok) {
    // 入力が読めないときに素通りさせると、壊れた瞬間に関門が消える。通さずに止める
    ctx.err(PARSE_DENIAL);
    return 2;
  }
  try {
    const command = surfaceAny(pyGet(pyGet(loaded.value, "tool_input", new Map()), "command", ""));
    if (!pyTruthy(command)) return 0;
    if (pyCompile(CREATE_SRC, "i").test(stripLiterals(command as string))) {
      ctx.err(DENIAL);
      return 2;
    }
    return 0;
  } catch (e) {
    if (e instanceof PyError) return pyCrash(ctx, NAME, e);
    throw e;
  }
};
