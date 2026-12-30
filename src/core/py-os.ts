// Python の os / os.path (posixpath, Python 3.13) のうち、パスを解く部分を同じ結果になるように移したもの。
// Python で書かれていた hook (Devin の guard など) を移すときに使う。
//
// Python はパスを str で持ち、syscall の直前に fs の encoding (UTF-8 + surrogateescape) で bytes にする。
// ここも同じにする: 文字列で持ち、fs に触る直前に fsEncode で Buffer にして渡す (JS の文字列のまま渡すと、
// 壊れた UTF-8 の名前や片割れの surrogate が U+FFFD に化けて別のファイルを指しうる)。
//   - U+DC80〜U+DCFF の片割れの surrogate は元の 1 バイトに戻す (surrogateescape)
//   - それ以外の片割れの surrogate は UnicodeEncodeError、NUL は ValueError (Python と同じく投げる。OSError ではない)
// fs から読んだ名前 (readdir・readlink) は fsDecode で逆向きに読む。
import { lstatSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { getpwnamDir, getpwuidDir } from "./pwd.ts";
import { PyError } from "./py-error.ts";

/**
 * 呼び手が置く展開の上限 (Python の glob には無い)。entries は列挙・stat してよい名前の残りの数、until は now (省けば performance.now()) の時計での期限。
 * 越えたら GlobBudgetExceeded を投げる。見るのは syscall の合間だけで (realpath は fs に聞く要素 64 個ごと)、1 回の syscall が
 * 止まった (固まった mount) ときの時間は縛らない
 */
export type GlobBudget = {
  entries: number;
  readonly until: number;
  /** 時刻 (ミリ秒)。省けば performance.now()。until はこの時計の値で書く。テストが段ごとに期限を切るために差し替える */
  readonly now?: () => number;
};

export class GlobBudgetExceeded extends Error {}

/** n 件を数え、上限か期限を越えていたら投げる。budget が無ければ何もしない */
export function charge(budget: GlobBudget | undefined, n: number): void {
  if (budget === undefined) return;
  budget.entries -= n;
  // performance.now は performance から切り離して呼ぶと、受け手を確かめる実装では TypeError になる
  const now = budget.now !== undefined ? budget.now() : performance.now();
  if (budget.entries < 0 || now > budget.until) throw new GlobBudgetExceeded();
}

// ── fs の encoding ──────────────────────────────────────

/**
 * os.fsencode と同じ: UTF-8 + surrogateescape。NUL があれば ValueError (nulMessage は Python の文言)。
 * encode できない片割れの surrogate は UnicodeEncodeError
 */
export function fsEncode(s: string, nulMessage = "embedded null byte"): Buffer {
  // 片割れの surrogate も NUL も無ければ素の UTF-8 と同じ (u を付けると対になった surrogate には当たらない)。
  // glob の展開で数万回呼ばれるので、1 字ずつの道を通さない
  if (!/[\0\ud800-\udfff]/u.test(s)) return Buffer.from(s, "utf8");
  const out: number[] = [];
  const cps = Array.from(s);
  for (let i = 0; i < cps.length; i++) {
    const ch = cps[i] as string;
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0xdc80 && cp <= 0xdcff) out.push(cp - 0xdc00);
    else if (cp >= 0xd800 && cp <= 0xdfff) throw surrogateError(cps, i);
    else out.push(...Buffer.from(ch, "utf8"));
  }
  if (out.includes(0)) throw new PyError("ValueError", nulMessage);
  return Buffer.from(out);
}

/**
 * Python の UTF-8 encoder が surrogateescape で落ちたときの UnicodeEncodeError。範囲は落ちた字から、続く surrogate の並びの終わりまで
 * (位置は code point で数える)。1 字なら `character '\\ud800' in position 4`、2 字以上なら `characters in position 2-3`
 */
function surrogateError(cps: string[], at: number): PyError {
  let end = at + 1;
  while (end < cps.length) {
    const c = (cps[end] as string).codePointAt(0) ?? 0;
    if (c < 0xd800 || c > 0xdfff) break;
    end++;
  }
  const cp = (cps[at] as string).codePointAt(0) ?? 0;
  const what = end - at === 1 ? `character '\\u${cp.toString(16)}' in position ${at}` : `characters in position ${at}-${end - 1}`;
  return new PyError("UnicodeEncodeError", `'utf-8' codec can't encode ${what}: surrogates not allowed`);
}

/** at から始まる正しい UTF-8 の 1 文字のバイト数。正しくなければ 0 (overlong・surrogate・U+10FFFF 超えも 0) */
export function utf8SeqLen(b: Uint8Array, at: number): number {
  const c0 = b[at] ?? 0;
  const cont = (k: number, lo = 0x80, hi = 0xbf) => {
    const c = b[at + k];
    return c !== undefined && c >= lo && c <= hi;
  };
  if (c0 < 0x80) return 1;
  if (c0 >= 0xc2 && c0 <= 0xdf) return cont(1) ? 2 : 0;
  if (c0 === 0xe0) return cont(1, 0xa0) && cont(2) ? 3 : 0;
  if ((c0 >= 0xe1 && c0 <= 0xec) || c0 === 0xee || c0 === 0xef) return cont(1) && cont(2) ? 3 : 0;
  if (c0 === 0xed) return cont(1, 0x80, 0x9f) && cont(2) ? 3 : 0;
  if (c0 === 0xf0) return cont(1, 0x90) && cont(2) && cont(3) ? 4 : 0;
  if (c0 >= 0xf1 && c0 <= 0xf3) return cont(1) && cont(2) && cont(3) ? 4 : 0;
  if (c0 === 0xf4) return cont(1, 0x80, 0x8f) && cont(2) && cont(3) ? 4 : 0;
  return 0;
}

/** os.fsdecode と同じ: UTF-8 として読み、読めないバイトは 1 つずつ U+DC80〜U+DCFF にする (surrogateescape) */
export function fsDecode(b: Uint8Array): string {
  let out = "";
  let i = 0;
  while (i < b.length) {
    const n = utf8SeqLen(b, i);
    if (n === 0) {
      out += String.fromCharCode(0xdc00 + (b[i] ?? 0));
      i += 1;
    } else {
      out += Buffer.from(b.subarray(i, i + n)).toString("utf8");
      i += n;
    }
  }
  return out;
}

// ── posixpath の文字列の操作 ──────────────────────────────

/** os.path.isabs */
export function isabs(p: string): boolean {
  return p.startsWith("/");
}

/** os.path.join */
export function pathJoin(a: string, ...rest: string[]): string {
  let path = a;
  for (const b of rest) {
    if (b.startsWith("/")) path = b;
    else if (path === "" || path.endsWith("/")) path += b;
    else path += `/${b}`;
  }
  return path;
}

/** os.path.split: [head, tail]。head は (全部が / でなければ) 末尾の / を落とす */
export function pathSplit(p: string): [string, string] {
  const i = p.lastIndexOf("/") + 1;
  let head = p.slice(0, i);
  const tail = p.slice(i);
  if (head !== "" && head !== "/".repeat(head.length)) head = head.replace(/\/+$/, "");
  return [head, tail];
}

/** os.path.dirname */
export function dirname(p: string): string {
  return pathSplit(p)[0];
}

/** os.path.basename */
export function basename(p: string): string {
  return p.slice(p.lastIndexOf("/") + 1);
}

/** os.path.normpath (字面だけで . と .. を畳む。先頭のちょうど 2 つの / は残す) */
export function normpath(path: string): string {
  if (path === "") return ".";
  let initial = path.startsWith("/") ? 1 : 0;
  if (initial === 1 && path.startsWith("//") && !path.startsWith("///")) initial = 2;
  const comps: string[] = [];
  for (const comp of path.split("/")) {
    if (comp === "" || comp === ".") continue;
    if (comp !== ".." || (initial === 0 && comps.length === 0) || (comps.length > 0 && comps.at(-1) === "..")) comps.push(comp);
    else if (comps.length > 0) comps.pop();
  }
  const out = "/".repeat(initial) + comps.join("/");
  return out === "" ? "." : out;
}

/**
 * os.path.expanduser。`~` は env の HOME (無ければ passwd の自分の home)、`~user` は passwd の user の home。
 * 引けなければ (passwd に居ない) そのまま返す。home の末尾の / は落とし、空になれば `/`
 */
export function expanduser(path: string, env: Readonly<Record<string, string | undefined>>): string {
  if (!path.startsWith("~")) return path;
  let i = path.indexOf("/", 1);
  if (i < 0) i = path.length;
  let userhome: string | undefined;
  if (i === 1) {
    if (env.HOME === undefined) {
      const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
      if (uid === undefined) return path;
      userhome = getpwuidDir(uid);
    } else userhome = env.HOME;
  } else {
    userhome = getpwnamDir(path.slice(1, i));
  }
  if (userhome === undefined) return path;
  userhome = userhome.replace(/\/+$/, "");
  return userhome + path.slice(i) || "/";
}

// ── fs に触るもの ───────────────────────────────────────

/** realpath の links に覚える件数の上限。ふつうのパスの長さでは 1 件 200〜650 バイトで、表は 30 MB 前後まで (キーは件数で縛り、長さでは縛らない) */
export const LINKS_MAX = 50_000;

/** os.getcwd() */
export function getcwd(): string {
  return process.cwd();
}

/**
 * os.path.realpath (strict=False、Python 3.13 の実装)。symlink を 1 つずつ辿り、無い・読めない部分は字面のまま残す。
 * .. は辿った後のパスで 1 つ上がる。symlink の輪は、輪に入ったところから先を字面のまま残す。
 * 相対パスは getcwd() から解く。fs の失敗 (OSError) は飲み、encode の失敗 (NUL など) は投げる。
 * budget を渡すと、期限を越えたところで GlobBudgetExceeded を投げる。
 * links を渡すと、在る要素の lstat / readlink の結果 (行き先 / symlink でない false) を LINKS_MAX 件までそこに覚え、次から fs に聞かない。
 * 無い・読めない要素 (null) は覚えない。fs が変わらない間 (1 回の hook の中) だけ渡す前提で、途中で symlink が変わっても覚えた方を使う
 */
export function realpath(filename: string, cwd: () => string = getcwd, budget?: GlobBudget, links?: Map<string, string | false | null>): string {
  const rest: (string | null)[] = filename.split("/").reverse();
  let partCount = rest.length;
  let path = filename.startsWith("/") ? "/" : cwd();
  const seen = new Map<string, string | null>();
  // 無い・読めない要素より下は fs に聞いても失敗するので、.. で上がるまで省く (要素の多い無いパスで、毎回全体を encode すると 2 乗になる)
  let missing = false;
  let asked = 0;
  while (partCount > 0) {
    const name = rest.pop();
    if (name === null) {
      // 辿り終えた symlink の行き先を覚える
      seen.set(rest.pop() as string, path);
      continue;
    }
    if (name === undefined) break;
    partCount--;
    if (name === "" || name === ".") continue;
    if (name === "..") {
      path = path.slice(0, path.lastIndexOf("/")) || "/";
      missing = false;
      continue;
    }
    const newpath = path === "/" ? path + name : `${path}/${name}`;
    // NUL と片割れの surrogate のある名前は、無い dir の下でも encode して同じ失敗を投げる
    if (missing && !/[\0\ud800-\udfff]/u.test(name)) {
      path = newpath;
      continue;
    }
    // 長いパスは 1 要素ごとの encode と lstat が積み上がるので期限を見る。遅れは 64 要素ぶんで足り、短いパスでは時計を読まない
    if (++asked % 64 === 0) charge(budget, 0);
    // encode の失敗は OSError ではないので飲まない (Python の os.lstat も ValueError を投げる)
    let link = links?.get(newpath);
    if (link === undefined) {
      const enc = fsEncode(newpath);
      try {
        link = lstatSync(enc).isSymbolicLink() ? fsDecode(readlinkSync(enc, { encoding: "buffer" })) : false;
      } catch {
        // OSError (無い・読めない) は飲んで字面のまま進む
        link = null;
      }
      // 無い要素は覚えない。長い語の接尾辞ごとの候補は全部が違う無いパスで、覚えるとキーの長さの合計が 2 乗で増える
      if (link !== null && links !== undefined && links.size < LINKS_MAX) links.set(newpath, link);
    }
    if (link === null) {
      missing = true;
      path = newpath;
      continue;
    }
    if (link === false) {
      path = newpath;
      continue;
    }
    if (seen.has(newpath)) {
      const cached = seen.get(newpath);
      // まだ解けていない symlink にまた来た = 輪。ここから先は字面のまま
      path = cached !== null && cached !== undefined ? cached : newpath;
      continue;
    }
    const target = link;
    if (target.startsWith("/")) path = "/";
    seen.set(newpath, null);
    rest.push(newpath);
    rest.push(null);
    const targetParts = target.split("/").reverse();
    rest.push(...targetParts);
    partCount += targetParts.length;
  }
  return path;
}

/** os.path.lexists: lstat できるか。fs の失敗も encode の失敗も false */
export function lexists(p: string): boolean {
  try {
    lstatSync(fsEncode(p));
    return true;
  } catch {
    return false;
  }
}

/** os.path.isdir: stat (symlink を辿る) して dir か。fs の失敗も encode の失敗も false */
export function isdir(p: string): boolean {
  try {
    return statSync(fsEncode(p)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * glob の _listdir と同じ: dir の中の名前 (dironly なら symlink を辿って dir のものだけ)。
 * 開けなければ空。dir の encode の失敗は投げる (Python の os.scandir も ValueError を投げる)
 */
export function listdir(dir: string, dironly: boolean, budget?: GlobBudget): string[] {
  const enc = fsEncode(dir === "" ? "." : dir);
  // 開けない dir を何万回も試す展開 (a/*/b/*) も、期限の内で止める
  charge(budget, 0);
  let names: Buffer[];
  try {
    names = readdirSync(enc, { encoding: "buffer" });
  } catch {
    return [];
  }
  // dironly で捨てる名前も stat するので、捨てる前の数で数える
  charge(budget, names.length);
  const out: string[] = [];
  for (const raw of names) {
    const name = fsDecode(raw);
    if (dironly) {
      charge(budget, 0);
      try {
        if (!statSync(Buffer.concat([enc, Buffer.from("/"), raw])).isDirectory()) continue;
      } catch {
        continue;
      }
    }
    out.push(name);
  }
  return out;
}
