// Python の fnmatch と glob (Python 3.13) を同じ結果になるように移したもの。
//
// fnmatch: translate() が作る正規表現と同じ意味の JS の正規表現を作る。
//   - `*` は `/` も含めて何にでも当たる (glob と違い、パスの区切りを特別扱いしない)。`?` は任意の 1 文字 (改行も)
//   - `[...]` は Python と同じ手順で中身を作り (`!` の否定、`]` を先頭に置ける、空の範囲を落とす、`-` の扱い)、
//     それを re のクラスとして読むのと同じく解釈する。閉じない `[` は文字の `[`
//   - 文字は code point で数える (JS の u フラグ)。字は全部 \u{...} で書くので、JS の正規表現の記号と衝突しない
//   - 間の `*X*` は Python と同じく「一番短い X までを戻らずに取る」(Python の (?>.*?X)。JS には原子的な group が
//     無いので (?=(.*?X))\N で同じことをする)。長い名前で指数的に遅くならない
// glob: glob.glob(pathname) (recursive=False・include_hidden=False)。`**` は `*` と同じ、`.` で始まる名前は
//   pattern も `.` で始まるときだけ当てる。名前の並びは readdir の順 (Python も順は決めない)。
import { charge, type GlobBudget, isdir, lexists, listdir, pathJoin, pathSplit } from "./py-os.ts";
import { PyError } from "./py-error.ts";

const STAR = Symbol("STAR");
type Part = typeof STAR | string;

/** 1 文字 (code point) を JS の正規表現の字にする */
function lit(ch: string): string {
  return `\\u{${(ch.codePointAt(0) ?? 0).toString(16)}}`;
}

function cp(ch: string | undefined): number {
  if (ch === undefined || ch === "") throw new PyError("IndexError", "string index out of range");
  return ch.codePointAt(0) ?? 0;
}

/**
 * translate() が作った `[stuff]` の stuff を、Python の re (sre_parse) がクラスとして読むのと同じく読んで、
 * JS のクラスにする。stuff に出る `\` は、続く 1 文字をそのまま字にする形 (`\\`・`\-`・`\&`・`\^` など) だけ
 */
function classToJs(stuff: string): string {
  const t = Array.from(stuff);
  let pos = 0;
  const get = (): string | null => {
    if (pos >= t.length) return null;
    const c = t[pos++] ?? "";
    if (c !== "\\") return c;
    const n = t[pos++];
    if (n === undefined) throw new PyError("PatternError", "bad escape (end of pattern)");
    if (/^[A-Za-z0-9]$/.test(n)) throw new PyError("PatternError", `bad escape \\${n}`);
    return `\\${n}`;
  };
  const code = (tok: string) => cp(tok.length > 1 && tok.startsWith("\\") ? tok.slice(1) : tok);
  let negate = false;
  if (t[0] === "^") {
    negate = true;
    pos = 1;
  }
  const items: string[] = [];
  for (;;) {
    const thisTok = get();
    if (thisTok === null) break;
    // stuff の途中に閉じの ] は出ない (translate が先頭にしか置かない)。出たら読み方が変わるので止める
    if (thisTok === "]" && items.length > 0) throw new PyError("PatternError", "unexpected ] in character set");
    const lo = code(thisTok);
    if (t[pos] === "-") {
      pos++;
      const that = get();
      if (that === null) {
        // `a-]`: 字の a と字の -
        items.push(`\\u{${lo.toString(16)}}`, lit("-"));
        break;
      }
      const hi = code(that);
      if (hi < lo) throw new PyError("PatternError", `bad character range ${thisTok}-${that}`);
      items.push(`\\u{${lo.toString(16)}}-\\u{${hi.toString(16)}}`);
    } else {
      items.push(`\\u{${lo.toString(16)}}`);
    }
  }
  return `[${negate ? "^" : ""}${items.join("")}]`;
}

/** fnmatch._translate。返すのは STAR と、JS の正規表現の断片の並び */
function translateParts(pat: string): Part[] {
  const p = Array.from(pat);
  const n = p.length;
  const slice = (a: number, b: number) => p.slice(a, b).join("");
  const res: Part[] = [];
  let i = 0;
  while (i < n) {
    const c = p[i] ?? "";
    i++;
    if (c === "*") {
      if (res.length === 0 || res.at(-1) !== STAR) res.push(STAR);
    } else if (c === "?") {
      res.push(".");
    } else if (c === "[") {
      let j = i;
      if (j < n && p[j] === "!") j++;
      if (j < n && p[j] === "]") j++;
      while (j < n && p[j] !== "]") j++;
      if (j >= n) {
        res.push(lit("["));
        continue;
      }
      let stuff = slice(i, j);
      if (!stuff.includes("-")) {
        stuff = stuff.replaceAll("\\", "\\\\");
      } else {
        const chunks: string[] = [];
        let k = p[i] === "!" ? i + 2 : i + 1;
        for (;;) {
          // pat.find('-', k, j)
          let f = -1;
          for (let x = k; x < j; x++) {
            if (p[x] === "-") {
              f = x;
              break;
            }
          }
          k = f;
          if (k < 0) break;
          chunks.push(slice(i, k));
          i = k + 1;
          k = k + 3;
        }
        const chunk = slice(i, j);
        if (chunk !== "") chunks.push(chunk);
        else {
          if (chunks.length === 0) throw new PyError("IndexError", "list index out of range");
          chunks[chunks.length - 1] += "-";
        }
        // 空の範囲 (z-a) を落とす
        for (let m = chunks.length - 1; m > 0; m--) {
          const prev = Array.from(chunks[m - 1] ?? "");
          const cur = Array.from(chunks[m] ?? "");
          if (cp(prev.at(-1)) > cp(cur[0])) {
            chunks[m - 1] = prev.slice(0, -1).join("") + cur.slice(1).join("");
            chunks.splice(m, 1);
          }
        }
        stuff = chunks.map((s) => s.replaceAll("\\", "\\\\").replaceAll("-", "\\-")).join("-");
      }
      stuff = stuff.replace(/([&~|])/g, "\\$1");
      i = j + 1;
      if (stuff === "") res.push("(?!)");
      else if (stuff === "!") res.push(".");
      else {
        if (stuff[0] === "!") stuff = `^${stuff.slice(1)}`;
        else if (stuff[0] === "^" || stuff[0] === "[") stuff = `\\${stuff}`;
        res.push(classToJs(stuff));
      }
    } else {
      res.push(lit(c));
    }
  }
  return res;
}

/** fnmatch._join_translated_parts と同じ組み立て (間の `*X` は原子的に一番短く取る) */
function joinParts(parts: Part[]): string {
  let out = "";
  let i = 0;
  const n = parts.length;
  let group = 0;
  while (i < n && parts[i] !== STAR) out += parts[i++] as string;
  while (i < n) {
    i++; // STAR
    if (i === n) {
      out += ".*";
      break;
    }
    let fixed = "";
    while (i < n && parts[i] !== STAR) fixed += parts[i++] as string;
    if (i === n) out += `.*${fixed}`;
    else {
      group++;
      out += `(?=(.*?${fixed}))\\${group}`;
    }
  }
  return `^(?:${out})$`;
}

const cache = new Map<string, RegExp>();

/** fnmatch.translate 相当の JS の正規表現 (flags: s u) */
export function fnmatchRegExp(pat: string): RegExp {
  let re = cache.get(pat);
  if (re === undefined) {
    re = new RegExp(joinParts(translateParts(pat)), "su");
    cache.set(pat, re);
  }
  return re;
}

/** fnmatch.fnmatchcase(name, pat) (posix では fnmatch.fnmatch も同じ)。pat が文字列でなければ TypeError */
export function fnmatchcase(name: string, pat: unknown): boolean {
  if (typeof pat !== "string") throw new PyError("TypeError", "expected str pattern");
  return fnmatchRegExp(pat).test(name);
}

/** glob.has_magic */
export function hasMagic(s: string): boolean {
  return /[*?[]/.test(s);
}

/** glob.escape (posix): `*` `?` `[` を `[*]` のように囲む */
export function globEscape(s: string): string {
  return s.replace(/([*?[])/g, "[$1]");
}

function glob1(dir: string, pattern: string, dironly: boolean, budget?: GlobBudget): string[] {
  let names = listdir(dir, dironly, budget);
  if (!pattern.startsWith(".")) names = names.filter((x) => !x.startsWith("."));
  const re = fnmatchRegExp(pattern);
  return names.filter((x) => re.test(x));
}

function glob0(dir: string, base: string, budget?: GlobBudget): string[] {
  charge(budget, 1);
  if (base !== "") return lexists(pathJoin(dir, base)) ? [base] : [];
  return isdir(dir) ? [base] : [];
}

function iglob(pathname: string, dironly: boolean, budget?: GlobBudget): string[] {
  const [dir, base] = pathSplit(pathname);
  if (!hasMagic(pathname)) {
    if (base !== "") return lexists(pathname) ? [pathname] : [];
    return isdir(dir) ? [pathname] : [];
  }
  if (dir === "") return glob1("", base, dironly, budget);
  const dirs = dir !== pathname && hasMagic(dir) ? iglob(dir, true, budget) : [dir];
  const out: string[] = [];
  for (const d of dirs) {
    const names = hasMagic(base) ? glob1(d, base, dironly, budget) : glob0(d, base, budget);
    for (const name of names) out.push(pathJoin(d, name));
  }
  return out;
}

/** glob.glob(pathname) (recursive=False・include_hidden=False)。budget を渡すと、越えたところで GlobBudgetExceeded を投げる */
export function pyGlob(pathname: string, budget?: GlobBudget): string[] {
  return iglob(pathname, false, budget);
}
