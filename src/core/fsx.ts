import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { chompAll } from "./shell-env.ts";

/** ファイルや子プロセスの失敗 (Python の OSError に当たるもの)。code だけを持つもの (引数の誤りなど) は含めない */
export function isOsError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const { errno, syscall } = e as NodeJS.ErrnoException;
  return typeof errno === "number" && typeof syscall === "string";
}

/** 隣に書いてから rename で置き換える (読む側が書きかけを見ない) */
export function writeAtomic(path: string, data: string): void {
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

/** `[ -f ]` / os.path.isfile (symlink は辿る)。stat できなければ false */
export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** `[ -d ]` / os.path.isdir (symlink は辿る)。stat できなければ false */
export function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** `[ -e ]` / os.path.exists (symlink は辿る)。stat できなければ (NUL を含む path も) false */
export function exists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

/** 読めなければ undefined */
export function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** shell の `$(<file)` と同じ読み方: 読めなければ空、末尾の改行はすべて落とす */
export function readShellText(path: string): string {
  try {
    return chompAll(readFileSync(path, "utf8"));
  } catch {
    return "";
  }
}
