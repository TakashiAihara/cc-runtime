// PreToolUse(Bash): claude-config の絶対パスを直書きした命令を止める。
// claude-config の hook-scripts/block-claude-config-hardcoded-path.py を移したもの。
//
// CLAUDE.md は「パスは毎回 cc-path で解き、~/.ghq/... を直書きしない」と決めているが、守られない。
// 実測: 2026-08-18 のセッションで Bash 83 回中 12 回、2026-08-19 は 65 回中 12 回 (18%)。過去 1 か月では 323 回・42 通り、
// うち 89 回は cd との併用で二重の違反。そのホストでは通ってしまうので最後まで気づけない。clone の位置はホストに依り
// (~/.ghq のホストと ~/.ghq_src のホストがある)、同じ命令が別のホストで壊れる。規則として書いても効かないので関門で塞ぐ。
//
// block-git-worktree と同じ方針:
//   - 引用符と heredoc の中身は落とす。「直書きするな」と説明する文章そのものがパスを含むため、それを止めると自分の首を絞める
//   - 入力が読めなければ素通りさせずに止める (壊れた瞬間に関門が消えないように)
import type { Handler } from "../../../core/io.ts";
import { PyError } from "../../../core/py-error.ts";
import { pyGet } from "../../../core/py-value.ts";
import { pyTruthy } from "../../../core/text.ts";
import { pyCompile } from "./collect-pyregex.ts";
import { loadPayload, PARSE_DENIAL, pyCrash, pyIgnoreCaseI, stripLiterals, surfaceAny } from "./py-gate.ts";

const NAME = "block-claude-config-hardcoded-path";

// home の書き方 (絶対パス / ~ / $HOME) + ghq の置き方 + claude-config。
// /root を落とさない: root で動くホストでは直書きがすべて /root/ で始まる。入れた時 (2026-08-19) は /home と /Users しか
// 見ておらず、root のホストでは関門が丸ごと効いていなかった (2026-08-20 に実測で分かった)
const HOME = String.raw`(?:/(?:home|Users)/[^/\s'"]+|/root|~|\$HOME|\$\{HOME\})`;
const HARDCODED_SRC = pyIgnoreCaseI(String.raw`${HOME}/\.ghq(?:_src)?/github\.com/TakashiAihara/claude-config`);

const DENIAL = `BLOCKED: claude-config の絶対パスをハードコードしています。

clone 位置はホスト依存です (~/.ghq のホストと ~/.ghq_src のホストがある)。
このホストでは通っても、同じコマンドが別ホストで壊れます。

cc-path で解決してください:

  CC=$(cc-path)
  git -C "$CC" status --short
  cc-path skills/<name>/SKILL.md

cd は不要です。git なら -C、他のコマンドでも "$CC/..." で組み立てます。
$(dirname "$(readlink -f ~/.claude/CLAUDE.md)") も同じ結果になりますが書かないでください。
この形が残っていると、読んだ人が写して手書きに戻ります。

詳細は global CLAUDE.md の「claude-config / .bootup 配下の変更は…」節を参照。
`;

export const blockClaudeConfigHardcodedPath: Handler = async (ctx) => {
  const loaded = await loadPayload(ctx);
  if (!loaded.ok) {
    ctx.err(PARSE_DENIAL);
    return 2;
  }
  try {
    const command = surfaceAny(pyGet(pyGet(loaded.value, "tool_input", new Map()), "command", ""));
    if (!pyTruthy(command)) return 0;
    if (pyCompile(HARDCODED_SRC, "i").test(stripLiterals(command as string))) {
      ctx.err(DENIAL);
      return 2;
    }
    return 0;
  } catch (e) {
    if (e instanceof PyError) return pyCrash(ctx, NAME, e);
    throw e;
  }
};
