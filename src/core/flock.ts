// flock(2) のロック。shell 版は flock(1) か perl の flock で同じファイルに掛けていた。
// 同じ flock(2) を libc から呼ぶので、移す途中で shell 版と Bun 版が同じロックファイルを取り合っても排他になる。
// flock(2) はプロセスが落ちれば外れるので、持ち主の生死を見る必要も、残骸の掃除も要らない。
import { closeSync, openSync } from "node:fs";

export const LOCK_EX = 2;
export const LOCK_NB = 4;
export const LOCK_UN = 8;

export type FlockFn = (fd: number, op: number) => number;
let flockFn: FlockFn | null | undefined;

/** libc の名前の候補。glibc の Linux・その他の Linux / BSD・macOS の順に試す */
export const LIBC_CANDIDATES = ["libc.so.6", "libc.so", "libc.dylib", "/usr/lib/libSystem.B.dylib"];

/**
 * libc の flock(2)。読み込めない (FFI が使えない・libc が見つからない) 機械では null。
 * ここ (acquireLock) と hooks/retro-fork-lock.ts の withLedgerLock がこの 1 つを使う。以前は候補の名前が
 * 片方だけ 1 つ (libc.so.6 か libSystem) で、libc.so.6 の無い機械では片方だけロックが掛からなかった。
 * 開き方 (`>>` か `9>`) と待ちきれなかったときの扱いは shell 版ごとに違うので、それぞれの側に残す。
 * require にしておくと、ffi の無い実行環境でも読み込みで落ちず、同期の呼び手からも使える
 */
export function loadFlock(): FlockFn | null {
  if (flockFn !== undefined) return flockFn;
  flockFn = null;
  try {
    const ffi = require("bun:ffi") as typeof import("bun:ffi");
    for (const name of LIBC_CANDIDATES) {
      try {
        const lib = ffi.dlopen(name, { flock: { args: [ffi.FFIType.i32, ffi.FFIType.i32], returns: ffi.FFIType.i32 } });
        flockFn = (fd, op) => lib.symbols.flock(fd, op) as number;
        break;
      } catch {
        // 次の名前
      }
    }
  } catch {
    // ffi が無い
  }
  return flockFn;
}

export type FileLock = {
  release(): void;
};

/**
 * path に排他の flock(2) を掛ける。取れるまで waitMs まで待ち (flock -w と同じ)、取れなければ null。
 * ロックの仕組みが使えない機械でも null (shell 版も flock も perl も無ければ送らずに抜けた)。
 * fd は close-on-exec で開くので、子に継がせない (子が残ってもロックを握らない)
 */
export async function acquireLock(path: string, waitMs: number, pollMs = 20): Promise<FileLock | null> {
  const flock = loadFlock();
  if (flock === null) return null;
  let fd: number;
  try {
    fd = openSync(path, "a");
  } catch {
    return null;
  }
  const deadline = performance.now() + waitMs;
  for (;;) {
    if (flock(fd, LOCK_EX | LOCK_NB) === 0) {
      let held = true;
      return {
        release() {
          if (!held) return;
          held = false;
          flock(fd, LOCK_UN);
          closeSync(fd);
        },
      };
    }
    if (performance.now() >= deadline) {
      closeSync(fd);
      return null;
    }
    await Bun.sleep(pollMs);
  }
}
