// Python で書かれていた hook を移すときに、Python が投げる例外の名前と中身をそのまま持ち回るための型。
// Python 版が `except Exception as e: ... f"{type(e).__name__}: {e}"` で例外を文字にしていたところを、
// 同じ形 (`ValueError: ...`・`KeyError: 'guard'` など) で書けるようにする。
import type { Json } from "./payload.ts";
import { pyReprStr } from "./py-value.ts";

/** Python の例外 1 つ。name は Python の型名 (ValueError・KeyError・TypeError など)、message は str(e) */
export class PyError extends Error {
  constructor(pyName: string, message: string) {
    super(message);
    this.name = pyName;
  }
}

/** Python の型名 (type(v).__name__)。JSON.parse の値用 (json.loads の写しの値は py-value.ts の版)。1.0 のような小数も JS では整数なので int と書く */
export function pyTypeName(v: Json | undefined): string {
  if (v === null || v === undefined) return "NoneType";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "number") return Number.isInteger(v) ? "int" : "float";
  if (typeof v === "string") return "str";
  if (Array.isArray(v)) return "list";
  return "dict";
}

/** JSON.parse の値が object (Python の dict) か (json.loads の写しの値は py-value.ts の版) */
export function isDict(v: Json | undefined): v is { [k: string]: Json } {
  return v !== null && v !== undefined && typeof v === "object" && !Array.isArray(v);
}

/** Python の obj[key] (key は str)。dict でなければ TypeError、key が無ければ KeyError */
export function pyGetItem(obj: Json | undefined, key: string): Json {
  if (isDict(obj)) {
    if (!Object.hasOwn(obj, key)) throw new PyError("KeyError", pyReprStr(key));
    return obj[key] as Json;
  }
  if (Array.isArray(obj)) throw new PyError("TypeError", "list indices must be integers or slices, not str");
  if (typeof obj === "string") throw new PyError("TypeError", "string indices must be integers, not 'str'");
  throw new PyError("TypeError", `'${pyTypeName(obj)}' object is not subscriptable`);
}

/** Python の dict.get(key) (無ければ undefined)。dict でなければ AttributeError */
export function pyDictGet(obj: Json | undefined, key: string): Json | undefined {
  if (!isDict(obj)) throw new PyError("AttributeError", `'${pyTypeName(obj)}' object has no attribute 'get'`);
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

/**
 * Python の `for x in v` が辿るもの。list は要素、str は 1 文字ずつ (code point)、dict は key。
 * それ以外 (数・真偽・None) は TypeError。dict の key の順は JS の object の順 (整数に見える key が先に来る)
 */
export function pyIter(v: Json | undefined): Json[] {
  if (Array.isArray(v)) return v;
  if (typeof v === "string") return Array.from(v);
  if (isDict(v)) return Object.keys(v);
  throw new PyError("TypeError", `'${pyTypeName(v)}' object is not iterable`);
}

/** 例外を Python の `f"{type(e).__name__}: {e}"` の形にする */
export function pyExcText(e: unknown): string {
  if (e instanceof Error) return `${e.name}: ${e.message}`;
  return `Exception: ${String(e)}`;
}
