// herdr の sidebar の印 ($flags) をめぐって、Claude Code の hook (herdr-stopped-token / stopped-marker-clear) と statusline が
// 読み書きする置き場と形。shell 版 (herdr-stopped-token.sh / statusline-command.sh) と同じ名前・同じ中身にする:
// 移す途中で shell 版と Bun 版が同じ /tmp を見ても食い違わないように。
import { isFile, readShellText } from "../../core/fsx.ts";
import { paneKey } from "../../core/herdr.ts";
import { sessionFile } from "./paths.ts";

/** 送った元の値の差分キャッシュ: /tmp/claude-herdr-stopped-<sid>-<pane> */
export function herdrStoppedCache(sessionId: string, pane: string): string {
  return `/tmp/claude-herdr-stopped-${sessionId}-${paneKey(pane)}`;
}

/** 送信を pane ごとに直列にするロック (flock(2) を掛けるファイル): <キャッシュ>.lock */
export function herdrStoppedLock(sessionId: string, pane: string): string {
  return `${herdrStoppedCache(sessionId, pane)}.lock`;
}

/** statusline が作る後ろの 5 枠 (連結済みの文字列): /tmp/claude-herdr-slots-<sid>-<pane> */
export function herdrSlotsFile(sessionId: string, pane: string): string {
  return `/tmp/claude-herdr-slots-${sessionId}-${paneKey(pane)}`;
}

/** session の短い id (sha1 → base32 の 6 文字) の置き場: /tmp/claude-session-<sid>-humanid */
export function humanIdCache(sessionId: string): string {
  return sessionFile(sessionId, "humanid");
}

/** 差分キャッシュの先頭の行。$flags の枠の並びか絵文字を変えたら上げる (hook と statusline で揃える) */
export const FLAGS_FORMAT = "flags-v3";

/** ccx の meta `stopped` (止まった理由) の置き場。shell の "$HOME/..." と同じく文字列で繋ぐ (HOME が空でも同じ先) */
export function stoppedMetaPath(home: string, sessionId: string): string {
  return `${home}/.claude/sessions/${sessionId}/meta/stopped`;
}

/** done marker (archived) の置き場 */
export function archivedPath(home: string, sessionId: string): string {
  return `${home}/.claude/sessions/${sessionId}/archived`;
}

/** meta `stopped` の生の文字列 (無い・読めないときは空) */
export function readStoppedMeta(home: string, sessionId: string): string {
  return readShellText(stoppedMetaPath(home, sessionId));
}

/** done marker があるか。同じ名前のディレクトリは数えない (shell の `[ -f ]`) */
export function isArchived(home: string, sessionId: string): boolean {
  return isFile(archivedPath(home, sessionId));
}

/**
 * 差分キャッシュの中身: 形式の印 / meta の生の文字列 / archived の有無 (1 / 0) / 5 枠 を改行で繋いだ 4 行。
 * 送った印ではなく元の値を書くので、比べる側 (statusline) は対応表を持たずに同じ形を作って比べればよい
 */
export function flagsCacheText(meta: string, archived: boolean, slots: string): string {
  return `${FLAGS_FORMAT}\n${meta}\n${archived ? 1 : 0}\n${slots}`;
}
