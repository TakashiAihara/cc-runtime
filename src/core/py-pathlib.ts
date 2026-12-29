// Python の pathlib (PurePosixPath, Python 3.13) のうち、パスの字面の扱いと Path.mkdir(parents=True, exist_ok=True) を
// 同じ結果になるように移したもの。Python で書かれていた hook が Path(...) / "x" で組んだパスに触るところで使う。
// pathlib は組んだ時点で字面を畳む (// を 1 つに、. の段を落とす、末尾の / を落とす。.. は残す) ので、
// node の path.join (.. も畳む) とは指す先が変わりうる。
import { mkdirSync, statSync } from "node:fs";
import { fsEncode, pathJoin } from "./py-os.ts";

type Parsed = { root: string; parts: string[] };

/** posixpath.splitroot と PurePath._parse_path */
function parse(path: string): Parsed {
  if (path === "") return { root: "", parts: [] };
  let root = "";
  let rel = path;
  if (path.startsWith("/")) {
    // ちょうど 2 つの / だけは残す (POSIX が意味を決めていない形)
    if (path[1] !== "/" || path[2] === "/") {
      root = "/";
      rel = path.slice(1);
    } else {
      root = "//";
      rel = path.slice(2);
    }
  }
  return { root, parts: rel.split("/").filter((x) => x !== "" && x !== ".") };
}

const format = (p: Parsed): string => (p.root + p.parts.join("/") || ".");

/** PurePosixPath(*segments) の str (os.path.join で繋いでから畳む) */
export function purePath(...segments: string[]): string {
  if (segments.length === 0) return ".";
  return format(parse(pathJoin(segments[0]!, ...segments.slice(1))));
}

/** PurePath.name (最後の段。段が無ければ "") */
export function pureName(path: string): string {
  return parse(path).parts.at(-1) ?? "";
}

/** PurePath.parent (段が無ければ自分) */
export function pureParent(path: string): string {
  const p = parse(path);
  if (p.parts.length === 0) return format(p);
  return format({ root: p.root, parts: p.parts.slice(0, -1) });
}

/** PurePath.with_suffix(suffix)。stem が空なら Python は ValueError なので undefined */
export function pureWithSuffix(path: string, suffix: string): string | undefined {
  const name = pureName(path);
  const i = name.lastIndexOf(".");
  const stem = i > 0 && i < name.length - 1 ? name.slice(0, i) : name;
  if (stem === "") return undefined;
  const parent = pureParent(path);
  return purePath(parent, stem + suffix);
}

/**
 * Path(path).mkdir(parents=True, exist_ok=True)。
 * 無い親から作り、既にある (または作れないが dir として在る) なら黙る。それ以外は投げる。
 * fs に渡す名前は os.fsencode と同じく bytes にする (壊れた名前を U+FFFD に化かさない)
 */
export function pureMkdirParents(path: string): void {
  try {
    mkdirSync(fsEncode(path), 0o777);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      const parent = pureParent(path);
      if (parent === path) throw e;
      pureMkdirParents(parent);
      try {
        mkdirSync(fsEncode(path), 0o777);
      } catch (e2) {
        if (!isDir(path)) throw e2;
      }
      return;
    }
    // EEXIST に限らない (EACCES や EROFS が先に返ることがある)。dir として在れば良い
    if (!isDir(path)) throw e;
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(fsEncode(path)).isDirectory();
  } catch {
    return false;
  }
}
