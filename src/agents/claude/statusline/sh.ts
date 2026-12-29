// shell 版 (statusline-command.sh) が bash の組込みと printf に頼っていた振る舞いを、TS で同じ結果になるよう写したもの。
// 出力はバイト単位で shell 版と揃えるのが合格条件なので、bash の癖 (printf %b の解釈、read の区切り、%.0f の丸め) もそのまま持つ。
import { pyStrip } from "../../../core/text.ts";

/** $(...) と同じく末尾の改行をすべて落とす */
export function stripNl(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 10) end--;
  return s.slice(0, end);
}

/** here-string で read に渡したときに読まれるのは 1 行目だけ */
const firstLine = (s: string): string => {
  const i = s.indexOf("\n");
  return i < 0 ? s : s.slice(0, i);
};

/**
 * `IFS=<sep> read -r v1 .. vn <<< "$s"` (sep は空白でない 1 文字)。
 * 最後の変数は残り全部を受けるが、残りが「1 つの値 + 末尾の区切り 1 つ」だけなら区切りを落とす (bash の挙動)
 */
export function readFields(s: string, sep: string, n: number): string[] {
  let rest = firstLine(s);
  const out: string[] = [];
  for (let k = 0; k < n - 1; k++) {
    const i = rest.indexOf(sep);
    if (i < 0) {
      out.push(rest);
      rest = "";
      // 残りの変数は空
      for (k++; k < n - 1; k++) out.push("");
      out.push("");
      return out;
    }
    out.push(rest.slice(0, i));
    rest = rest.slice(i + 1);
  }
  if (rest.endsWith(sep) && !rest.slice(0, -1).includes(sep)) rest = rest.slice(0, -1);
  out.push(rest);
  return out;
}

/** `IFS=<sep> read -r -a arr <<< "$s"`。末尾の空の値は 1 つだけ落ちる */
export function readArray(s: string, sep: string): string[] {
  const line = firstLine(s);
  if (line === "") return [];
  const parts = line.split(sep);
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

/** `[ "$x" -gt .. ]` が整数として読む形。読めなければ undefined (test はエラーで偽になる) */
export function testInt(s: string): number | undefined {
  return /^\s*[+-]?\d+\s*$/.test(s) ? Number(s) : undefined;
}

/**
 * $(( x )) に 1 つの値を入れたときの値。空と変数名は 0 (未定義の変数)、整数はその値、
 * それ以外 (小数・記号) は bash では算術エラーでその場の命令ごと打ち切られるので undefined を返し、呼ぶ側が打ち切る
 */
export function arith(s: string): number | undefined {
  const t = s.trim();
  if (t === "" || /^[A-Za-z_][A-Za-z0-9_]*$/.test(t)) return 0;
  if (/^[+-]?\d+$/.test(t)) return Number(t);
  return undefined;
}

/** bash の整数除算 (0 へ切り捨て) */
export const idiv = (a: number, b: number): number => Math.trunc(a / b);

/** strtold が先頭から読める数 (bash の printf %f の引数の読み方)。読めなければ 0 */
function parseCNumber(s: string): number {
  const m = /^\s*([+-]?)(inf(?:inity)?|nan|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/i.exec(s);
  if (!m) return 0;
  const sign = m[1] === "-" ? -1 : 1;
  const body = (m[2] ?? "").toLowerCase();
  if (body.startsWith("inf")) return sign * Infinity;
  if (body === "nan") return Number.NaN;
  return sign * Number(body);
}

/** 偶数への丸め (printf の %.0f と awk の %.0f は IEEE の既定の丸めで、ちょうど .5 は偶数に寄る) */
export function roundHalfEven(x: number): number {
  const f = Math.floor(x);
  const d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

/** `printf "%.0f" "$s"` */
export function fmtRound0(s: string): string {
  const x = parseCNumber(s);
  if (Number.isNaN(x)) return "nan";
  if (!Number.isFinite(x)) return x < 0 ? "-inf" : "inf";
  const r = roundHalfEven(x);
  // -0.4 は -0 になる (C の printf と同じ)
  if (r === 0 && (x < 0 || Object.is(x, -0))) return "-0";
  return String(r);
}

/** `printf "%Ns"` の右寄せ (bash の printf は幅をバイトで数える) */
export function padStartBytes(s: string, width: number): string {
  const n = Buffer.byteLength(s);
  return n >= width ? s : " ".repeat(width - n) + s;
}

/** `printf "%-Ns"` の左寄せ (幅はバイト) */
export function padEndBytes(s: string, width: number): string {
  const n = Buffer.byteLength(s);
  return n >= width ? s : s + " ".repeat(width - n);
}

/**
 * `printf "%b" "$s"`。\c 以降は捨てる (出力そのものが打ち切られる)。
 * 知らない \x は \ ごと残す。\0nnn と \nnn は 8 進、\xHH は 16 進、\u / \U は Unicode
 */
export function printfB(s: string): string {
  let out = "";
  let i = 0;
  const isOct = (c: string | undefined) => c !== undefined && c >= "0" && c <= "7";
  const isHex = (c: string | undefined) => c !== undefined && /^[0-9a-fA-F]$/.test(c);
  // 8 進と 16 進はバイトを作るので、連続したバイトはまとめて UTF-8 として読む
  let bytes: number[] = [];
  const flush = () => {
    if (bytes.length > 0) {
      out += Buffer.from(bytes).toString("utf8");
      bytes = [];
    }
  };
  while (i < s.length) {
    const c = s[i];
    if (c !== "\\" || i + 1 >= s.length) {
      flush();
      out += c;
      i++;
      continue;
    }
    const n = s[i + 1];
    const simple: Record<string, string> = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\" };
    if (n === "c") {
      flush();
      return out;
    }
    if (n !== undefined && n in simple) {
      flush();
      out += simple[n];
      i += 2;
      continue;
    }
    if (n === "0") {
      let j = i + 2;
      let v = 0;
      let k = 0;
      while (k < 3 && isOct(s[j])) {
        v = v * 8 + Number(s[j]);
        j++;
        k++;
      }
      bytes.push(v & 0xff);
      i = j;
      continue;
    }
    if (n !== undefined && n >= "1" && n <= "7") {
      let j = i + 1;
      let v = 0;
      let k = 0;
      while (k < 3 && isOct(s[j])) {
        v = v * 8 + Number(s[j]);
        j++;
        k++;
      }
      bytes.push(v & 0xff);
      i = j;
      continue;
    }
    if (n === "x" && isHex(s[i + 2])) {
      let j = i + 2;
      let v = 0;
      let k = 0;
      while (k < 2 && isHex(s[j])) {
        v = v * 16 + parseInt(s[j] ?? "0", 16);
        j++;
        k++;
      }
      bytes.push(v);
      i = j;
      continue;
    }
    if ((n === "u" || n === "U") && isHex(s[i + 2])) {
      const max = n === "u" ? 4 : 8;
      let j = i + 2;
      let v = 0;
      let k = 0;
      while (k < max && isHex(s[j])) {
        v = v * 16 + parseInt(s[j] ?? "0", 16);
        j++;
        k++;
      }
      flush();
      out += v <= 0x10ffff ? String.fromCodePoint(v) : "";
      i = j;
      continue;
    }
    // 知らない形は \ ごとそのまま
    flush();
    out += c;
    i++;
  }
  flush();
  return out;
}

/** 空の要素を飛ばして空白 1 つで繋ぐ (join_parts) */
export function joinParts(...parts: string[]): string {
  return parts.filter((p) => p !== "").join(" ");
}

/** 前後の空白 ([[:space:]]) を削る */
export function trimSpace(s: string): string {
  return pyStrip(s, " \t\n\v\f\r");
}

// ── JST の日時 ──────────────────────────────────────────────
// Asia/Tokyo は夏時間が無く UTC+9 で固定なので、Intl を通さず足し算で作る (描画ごとに Intl を作ると遅い)
type Jst = {
  Y: number;
  m: number;
  d: number;
  H: number;
  M: number;
};
export function jstOf(epoch: number): Jst {
  const t = new Date((Math.floor(epoch) + 9 * 3600) * 1000);
  return { Y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate(), H: t.getUTCHours(), M: t.getUTCMinutes() };
}
const p2 = (n: number) => String(n).padStart(2, "0");
/** %H:%M */
export const jstHM = (e: number): string => {
  const j = jstOf(e);
  return `${p2(j.H)}:${p2(j.M)}`;
};
/** %-m/%-d */
export const jstMD = (e: number): string => {
  const j = jstOf(e);
  return `${j.m}/${j.d}`;
};
/** %-m/%-d %H:%M */
export const jstMDHM = (e: number): string => `${jstMD(e)} ${jstHM(e)}`;
/** %Y-%m */
export const jstYM = (e: number): string => {
  const j = jstOf(e);
  return `${j.Y}-${p2(j.m)}`;
};
