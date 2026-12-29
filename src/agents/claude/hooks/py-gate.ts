// claude-config の hook-scripts/block-*.py (Python で書いた PreToolUse の関門) を移すときの共通の小道具。
//
// どの関門も `json.load(sys.stdin)` で読み、`payload.get("tool_input", {}).get("command", "")` で命令を取り出し、
// 読めなければ exit 2 で止め (壊れた瞬間に関門が消えないように)、思わぬ型で落ちたときは Python の例外のまま
// (traceback と exit 1) で終わる。この形を Python と同じ結果になるように写す:
//   - stdin は UTF-8 + surrogateescape で読む (Python 3.13 の C.UTF-8 の既定。読めないバイトは U+DC80〜U+DCFF)
//   - JSON は Python の json と同じ範囲を読む (NaN / Infinity、桁の多い整数、重複した key、BOM は読まない)。
//     桁の多すぎる整数と深すぎる入れ子は読めないものとして扱う (読み手は core/py-json-loads.ts)
//   - dict でないものの .get は AttributeError、文字列でないものを re に渡すと TypeError (文言も Python と同じ)
import type { Ctx } from "../../../core/io.ts";
import { PyError } from "../../../core/py-error.ts";
import { fsDecode } from "../../../core/py-os.ts";
import { PyJsonError, pyLoads } from "../../../core/py-json-loads.ts";
import { isDict, pyTypeName, type PyVal } from "../../../core/py-value.ts";
import { pyTruthy } from "../../../core/text.ts";
import { pyCompile } from "./collect-pyregex.ts";
import { dropHeredocs, surface } from "./shell-c.ts";

/** json.load が読めなかったとき、どの関門も同じ文言で止める */
export const PARSE_DENIAL = "BLOCKED: hook input could not be parsed; refusing to guess.\n";

/** stdin を Python の sys.stdin.read() と同じ文字列にする (UTF-8 + surrogateescape) */
export async function readPyStdin(ctx: Ctx): Promise<string> {
  if (ctx.stdinBytes) return fsDecode(await ctx.stdinBytes());
  return await ctx.stdin();
}

/** json.load(sys.stdin)。Python が何かを投げる入力は undefined (関門はそれを読めない入力として止める) */
export async function loadPayload(ctx: Ctx): Promise<{ ok: true; value: PyVal } | { ok: false }> {
  const text = await readPyStdin(ctx);
  try {
    return { ok: true, value: pyLoads(text) };
  } catch (e) {
    if (e instanceof PyJsonError) return { ok: false };
    throw e;
  }
}

/** 引用符と heredoc の中身を落とす。規約を説明する文章 (memory / skill / commit message) そのものが、止める文字列を含むため */
export function stripLiterals(command: string): string {
  return dropHeredocs(command).replace(pyCompile("'[^']*'"), " ").replace(pyCompile('"[^"]*"'), " ");
}

/** 文字列を受ける re の関数に v を渡したとき。文字列でなければ Python と同じ TypeError */
export function needStr(v: PyVal): string {
  if (typeof v === "string") return v;
  throw new PyError("TypeError", `expected string or bytes-like object, got '${pyTypeName(v)}'`);
}

/**
 * _shell_c.surface(v)。偽の値はそのまま返し (Python の `if not text: return text`)、
 * 真の値で文字列でないものは heredoc を探す re で TypeError になる
 */
export function surfaceAny(v: PyVal): PyVal {
  if (!pyTruthy(v)) return v;
  return surface(needStr(v));
}

/** Python の `needle in v` (v は str・list・dict)。それ以外は TypeError */
export function pyContains(v: PyVal, needle: string): boolean {
  if (typeof v === "string") return v.includes(needle);
  if (Array.isArray(v)) return v.some((x) => x === needle);
  if (isDict(v)) return v.has(needle);
  throw new PyError("TypeError", `argument of type '${pyTypeName(v)}' is not iterable`);
}

/**
 * 落ちたときの Python と同じ終わり方: stderr に traceback (最後の行が `<型>: <文言>`)、exit 1。
 * 途中の行 (script のパスと行番号) は Python と同じにはできないので、どこで落ちたかだけを書く
 */
export function pyCrash(ctx: Ctx, hook: string, e: PyError): number {
  ctx.err(`Traceback (most recent call last):\n  File "cc-runtime hook ${hook}", in main\n${e.name}: ${e.message}\n`);
  return 1;
}

/**
 * re.IGNORECASE の下の i / I。Python は i を İ (U+0130) と ı (U+0131) にも当てるが、JS の i flag は当てない
 * (ほかの英字は Python と JS で同じ: k は K (U+212A)、s は ſ (U+017F) にも当たる)。
 * pattern の i / I を [iIİı] に書き換えてから使う。escape と [ ] の中には i を書いていない pattern にだけ使う
 */
export function pyIgnoreCaseI(src: string): string {
  return src.replace(/[iI]/g, "[iI\\u0130\\u0131]");
}

/**
 * 引用符の中身を同じ長さの空白に潰す (block-* の mask_quoted / mask)。quotes に挙げた引用符の中だけ潰し、
 * keepNewline なら改行は残す。どちらの引用符も区切りとしては辿る (" の中の \ は次の 1 文字を飛ばす)。
 * Python は code point で数えるが、ここは UTF-16 の単位で数える。潰す範囲の境は ASCII の引用符なので、
 * 結果は空白の数 (astral の文字 1 つが空白 2 つになる) しか違わず、判定 (区切り・語・$?) は変わらない
 */
export function maskQuotes(text: string, quotes: string, keepNewline: boolean): string {
  const out = text.split("");
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text[i]!;
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < n && text[j] !== c) {
        if (c === '"' && text[j] === "\\") j += 1;
        j += 1;
      }
      if (quotes.includes(c)) {
        for (let k = i; k <= Math.min(j, n - 1); k++) if (!keepNewline || out[k] !== "\n") out[k] = " ";
      }
      i = j + 1;
    } else {
      i += 1;
    }
  }
  return out.join("");
}
