// ledger の lock。shell 版は `flock -w 30 9` で "$LEDGER.lock" に flock(2) を掛けていた (flock の無い macOS では lock なし)。
// 同じファイルに同じ flock(2) を掛けるので、移行期に shell 版の runner と Bun 版の hook が同じ ledger を触っても排他が効く。
// flock(2) は Bun / Node の API に無いので libc を bun:ffi で呼ぶ。libc を開けないホストでは shell 版の macOS と同じく lock なしで進む
// libc の読み込みは core/flock.ts の loadFlock (候補の名前の並びを 1 つにする)。開き方 ("w") と待ちきれなかったときの扱い
// (onTimeout の後 lock なしで body を走らせる) は shell 版のこの書き方のものなので、ここに残す
import { closeSync, openSync } from "node:fs";
import { LOCK_EX, LOCK_NB, loadFlock } from "../../../core/flock.ts";

/**
 * `( flock -w <sec> 9 || onTimeout; body ) 9> path` と同じ。path は shell の `9>` と同じく作って空にする。
 * 開けなければ、subshell の redirect の失敗と同じく body を走らせない。runWithoutFile なら (`exec 9>` の失敗と同じく) lock なしで走らせる
 */
export function withLedgerLock<T>(path: string, waitSec: number, runWithoutFile: boolean, onTimeout: () => void, body: () => T): T | undefined {
  let fd: number;
  try {
    fd = openSync(path, "w");
  } catch {
    return runWithoutFile ? body() : undefined;
  }
  try {
    const flock = loadFlock();
    if (flock !== null) {
      const end = Date.now() + waitSec * 1000;
      for (;;) {
        if (flock(fd, LOCK_EX | LOCK_NB) === 0) break;
        if (Date.now() >= end) {
          onTimeout();
          break;
        }
        Bun.sleepSync(20);
      }
    }
    return body();
  } finally {
    // close で lock も外れる
    closeSync(fd);
  }
}
