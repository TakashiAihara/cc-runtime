// Python で書いた PreToolUse(Bash) の関門 (claude-config の hook-scripts/block-*.py) を移すときに共通で使う小道具。
// どれも `json.load(sys.stdin)` で payload を読み、`payload.get("tool_input", {}).get("command", "")` で命令を取り、
// 止めるときは stderr に理由を書いて exit 2 にする。Python と同じ結果にするために、次を揃える:
//   - stdin の読み方: Python の sys.stdin は UTF-8 で読み、壊れたバイトは locale によって surrogateescape (C / POSIX /
//     C.UTF-8) か strict (それ以外: 読めずに json.load が失敗する) になる
//   - json.load が受ける範囲 (core/py-json-loads.ts): NaN / Infinity を読む。桁の多すぎる整数と深すぎる入れ子は読めない
//   - dict.get: dict でない値に .get を呼ぶと AttributeError。真偽は Python の bool() (NaN は真、空の dict / list は偽)
//   - stderr への書き出し: Python の stderr は片割れの surrogate を `\udcff` のような字 (backslashreplace) で書く
//   - 受けていない例外: Python は traceback を stderr に出して exit 1 で終わる
import type { Ctx } from "../../../core/io.ts";
import { PyError } from "../../../core/py-error.ts";
import { fsDecode } from "../../../core/py-os.ts";
import { pyLoads } from "../../../core/py-json-loads.ts";
import { pyTypeName, type PyVal } from "../../../core/py-value.ts";
import { translatePy } from "./collect-pyregex.ts";

type Env = Ctx["env"];

/**
 * sys.stdin の errors。Python は LC_CTYPE の locale が C / POSIX か、強制の行き先 (C.UTF-8 / C.utf8 / UTF-8) のとき、
 * または UTF-8 mode (PYTHONUTF8=1) のとき surrogateescape にする。それ以外の locale は strict。
 * locale の名前だけで決める (入っていない locale の名前は Python では C に落ちて surrogateescape になるが、ここでは strict と読む)
 */
function stdinErrors(env: Env): "strict" | "surrogateescape" {
  if (env.PYTHONUTF8 === "1") return "surrogateescape";
  const loc = env.LC_ALL || env.LC_CTYPE || env.LANG || "C";
  return ["C", "POSIX", "C.UTF-8", "C.utf8", "C.UTF8", "C.utf-8", "UTF-8"].includes(loc) ? "surrogateescape" : "strict";
}

/** sys.stdin.read() と同じ文字列。strict で読めなければ UnicodeDecodeError */
function decodeStdin(bytes: Uint8Array, env: Env): string {
  if (stdinErrors(env) === "surrogateescape") return fsDecode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new PyError("UnicodeDecodeError", "'utf-8' codec can't decode bytes");
  }
}

/** `json.load(sys.stdin)`。Python が例外を投げる入力では投げる */
export async function loadStdinPayload(ctx: Ctx): Promise<PyVal> {
  const bytes = ctx.stdinBytes !== undefined ? await ctx.stdinBytes() : new TextEncoder().encode(await ctx.stdin());
  return pyLoads(decodeStdin(bytes, ctx.env));
}

/**
 * str を要る所に str でない値を渡したときの TypeError (re の search などが投げるもの)。
 * `re.compile(...).search(v)` の文言に揃える
 */
export function notStr(v: PyVal | undefined): PyError {
  return new PyError("TypeError", `expected string or bytes-like object, got '${pyTypeName(v)}'`);
}

/** sys.stderr に書く文字列 (片割れの surrogate を backslashreplace で `\udcff` の形にする) */
export function stderrText(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        out += s.slice(i, i + 2);
        i++;
        continue;
      }
      out += `\\u${c.toString(16)}`;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      out += `\\u${c.toString(16)}`;
    } else out += s[i];
  }
  return out;
}

/**
 * main() の外へ抜けた例外。Python は traceback を stderr に出して exit 1 で終わる (Claude Code は止めずに続ける)。
 * traceback の途中の行 (file と行番号) は写せないので、最後の行 (`TypeError: ...`) だけを同じ形にする
 */
export function uncaught(ctx: Ctx, e: unknown): number {
  const name = e instanceof Error ? e.name : "Exception";
  const msg = e instanceof Error ? e.message : String(e);
  ctx.err(stderrText(`Traceback (most recent call last):\n${name}${msg === "" ? "" : `: ${msg}`}\n`));
  return 1;
}

/**
 * Python の re.compile(src) を JS で使う形。\s \w \b などは Python (str の pattern、Unicode) の意味にする (translatePy)。
 * 位置は JS の文字列の位置 (UTF-16)。呼び手は同じ文字列の上でだけ使うので、Python の位置 (code point) と食い違わない
 */
export class PyRe {
  private readonly source: string;
  private readonly flags: string;
  constructor(src: string, flags = "") {
    const t = translatePy(src, flags);
    this.source = t.source;
    this.flags = t.flags;
  }

  /** re.match(s, pos): pos からの一致 */
  match(s: string, pos = 0): RegExpExecArray | null {
    const re = new RegExp(this.source, `uy${this.flags}`);
    re.lastIndex = pos;
    return re.exec(s);
  }

  /** re.fullmatch(s) */
  fullmatch(s: string): RegExpExecArray | null {
    const re = new RegExp(`(?:${this.source})(?![\\s\\S])`, `uy${this.flags}`);
    return re.exec(s);
  }

  /** re.search(s, pos) */
  search(s: string, pos = 0): RegExpExecArray | null {
    const re = new RegExp(this.source, `gu${this.flags}`);
    re.lastIndex = pos;
    return re.exec(s);
  }

  /** re.finditer(s) */
  finditer(s: string): RegExpExecArray[] {
    return [...s.matchAll(new RegExp(this.source, `gu${this.flags}`))];
  }

  /** re.split(s, maxsplit) (group を持たず、空に当たらない pattern だけ) */
  split(s: string, maxsplit = 0): string[] {
    const out: string[] = [];
    let at = 0;
    for (const m of this.finditer(s)) {
      if (maxsplit > 0 && out.length >= maxsplit) break;
      out.push(s.slice(at, m.index));
      at = m.index + m[0].length;
    }
    out.push(s.slice(at));
    return out;
  }

  /** re.sub(repl, s)。repl は 1 つの一致から置き換える文字列を作る */
  sub(s: string, repl: (m: RegExpExecArray) => string): string {
    let out = "";
    let at = 0;
    for (const m of this.finditer(s)) {
      out += s.slice(at, m.index) + repl(m);
      at = m.index + m[0].length;
    }
    return out + s.slice(at);
  }
}
