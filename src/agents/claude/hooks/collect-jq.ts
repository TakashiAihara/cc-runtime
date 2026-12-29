// 収集の送信路 (collect-send・hook-run) が payload を書き戻すときの jq の書き方。
// shell 版は python3 (json.loads / json.dump) で読み、jq -c で書いていた。読む側は core/py-json-loads.ts。
// 数の書き方は shell 版の 2 段 (Python の repr → jq 1.7 が読み直して書く) に合わせる: 1.0 は 1.0、1e-05 は 0.00001、
// 1e+16 は 1E+16、NaN は null、inf は最大の double。jq 1.7 は数の字面を decNumber で持ち、to-scientific-string の形で書く。
// jq 1.6 は書き方が違う (1e-05 のまま)。
import { PyNum, type PyVal } from "../../../core/py-value.ts";

/** jq 1.7 が数の字面を書き直す形 (decNumber の to-scientific-string) */
function jqLiteral(text: string): string {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([-+]?\d+))?$/.exec(text);
  if (!m) return text;
  const sign = m[1]!;
  const frac = m[3] ?? "";
  const c = `${m[2]}${frac}`.replace(/^0+(?=\d)/, "");
  const e = Number(m[4] ?? "0") - frac.length;
  const adjusted = e + (c.length - 1);
  if (e <= 0 && adjusted >= -6) {
    if (e === 0) return sign + c;
    const point = c.length + e;
    return point > 0 ? `${sign}${c.slice(0, point)}.${c.slice(point)}` : `${sign}0.${"0".repeat(-point)}${c}`;
  }
  return `${sign}${c[0]}${c.length > 1 ? `.${c.slice(1)}` : ""}E${adjusted >= 0 ? "+" : "-"}${Math.abs(adjusted)}`;
}

/** 整数は読んだ桁のまま。小数は jq が読むと nan が null、inf が最大の double になる */
function jqNumber(n: PyNum): string {
  if (!n.isFloat) return n.text;
  if (Number.isNaN(n.value)) return "null";
  if (n.value === Number.POSITIVE_INFINITY) return "1.7976931348623157e+308";
  if (n.value === Number.NEGATIVE_INFINITY) return "-1.7976931348623157e+308";
  return jqLiteral(n.text);
}

/** jq -c と同じ形の 1 行 (制御文字と DEL は \u00XX、非 ASCII はそのまま) */
export function jqCompact(v: PyVal): string {
  if (v === null) return "null";
  if (v === true) return "true";
  if (v === false) return "false";
  if (typeof v === "string") return jqString(v);
  if (v instanceof PyNum) return jqNumber(v);
  if (Array.isArray(v)) return `[${v.map(jqCompact).join(",")}]`;
  const parts: string[] = [];
  for (const [k, x] of v) parts.push(`${jqString(k)}:${jqCompact(x)}`);
  return `{${parts.join(",")}}`;
}

function jqString(s: string): string {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\b") out += "\\b";
    else if (ch === "\f") out += "\\f";
    else if (c < 0x20 || c === 0x7f) out += `\\u${c.toString(16).padStart(4, "0")}`;
    else out += ch;
  }
  return `${out}"`;
}
