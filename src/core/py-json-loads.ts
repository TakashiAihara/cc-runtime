// Python の json.loads の写し。JSON.parse では次の点で Python と食い違うので、読み手を持つ:
//   - object の key の順を保つ (重複した key は最初の位置に最後の値)
//   - 数を落とさない (整数は全桁、小数は Python の float の repr。1.0 は 1.0 のまま)
//   - NaN / Infinity を受ける
//   - 桁の多すぎる整数と深すぎる入れ子は読めないとする
import { PyNum, type PyDict, type PyVal, pyFloatRepr } from "./py-value.ts";

/** 読めなかった (Python の ValueError / RecursionError に当たる) */
export class PyJsonError extends Error {
  constructor(
    message: string,
    /** 構文の誤りではなく、上限 (桁・深さ・JS の stack) に当たった */
    readonly limit = false,
  ) {
    super(message);
  }
}

/** 読み手の上限。省いた項目は json.loads に合わせた既定 */
export type PyLimits = { depth?: number; digits?: number };

/** int(str) が受ける桁の上限 (sys.get_int_max_str_digits() の既定)。超えると json.loads は ValueError */
const INT_MAX_STR_DIGITS = 4300;

/**
 * 読む入れ子の段数の上限 (payload 全体で数える)。3.12.13 は 9997 段を読み、9998 段から RecursionError、3.14 は 5 万段も読むので、
 * どれかの版に合わせた値ではなく、深い入力を読めないものとして扱う境目
 */
const MAX_DEPTH = 9998;

/**
 * 読んだ値を再帰で辿る呼び手が depth に渡す段数。渡しているのは collect-send・hook-run・redact-post-tool-use と
 * 対応表の読み込み (collect-redact)。2000 は読み手を 1 つにする前からの値を引き継いだもの。MAX_DEPTH まで読むと
 * 辿る側で JS の stack が溢れる (Bun 1.5.0 の bun build のバイナリで object を重ねた実測: collect-send は 9000 段で
 * 10 回中 7 回送れなかった)。
 * 渡さずに再帰で辿る呼び手は残っていて、深い入力で溢れうる: stop-continuation-guard・stop-guard-transcript・
 * dangerous-command-guard・precompact-retro-fork・warn-repo-outside-attached-task と、redact-pre-tool-use の session_id
 */
export const WALKED_MAX_DEPTH = 2000;

// 先頭の BOM を 1 つだけ外す (json.loads(bytes) と同じ)
const UTF8 = new TextDecoder("utf-8", { fatal: true });

const NUMBER = /-?(?:0|[1-9][0-9]*)(\.[0-9]+)?([eE][-+]?[0-9]+)?/y;
/** 文字列の中で、そのまま切り出せる文字の並び */
const PLAIN = /[^"\\\u0000-\u001f]*/y;
const WORDS: ReadonlyArray<readonly [string, PyVal]> = [
  ["null", null],
  ["true", true],
  ["false", false],
  ["NaN", new PyNum("NaN", Number.NaN, true)],
  ["Infinity", new PyNum("Infinity", Number.POSITIVE_INFINITY, true)],
  ["-Infinity", new PyNum("-Infinity", Number.NEGATIVE_INFINITY, true)],
];

function parse(s: string, maxDepth: number, maxDigits: number): PyVal {
  let i = 0;
  const fail = (why: string, limit = false): never => {
    throw new PyJsonError(`${why} at ${i}`, limit);
  };
  const ws = () => {
    for (;;) {
      const c = s.charCodeAt(i);
      if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) return;
      i++;
    }
  };

  const str = (): string => {
    const start = i;
    let j = i + 1;
    let escaped = false;
    for (;;) {
      PLAIN.lastIndex = j;
      PLAIN.test(s);
      j = PLAIN.lastIndex;
      if (s[j] === '"') break;
      // ここに残るのは生の制御文字か終端
      if (s[j] !== "\\") fail("invalid string");
      escaped = true;
      j += 2;
      if (j > s.length) fail("unterminated string");
    }
    i = j + 1;
    // escape の解き方 (不正な escape を拒み、片割れの surrogate は残す) は JSON.parse と json.loads で同じ
    return escaped ? (JSON.parse(s.slice(start, i)) as string) : s.slice(start + 1, j);
  };

  const value = (depth: number): PyVal => {
    const c = s[i];
    if (c === '"') return str();
    if (c === "{" || c === "[") {
      if (depth >= maxDepth) fail("too deep", true);
      i++;
      ws();
      if (c === "{") {
        const obj: PyDict = new Map();
        if (s[i] === "}") {
          i++;
          return obj;
        }
        for (;;) {
          if (s[i] !== '"') fail("expecting property name");
          const k = str();
          ws();
          if (s[i++] !== ":") fail("expecting ':'");
          ws();
          obj.set(k, value(depth + 1));
          ws();
          const d = s[i++];
          if (d === "}") return obj;
          if (d !== ",") fail("expecting ',' or '}'");
          ws();
        }
      }
      const arr: PyVal[] = [];
      if (s[i] === "]") {
        i++;
        return arr;
      }
      for (;;) {
        arr.push(value(depth + 1));
        ws();
        const d = s[i++];
        if (d === "]") return arr;
        if (d !== ",") fail("expecting ',' or ']'");
        ws();
      }
    }
    // 数字で始まるなら語ではない。数の多い入力で startsWith を語の数だけ試さない
    if (c === undefined || c < "0" || c > "9") {
      for (const [word, v] of WORDS) {
        if (s.startsWith(word, i)) {
          i += word.length;
          return v;
        }
      }
    }
    NUMBER.lastIndex = i;
    const m = NUMBER.exec(s);
    if (m === null) return fail("expecting value");
    i = NUMBER.lastIndex;
    if (m[1] === undefined && m[2] === undefined) {
      // 符号は桁に数えない。-0 は 0
      if (m[0].length - (m[0].startsWith("-") ? 1 : 0) > maxDigits) fail("int too long", true);
      const int = m[0] === "-0" ? "0" : m[0];
      return new PyNum(int, Number(int), false);
    }
    const v = Number(m[0]);
    return new PyNum(pyFloatRepr(v), v, true);
  };

  ws();
  const v = value(0);
  ws();
  if (i !== s.length) fail("extra data");
  return v;
}

/**
 * json.loads(input)。読めなければ PyJsonError。
 * bytes は UTF-8 (壊れていれば読めない) として読み、先頭の BOM を外す。str の先頭の BOM は受けない (json.loads と同じ)。
 * 対になっていない surrogate はそのまま持つ
 */
export function pyLoads(input: string | Uint8Array, limits: PyLimits = {}): PyVal {
  const { depth = MAX_DEPTH, digits = INT_MAX_STR_DIGITS } = limits;
  let text: string;
  if (typeof input === "string") text = input;
  else {
    try {
      text = UTF8.decode(input);
    } catch {
      throw new PyJsonError("invalid utf-8");
    }
  }
  try {
    return parse(text, depth, digits);
  } catch (e) {
    // SyntaxError は str の JSON.parse、RangeError は depth の手前で JS の stack が溢れたとき
    if (e instanceof SyntaxError || e instanceof RangeError) throw new PyJsonError(e.message, e instanceof RangeError);
    throw e;
  }
}

/** pyLoads の、読めなければ undefined を返す形 */
export function pyTryLoads(input: string | Uint8Array, limits?: PyLimits): PyVal | undefined {
  try {
    return pyLoads(input, limits);
  } catch (e) {
    if (e instanceof PyJsonError) return undefined;
    throw e;
  }
}
