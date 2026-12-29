// テキストの扱いで、Python で書かれていた hook と同じ結果にするための小道具。
import { PyNum } from "./py-value.ts";

/** UTF-8 として読む。壊れたバイト列は U+FFFD にする (Python の errors="replace") */
export function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

/** Python の str.splitlines() と同じ区切りで行に分ける (末尾の区切りの後に空の行を作らない) */
export function splitLines(text: string): string[] {
  if (text === "") return [];
  const parts = text.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/);
  if (parts.at(-1) === "") parts.pop();
  return parts;
}

/** UTF-8 のバイト数 */
export function utf8Length(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

// ── Python の str の操作に揃える小道具 (Python で書かれていた hook を移すときに使う) ──────────────

/**
 * Python の str.isspace() が真になる文字 (str.split() / strip() が区切る文字)。JS の \s とは
 * \x1c-\x1f と \x85 を含み、\ufeff を含まない点が違う
 */
export const PY_WS = "\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";

const WS_RUN = new RegExp(`[${PY_WS}]+`, "u");
// 末尾の空白を `[ws]+$` で探すと、空白が長く続く入力で 1 文字ずつ試すので 2 乗の時間になる (4 万個の空白で約 1 秒。Bun 1.5.0 で実測)。strip は添字で数える
const WS_CHAR = new RegExp(`^[${PY_WS}]$`, "u");

/** Python の s.split() (引数なし): 空白の並びで区切り、空の要素を作らない */
export function pySplit(s: string): string[] {
  return s.split(WS_RUN).filter((p) => p !== "");
}

/** Python の " ".join(s.split()): 空白の並びを半角空白 1 つに畳み、前後を落とす */
export function collapseWs(s: string): string {
  return pySplit(s).join(" ");
}

const drops = (c: string, chars: string | undefined): boolean => (chars === undefined ? WS_CHAR.test(c) : chars.includes(c));

/** Python の s.strip() / s.strip(chars)。chars を省くと空白 */
export function pyStrip(s: string, chars?: string): string {
  let start = 0;
  while (start < s.length && drops(s.charAt(start), chars)) start++;
  return pyRstrip(s.slice(start), chars);
}

/** Python の s.rstrip() / s.rstrip(chars) */
export function pyRstrip(s: string, chars?: string): string {
  let end = s.length;
  while (end > 0 && drops(s.charAt(end - 1), chars)) end--;
  return s.slice(0, end);
}

/** 文字 (code point) の数。Python の len(str) */
export function cpLen(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

/** Python の s[:n] (code point で数える。JS の slice は UTF-16 の単位で数えるので surrogate pair を割りうる) */
export function pyHead(s: string, n: number): string {
  const cps = Array.from(s);
  return cps.length <= n ? s : cps.slice(0, n).join("");
}

/** Python の s[-n:] (code point で数える) */
export function pyTail(s: string, n: number): string {
  const cps = Array.from(s);
  return cps.length <= n ? s : cps.slice(cps.length - n).join("");
}

/** Python の float(s) が受ける形 (前後の空白・inf / nan・_ の区切りも)。受けない形は undefined */
export function pyFloat(s: string): number | undefined {
  const t = pyStrip(s);
  if (/^[+-]?(inf|infinity)$/i.test(t)) return t.startsWith("-") ? -Infinity : Infinity;
  if (/^[+-]?nan$/i.test(t)) return NaN;
  const digits = "\\d(?:_?\\d)*";
  const re = new RegExp(`^[+-]?(?:${digits}(?:\\.(?:${digits})?)?|\\.${digits})(?:[eE][+-]?${digits})?$`);
  if (!re.test(t)) return undefined;
  return Number(t.replaceAll("_", ""));
}

// 表示値・token 値に残す Cf: ZWJ / ZWNJ (結合文字・emoji) と LRM / RLM / ALM (bidi mark。アラビア語・ヘブライ語などの
// 正当な混在方向のテキスト用)。これ以外の Cf (bidi embedding / override / isolate) は表示の偽装に使えるので落とす
const KEEP_CF = new Set(["\u200c", "\u200d", "\u200e", "\u200f", "\u061c"]);
const CONTROL = /[\p{Cc}\p{Cs}\p{Cf}]/gu;

/**
 * 表示値・token 値から制御文字 (Cc / Cs) と双方向制御 (Cf、KEEP_CF を除く) を落とす。
 * \x1b が残ると herdr の TUI に escape 列を注入できる。Cs (片割れの surrogate) は JSON の "\ud800" などから作りうる
 */
export function cleanText(v: string): string {
  return v.replace(CONTROL, (c) => (KEEP_CF.has(c) ? c : ""));
}

/** Python の真偽 (bool(v)): null / false / 0 / "" / [] / {} は偽。JSON.parse の値と json.loads の写し (PyVal) の両方を受ける */
export function pyTruthy(v: unknown): boolean {
  if (v === null || v === undefined || v === false || v === 0 || v === "") return false;
  if (Array.isArray(v)) return v.length > 0;
  if (v instanceof PyNum) return v.value !== 0;
  if (v instanceof Map) return v.size > 0;
  if (typeof v === "object") return Object.keys(v).length > 0;
  return true;
}
