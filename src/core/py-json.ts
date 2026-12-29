// Python の json.dumps (既定の設定) と同じ文字列を書く。Python で書かれていた hook の出力を、読む側 (Claude Code / Devin) が
// 見ても同じバイト列になるようにする。既定の json.dumps は ensure_ascii=True (ASCII 以外を \uXXXX にする) で、
// 区切りは ", " と ": "。key の順は書いた順 (JS の object は整数に見える key を先に並べるので、そういう key は渡さない)。
import type { Json } from "./payload.ts";
import { PyNum, type PyVal } from "./py-value.ts";

/** JSON の文字列 literal。ASCII 以外と制御文字を \uXXXX にする (Python の ensure_ascii=True) */
function asciiString(s: string): string {
  return pyString(s, true);
}

/** JSON の文字列 literal。ensureAscii が false なら ASCII 以外はそのまま書く (\uXXXX にするのは U+0020 未満の制御文字だけで、U+007F はそのまま。Python の ensure_ascii=False と同じ) */
export function pyJsonString(s: string, ensureAscii: boolean): string {
  return pyString(s, ensureAscii);
}

function pyString(s: string, ensureAscii: boolean): string {
  // 片割れの surrogate が無ければ JSON.stringify と同じバイト列。1 文字ずつ書くより 1 桁速い (transcript の写しが通る)
  if (!ensureAscii && s.isWellFormed()) return JSON.stringify(s);
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const ch = s[i] ?? "";
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\b") out += "\\b";
    else if (ch === "\f") out += "\\f";
    else if (c < 0x20 || (ensureAscii && c > 0x7e)) out += `\\u${c.toString(16).padStart(4, "0")}`;
    else out += ch;
  }
  return `${out}"`;
}

/** json.dumps(v)。数は整数か、JS と Python で同じ字面になる値だけを渡す */
export function pyDumpsAscii(v: Json): string {
  if (v === null) return "null";
  if (v === true) return "true";
  if (v === false) return "false";
  if (typeof v === "string") return asciiString(v);
  if (typeof v === "number") return String(v);
  if (Array.isArray(v)) return `[${v.map(pyDumpsAscii).join(", ")}]`;
  return `{${Object.entries(v)
    .map(([k, x]) => `${asciiString(k)}: ${pyDumpsAscii(x)}`)
    .join(", ")}}`;
}

/** json.dumps(v, ensure_ascii=False)。ASCII 以外の文字はそのまま書く */
export function pyDumps(v: Json): string {
  if (v === null) return "null";
  if (v === true) return "true";
  if (v === false) return "false";
  if (typeof v === "string") return pyString(v, false);
  if (typeof v === "number") return String(v);
  if (Array.isArray(v)) return `[${v.map(pyDumps).join(", ")}]`;
  return `{${Object.entries(v)
    .map(([k, x]) => `${pyString(k, false)}: ${pyDumps(x)}`)
    .join(", ")}}`;
}

/** json.dumps(v) (json.loads の写しで読んだ値を書く。ensureAscii が既定の True なら ASCII 以外を \\uXXXX)。key の順は読んだ順 */
export function pyDumpsVal(v: PyVal, ensureAscii = true): string {
  if (v === null) return "null";
  if (v === true) return "true";
  if (v === false) return "false";
  if (typeof v === "string") return pyString(v, ensureAscii);
  if (v instanceof PyNum) return v.text;
  if (Array.isArray(v)) return `[${v.map((x) => pyDumpsVal(x, ensureAscii)).join(", ")}]`;
  const parts: string[] = [];
  for (const [k, x] of v) parts.push(`${pyString(k, ensureAscii)}: ${pyDumpsVal(x, ensureAscii)}`);
  return `{${parts.join(", ")}}`;
}
