// session id の形。Claude Code は uuid、Devin は slug (`dedicated-mascara` のような小文字の語を - で繋いだ形)。
// hook は payload の session_id の形で主体を見分ける。env (DEVIN_PROJECT_DIR など) は子プロセスに継がれて
// Devin の shell から起きた Claude Code にも漏れるので、見分けには使わない。

/** uuid (大文字も認める)。herdr への報告を Claude Code の session に限る判定に使う */
const UUID_ANY_CASE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;

/** 小文字だけの uuid。Claude Code が作る形そのもので、/tmp の置き場の名前に使ってよいかの判定に使う */
const UUID_LOWER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** 大文字小文字を問わず uuid の形か */
export function isUuid(sessionId: string): boolean {
  return UUID_ANY_CASE.test(sessionId);
}

/** 小文字の uuid の形か (Claude Code が作る形と完全に同じ) */
export function isLowerUuid(sessionId: string): boolean {
  return UUID_LOWER.test(sessionId);
}

/** Devin の slug (小文字の語を - で 2 つ以上繋いだ形、例 `dedicated-mascara`) */
const DEVIN_SLUG = /^[a-z]+(-[a-z]+)+$/;

/** Devin の session id の形か */
export function isDevinSlug(sessionId: string): boolean {
  return DEVIN_SLUG.test(sessionId);
}
