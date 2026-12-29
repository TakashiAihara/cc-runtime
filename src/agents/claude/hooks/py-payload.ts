// Python で書かれていた hook が stdin の payload と transcript を読む形 (json.load(sys.stdin)・bytes を decode("utf-8", "ignore"))。
import type { Ctx } from "../../../core/io.ts";
import { type PyLimits, pyTryLoads } from "../../../core/py-json-loads.ts";
import { utf8SeqLen } from "../../../core/py-os.ts";
import type { PyVal } from "../../../core/py-value.ts";

/**
 * json.load(sys.stdin)。読めなければ undefined (Python 版はどれも except Exception で黙って抜ける)。
 * stdin は UTF-8 で読む。壊れたバイトの扱いは Python の sys.stdin と同じく locale で変わる (pyStdinErrors)。
 * BOM は落とさずに json に渡す (json は BOM で落ちる)。
 * 読んだ値を再帰で辿る redact-post-tool-use は depth に WALKED_MAX_DEPTH を渡す。redact-pre-tool-use は tool_input を
 * 再帰なしで辿り、day-gap-reminder と numbering-reminder は深くは辿らないので渡さない
 */
export async function readPyPayload(ctx: Ctx, limits?: PyLimits): Promise<PyVal | undefined> {
  let text: string;
  try {
    const bytes = ctx.stdinBytes ? await ctx.stdinBytes() : new TextEncoder().encode(await ctx.stdin());
    text =
      pyStdinErrors(ctx.env) === "surrogateescape"
        ? decodeUtf8Surrogateescape(bytes)
        : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
  return pyTryLoads(text, limits);
}

const STRICT = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * UTF-8 として読み、壊れたバイトは onBad で置き換える。正しい並びはまとめて TextDecoder で読む
 * (1 文字ずつ読むと、16 MiB の transcript で秒単位かかる)
 */
function decodeUtf8With(b: Uint8Array, onBad: (byte: number) => string): string {
  try {
    return STRICT.decode(b);
  } catch {
    // 壊れたバイトがある。下で区切って読む
  }
  let out = "";
  let start = 0;
  let i = 0;
  while (i < b.length) {
    const n = utf8SeqLen(b, i);
    if (n > 0) {
      i += n;
      continue;
    }
    if (i > start) out += STRICT.decode(b.subarray(start, i));
    out += onBad(b[i]!);
    i += 1;
    start = i;
  }
  if (i > start) out += STRICT.decode(b.subarray(start, i));
  return out;
}

/** bytes.decode("utf-8", "ignore"): 正しい UTF-8 の並びだけを読み、壊れたバイトは 1 つずつ捨てる */
export function decodeUtf8Ignore(b: Uint8Array): string {
  return decodeUtf8With(b, () => "");
}

/** bytes.decode("utf-8", "surrogateescape"): 壊れたバイトは 1 つずつ U+DC80〜U+DCFF にする */
export function decodeUtf8Surrogateescape(b: Uint8Array): string {
  return decodeUtf8With(b, (byte) => String.fromCharCode(0xdc00 + byte));
}

/** Python が UTF-8 の C locale とみなす名前 (locale の coercion の先) */
const C_LOCALES = new Set(["C", "POSIX", "C.UTF-8", "C.utf8", "UTF-8"]);

/**
 * sys.stdin の errors。LC_CTYPE が C / POSIX / C.UTF-8 (と、それに落ちる空の locale) なら surrogateescape
 * (壊れたバイトを U+DC80〜U+DCFF にして読む)、それ以外 (en_US.UTF-8 など) は strict (読めずに落ちる)。
 * PYTHONUTF8=1 (UTF-8 mode) も surrogateescape、PYTHONIOENCODING の ":errors" があればそれ。
 * 限界: Python は locale が入っていない (setlocale が失敗する) と C に落ちて surrogateescape になるが、ここは名前だけで決める
 */
export function pyStdinErrors(env: Readonly<Record<string, string | undefined>>): "strict" | "surrogateescape" {
  const io = env.PYTHONIOENCODING;
  if (io?.includes(":")) {
    const errors = io.slice(io.indexOf(":") + 1);
    if (errors === "strict" || errors === "surrogateescape") return errors;
  }
  if (env.PYTHONUTF8 === "1") return "surrogateescape";
  const loc = env.LC_ALL || env.LC_CTYPE || env.LANG || "C";
  return C_LOCALES.has(loc) ? "surrogateescape" : "strict";
}
