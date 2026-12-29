// Python の json.loads が返す値の形と、その値に Python で書かれていた hook が当てる操作 (type / str / repr / dict.get) の写し。
// 読み手は py-json-loads.ts、真偽 (bool) は text.ts の pyTruthy
import { PyError } from "./py-error.ts";

/** Python の int / float */
export class PyNum {
  constructor(
    /** Python が書く形: 整数は全桁、小数は repr、NaN / Infinity / -Infinity */
    readonly text: string,
    readonly value: number,
    readonly isFloat: boolean,
  ) {}
}
/** Python の dict。JS の object は整数に見える key を先に並べるので、書かれた順を保つ Map にする */
export type PyDict = Map<string, PyVal>;
export type PyVal = null | boolean | string | PyNum | PyVal[] | PyDict;

/** json.loads の写しの値が dict か (JSON.parse の値は py-error.ts の版) */
export const isDict = (v: PyVal | undefined): v is PyDict => v instanceof Map;

/** 対になっていない surrogate を含むか (Python は UTF-8 に書き出せず落ちる) */
export function hasLoneSurrogate(v: PyVal): boolean {
  // 再帰にしない: 読み手は 9998 段まで読むので、辿れる深さを JS の stack に依らせない
  const todo: PyVal[] = [v];
  while (todo.length > 0) {
    const x = todo.pop()!;
    if (typeof x === "string") {
      if (!x.isWellFormed()) return true;
    } else if (Array.isArray(x)) {
      for (const y of x) todo.push(y);
    } else if (isDict(x)) {
      for (const [k, y] of x) todo.push(k, y);
    }
  }
  return false;
}

/** repr(float) と同じ桁 (最短で戻る桁。指数が -4 未満か 16 以上なら 1e-05 / 1e+16 の形)。NaN / inf は json.dumps の綴り */
export function pyFloatRepr(x: number): string {
  if (Number.isNaN(x)) return "NaN";
  if (x === Number.POSITIVE_INFINITY) return "Infinity";
  if (x === Number.NEGATIVE_INFINITY) return "-Infinity";
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
  const abs = Math.abs(x);
  // JS の String も最短で戻る桁で、この範囲では指数表記にならない
  if (abs >= 1e-4 && abs < 1e16) return Number.isInteger(x) ? `${x}.0` : String(x);
  const [mant = "0", exp = "0"] = x.toExponential().split("e");
  return `${mant}e${exp[0]}${exp.slice(1).padStart(2, "0")}`;
}

/** type(v).__name__。undefined は None。json.loads の写しの値用 (JSON.parse の値は py-error.ts の版) */
export function pyTypeName(v: PyVal | undefined): string {
  if (v === undefined || v === null) return "NoneType";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "string") return "str";
  if (v instanceof PyNum) return v.isFloat ? "float" : "int";
  if (Array.isArray(v)) return "list";
  return "dict";
}

/** str.isprintable() で外れる文字 (制御・書式・surrogate・私用・未割り当て・空白以外の区切り) */
const NON_PRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}]|(?! )\p{Zs}/u;

/** repr(str) */
export function pyReprStr(s: string): string {
  // Python は ' を含み " を含まない文字列を "..." で書く
  const q = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = q;
  // 対になっていない surrogate も 1 文字ずつ (Python の str は code point の並び)
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    if (ch === q || ch === "\\") out += `\\${ch}`;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (!NON_PRINTABLE.test(ch)) out += ch;
    else if (c < 0x100) out += `\\x${c.toString(16).padStart(2, "0")}`;
    else if (c < 0x10000) out += `\\u${c.toString(16).padStart(4, "0")}`;
    else out += `\\U${c.toString(16).padStart(8, "0")}`;
  }
  return out + q;
}

/** repr(v) (str() が list / dict の中の値に使う形) */
export function pyRepr(v: PyVal): string {
  if (typeof v === "string") return pyReprStr(v);
  if (Array.isArray(v)) return `[${v.map(pyRepr).join(", ")}]`;
  if (isDict(v)) return `{${[...v].map(([k, x]) => `${pyReprStr(k)}: ${pyRepr(x)}`).join(", ")}}`;
  return pyStr(v);
}

/** str(v)。undefined は None */
export function pyStr(v: PyVal | undefined): string {
  if (v === undefined || v === null) return "None";
  if (v === true) return "True";
  if (v === false) return "False";
  if (typeof v === "string") return v;
  if (v instanceof PyNum) {
    if (!v.isFloat) return v.text;
    if (Number.isNaN(v.value)) return "nan";
    if (v.value === Number.POSITIVE_INFINITY) return "inf";
    if (v.value === Number.NEGATIVE_INFINITY) return "-inf";
    return v.text;
  }
  return pyRepr(v);
}

/** d.get(key, dflt)。d が dict でなければ AttributeError */
export function pyGet(d: PyVal | undefined, key: string, dflt: PyVal = null): PyVal {
  if (!isDict(d)) throw new PyError("AttributeError", `'${pyTypeName(d)}' object has no attribute 'get'`);
  return d.has(key) ? (d.get(key) as PyVal) : dflt;
}

/**
 * dict を素の object にした値 (JSON.parse の形)。数は既定で number にする。
 * object は Object.fromEntries で作るので、"__proto__" という key も自分の property になる
 */
export function pyPlain(v: PyVal, num: (n: PyNum) => unknown = (n) => n.value): unknown {
  // 再帰にしない: object が 9998 段の payload で JS の stack が溢れ、guard が読める入力を止める (Bun 1.5.0 で実測)
  const open: Array<unknown[] | Record<string, unknown>> = [];
  // 中身が PyVal のままの浅い写しを返し、open に積んで後で中身を差し替える
  const shallow = (x: unknown): unknown => {
    if (x instanceof PyNum) return num(x);
    if (!Array.isArray(x) && !(x instanceof Map)) return x;
    const out: unknown[] | Record<string, unknown> = Array.isArray(x) ? x.slice() : Object.fromEntries(x);
    open.push(out);
    return out;
  };
  const root = shallow(v);
  for (let o = open.pop(); o !== undefined; o = open.pop()) {
    if (Array.isArray(o)) {
      for (let i = 0; i < o.length; i++) {
        const x = o[i];
        if (typeof x === "object" && x !== null) o[i] = shallow(x);
      }
    } else {
      for (const k in o) {
        const x = o[k];
        if (typeof x === "object" && x !== null) o[k] = shallow(x);
      }
    }
  }
  return root;
}
