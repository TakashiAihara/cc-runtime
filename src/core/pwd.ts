// passwd の home を libc から引く (Python の pwd.getpwnam(name).pw_dir / pwd.getpwuid(uid).pw_dir)。
// os.path.expanduser の `~user` と、HOME が無いときの `~` に使う。シェルも同じく passwd (NSS) で展開するので、
// /etc/passwd を自分で読まずに libc の getpwnam / getpwuid を FFI で呼ぶ (LDAP などの NSS の先も引ける)。
//
// 戻り値: 見つかれば home (fs の encoding で読む。壊れた UTF-8 は Python と同じく surrogateescape)、
// 見つからなければ undefined (Python の KeyError)。FFI が使えない・struct の形を知らない機械では投げる
// (引けないのに「居ない」と答えると、Python 版が展開して止めるパスを素通りさせうるので)。
import { LIBC_CANDIDATES } from "./flock.ts";
import { fsDecode, fsEncode } from "./py-os.ts";
import { PyError } from "./py-error.ts";

type PwdLib = {
  getpwnam(name: Uint8Array): number | null;
  getpwuid(uid: number): number | null;
  readCString(ptr: number): Uint8Array;
  readPtr(ptr: number, offset: number): number | null;
};

let lib: PwdLib | null | undefined;

function loadPwd(): PwdLib | null {
  if (lib !== undefined) return lib;
  lib = null;
  try {
    const ffi = require("bun:ffi") as typeof import("bun:ffi");
    for (const name of LIBC_CANDIDATES) {
      try {
        const l = ffi.dlopen(name, {
          getpwnam: { args: [ffi.FFIType.ptr], returns: ffi.FFIType.ptr },
          getpwuid: { args: [ffi.FFIType.u32], returns: ffi.FFIType.ptr },
        });
        lib = {
          getpwnam: (n) => l.symbols.getpwnam(n) as number | null,
          getpwuid: (u) => l.symbols.getpwuid(u) as number | null,
          readPtr: (p, off) => (ffi.read.ptr(p as never, off) as number) || null,
          readCString: (p) => {
            let n = 0;
            while (ffi.read.u8(p as never, n) !== 0) n++;
            return new Uint8Array(ffi.toBuffer(p as never, 0, n));
          },
        };
        break;
      } catch {
        // 次の名前
      }
    }
  } catch {
    // ffi が無い
  }
  return lib;
}

/**
 * struct passwd の pw_dir の位置 (64 bit)。glibc / musl: name, passwd, uid, gid, gecos, dir。
 * macOS / BSD: name, passwd, uid, gid, change, class, gecos, dir
 */
function pwDirOffset(): number {
  if (process.arch !== "x64" && process.arch !== "arm64") throw new PyError("OSError", "passwd lookup is not supported on this architecture");
  if (process.platform === "linux") return 32;
  if (process.platform === "darwin" || process.platform === "freebsd") return 48;
  throw new PyError("OSError", "passwd lookup is not supported on this platform");
}

function homeOfEntry(l: PwdLib, ent: number | null): string | undefined {
  if (ent === null || ent === 0) return undefined;
  const dir = l.readPtr(ent, pwDirOffset());
  // pw_dir が NULL の entry は Python では None になり、続く rstrip で落ちる。ここでは引けなかった扱いで投げる
  if (dir === null) throw new PyError("OSError", "passwd entry has no home directory");
  return fsDecode(l.readCString(dir));
}

/** pwd.getpwnam(name).pw_dir。居なければ undefined。name の NUL や encode できない文字は Python と同じく投げる */
export function getpwnamDir(name: string): string | undefined {
  const enc = fsEncode(name, "embedded null character");
  const l = loadPwd();
  if (l === null) throw new PyError("OSError", "passwd lookup is unavailable (no libc via FFI)");
  const buf = new Uint8Array(enc.length + 1);
  buf.set(enc);
  return homeOfEntry(l, l.getpwnam(buf));
}

/** pwd.getpwuid(uid).pw_dir。居なければ undefined */
export function getpwuidDir(uid: number): string | undefined {
  const l = loadPwd();
  if (l === null) throw new PyError("OSError", "passwd lookup is unavailable (no libc via FFI)");
  return homeOfEntry(l, l.getpwuid(uid));
}
