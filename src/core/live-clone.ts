// claude-config (Claude Code と Devin の設定を持つ repo) の live clone の場所。どの主体の hook も使う。
// shell 版は `dirname "$(readlink -f "$HOME/.claude/CLAUDE.md")"` で引いていた。
// ~/.claude/CLAUDE.md は bin/install が live clone の CLAUDE.global.md に張る symlink なので、hook がどこに置かれていても
// (Bun 版は 1 本のバイナリで、hook-scripts/ のように live clone の中にはいない) この 1 本で live clone に辿り着ける。
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { absoluteHome } from "./proc.ts";

/**
 * GNU `readlink -f` と同じ: 途中の symlink を全部辿った絶対パス。最後の要素だけは無くてよい (無い名前もそのまま返す)。
 * それより前が無い・辿れないときは undefined (readlink -f は何も出さずに失敗する)
 */
export function readlinkF(p: string): string | undefined {
  try {
    return realpathSync(p);
  } catch {
    // 下で 1 段ずつ辿る
  }
  let cur = resolve(p);
  // symlink の輪で止まらないよう、辿る回数に上限を置く (Linux の ELOOP と同じ 40)
  for (let i = 0; i < 40; i++) {
    let isLink: boolean;
    try {
      isLink = lstatSync(cur).isSymbolicLink();
    } catch {
      // 最後の要素が無い: 親だけを正規化して名前を足す
      try {
        return join(realpathSync(dirname(cur)), basename(cur));
      } catch {
        return undefined;
      }
    }
    if (!isLink) return undefined;
    cur = resolve(dirname(cur), readlinkSync(cur));
  }
  return undefined;
}

/**
 * live clone = ~/.claude/CLAUDE.md の symlink を辿った先の dir。~/.claude はあって CLAUDE.md が無いとき (symlink でないときも) は
 * ~/.claude の実体を返し、~/.claude が無いときは undefined。
 * shell 版はここで dirname "" = "." になり、呼び手が cwd (どこかの repo) の bin/ を live clone の bin/ として走らせていた。
 * home が相対パスのときも辿り先が cwd 基準になるので undefined にする。
 * 呼び手は undefined を「そこにあるはずのファイルが無い」と同じに扱い、cwd からは何も引かない
 */
export function liveCloneDir(home: string): string | undefined {
  if (absoluteHome(home) === undefined) return undefined;
  const link = readlinkF(join(home, ".claude", "CLAUDE.md"));
  return link === undefined ? undefined : dirname(link);
}
