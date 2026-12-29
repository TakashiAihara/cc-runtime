// Devin の sessions.db を読む。Devin が書いている最中の db なので read-only で開き、ロックで待つ上限を決める。
// Python 版は mode=ro で開けないとき immutable=1 に落としていた。ここは落とさず、read-only で開けなければ「読めない」として
// 扱う (呼ぶ側は読めないときの振る舞いを持っている)。immutable は lock も -wal も見ないので、Devin が書いている最中だと古い値を
// 正しい値として返す。
import { Database } from "bun:sqlite";

/** read-only で開き、busy_timeout を掛ける。開けなければ undefined */
export function openSessionsDb(path: string, busyTimeoutMs: number): Database | undefined {
  try {
    const db = new Database(path, { readonly: true });
    try {
      db.run(`pragma busy_timeout=${Math.max(0, Math.floor(busyTimeoutMs))}`);
    } catch {
      // 掛けられなくても読む
    }
    return db;
  } catch {
    return undefined;
  }
}
