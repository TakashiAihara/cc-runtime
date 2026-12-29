// hook と statusline がやり取りする /tmp のファイル。どちらもここの名前だけを使う。

/** 1 session ごとのファイル: /tmp/claude-session-<session_id>-<suffix> */
export function sessionFile(sessionId: string, suffix: string): string {
  return `/tmp/claude-session-${sessionId}-${suffix}`;
}

/** session の開始時刻を置くファイル: /tmp/claude-session-<session_id> (statusline が最初の描画で書き、経過時間を数える) */
export function sessionStartFile(sessionId: string): string {
  return `/tmp/claude-session-${sessionId}`;
}
