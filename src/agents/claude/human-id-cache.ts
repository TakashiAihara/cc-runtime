// Claude Code の session の短い id の置き場 (/tmp/claude-session-<sid>-humanid) の読み書き。
// statusline・herdr-workspace-sid-label・precompact-retro-fork・cc-sid が同じ値を使う。
// 導き方は core/human-id.ts の computeHumanId。置き場の読み方は使う側の shell 版ごとに違ったので 2 つ持つ:
//   humanId()              hook 用。置き場が空なら空を返す (herdr-workspace-sid-label.sh が導き直さなかった)
//   refreshHumanIdCache()  statusline 用。置き場が無い・空なら導き直して書く (statusline-command.sh がそうしていた)
import { writeFileSync } from "node:fs";
import { isFile, readText } from "../../core/fsx.ts";
import { computeHumanId } from "../../core/human-id.ts";
import { humanIdCache } from "./herdr-paths.ts";

/**
 * hook 用。置き場 (/tmp/claude-session-<sid>-humanid) があればその 1 行目 (\r \n を除く)、無ければ導く。
 * 置き場が空なら空を返す (shell 版も導き直さない)
 */
export function humanId(sessionId: string): string {
  const cache = humanIdCache(sessionId);
  if (!isFile(cache)) return computeHumanId(sessionId);
  const first = (readText(cache) ?? "").split("\n")[0] ?? "";
  return first.replace(/[\r\n]/g, "");
}

/**
 * statusline 用。置き場を `$(cat file)` と同じく読み (末尾の改行をすべて落とす)、無い・空なら導き直して書く。
 * humanId() と違い空の置き場も導き直すのは、statusline の描画が置き場を作る側で、cc-sid がそれを読むため
 * (空のまま置くと cc-sid が sid を返せない)。書けなくても導いた値を返す
 */
export function refreshHumanIdCache(sessionId: string): string {
  const cache = humanIdCache(sessionId);
  const cached = isFile(cache) ? (readText(cache) ?? "").replace(/\n+$/, "") : "";
  if (cached !== "") return cached;
  const hid = computeHumanId(sessionId);
  try {
    writeFileSync(cache, hid);
  } catch {
    // 書けなくても描く
  }
  return hid;
}
