// Python で書かれていた hook (claude-config の hook-scripts/*.py) を移すときの小道具。
//   - json.load(sys.stdin) が読む文字列 (text mode) と、subprocess.run(text=True) の呼び方と結果
//   - 捕まえられずに抜けた例外の終わり方 (traceback を stderr に出して exit 1)
import { spawnEnv } from "../../../core/proc.ts";
import { commandV } from "../../../core/which.ts";

/**
 * 捕まえられずに抜けた例外。Python は traceback を stderr に出して exit 1 で終わる。
 * traceback の途中 (ファイルの場所と行) は写さず、先頭の行と最後の `<型名>: <中身>` の行だけを書く
 */
export function crashText(e: { name: string; message: string }): string {
  return `Traceback (most recent call last):\n${e.name}: ${e.message}\n`;
}

/**
 * text mode で読んだ文字列 (sys.stdin.read() や subprocess.run(text=True) の出力)。
 * UTF-8 として読めなければ undefined (UnicodeDecodeError)。universalNewlines なら \r\n と \r を \n にそろえる
 * (subprocess.run(text=True) はそろえる。POSIX の sys.stdin はそろえない)
 */
export function pyText(bytes: Uint8Array, universalNewlines: boolean): string | undefined {
  let text: string;
  try {
    // ignoreBOM 無しの TextDecoder は先頭の BOM を落とすが、Python の utf-8 (utf-8-sig でない) は残す
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
  return universalNewlines ? text.replace(/\r\n?/g, "\n") : text;
}

/**
 * UTF-8 として読めない byte を 1 つずつ U+DC80〜U+DCFF にする (Python の errors="surrogateescape")。
 * 読める並びは Python の UTF-8 と同じく、短すぎる・長すぎる形・surrogate・U+10FFFF より大きいものを外す
 */
function decodeSurrogateEscape(b: Uint8Array): string {
  let out = "";
  let i = 0;
  const cont = (k: number) => k < b.length && (b[k]! & 0xc0) === 0x80;
  while (i < b.length) {
    const c = b[i]!;
    let n = 0;
    let cp = 0;
    if (c < 0x80) {
      n = 1;
      cp = c;
    } else if (c >= 0xc2 && c <= 0xdf && cont(i + 1)) {
      n = 2;
      cp = ((c & 0x1f) << 6) | (b[i + 1]! & 0x3f);
    } else if (c >= 0xe0 && c <= 0xef && cont(i + 1) && cont(i + 2)) {
      cp = ((c & 0x0f) << 12) | ((b[i + 1]! & 0x3f) << 6) | (b[i + 2]! & 0x3f);
      if (cp >= 0x800 && (cp < 0xd800 || cp > 0xdfff)) n = 3;
    } else if (c >= 0xf0 && c <= 0xf4 && cont(i + 1) && cont(i + 2) && cont(i + 3)) {
      cp = ((c & 0x07) << 18) | ((b[i + 1]! & 0x3f) << 12) | ((b[i + 2]! & 0x3f) << 6) | (b[i + 3]! & 0x3f);
      if (cp >= 0x10000 && cp <= 0x10ffff) n = 4;
    }
    if (n === 0) {
      out += String.fromCharCode(0xdc00 + c);
      i++;
    } else {
      out += String.fromCodePoint(cp);
      i += n;
    }
  }
  return out;
}

/**
 * sys.stdin の errors。Python は locale が C / POSIX / C.UTF-8 (と、何も決めていないとき) か UTF-8 mode
 * (PYTHONUTF8=1) なら surrogateescape、ほかの UTF-8 の locale なら strict にする。PYTHONIOENCODING の ":<errors>" が先に効く。
 * shortcut: locale が入っていない機械では Python は C に落ちて surrogateescape になるが、ここでは名前だけで決める。
 * UTF-8 でない locale (eucJP など) と、strict / surrogateescape 以外の errors (replace など) は扱わない (strict として読む)
 */
function stdinErrors(env: Readonly<Record<string, string | undefined>>): string {
  const io = env.PYTHONIOENCODING;
  if (io?.includes(":")) {
    const e = io.slice(io.indexOf(":") + 1);
    if (e !== "") return e;
  }
  if (env.PYTHONUTF8 === "1") return "surrogateescape";
  const ctype = env.LC_ALL || env.LC_CTYPE || env.LANG || "C";
  return /^(C|POSIX|C\.UTF-?8|C\.utf-?8)$/.test(ctype) ? "surrogateescape" : "strict";
}

/** sys.stdin.read() の文字列 (POSIX の sys.stdin は改行をそろえない)。strict で読めなければ undefined (UnicodeDecodeError) */
export function pyStdinText(bytes: Uint8Array, env: Readonly<Record<string, string | undefined>>): string | undefined {
  const errors = stdinErrors(env);
  if (errors === "surrogateescape") return decodeSurrogateEscape(bytes);
  return pyText(bytes, false);
}

export type PyRunResult = { returncode: number; stdout: string };

/**
 * subprocess.run(argv, capture_output=True, text=True, timeout=..., check=False) の結果。例外になる場合
 * (道具が無い・期限切れ・出力が UTF-8 で読めない) は undefined。stdin は hook のものを継ぐ (Python と同じ)。
 * 期限切れは子だけを SIGKILL する (孫は待たない)
 */
export async function pyRun(argv: readonly string[], opts: { env: Readonly<Record<string, string | undefined>>; timeoutSec: number; cwd?: string }): Promise<PyRunResult | undefined> {
  const [name = "", ...rest] = argv;
  // Python の subprocess は PATH の空の要素を今のディレクトリとして引く (os.get_exec_path)
  const exe = commandV(name, opts.env);
  if (exe === undefined) return undefined;
  let proc: Bun.Subprocess<"inherit", "pipe", "pipe">;
  try {
    proc = Bun.spawn([exe, ...rest], {
      env: spawnEnv(opts.env),
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      stdin: "inherit",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch {
    return undefined;
  }
  const out = new Response(proc.stdout).bytes();
  const err = new Response(proc.stderr).bytes();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = await Promise.race([
    Promise.all([out, err, proc.exited]).then(() => false),
    new Promise<boolean>((r) => {
      timer = setTimeout(() => r(true), opts.timeoutSec * 1000);
    }),
  ]);
  clearTimeout(timer);
  if (timedOut) {
    proc.kill("SIGKILL");
    return undefined;
  }
  const stdout = pyText(await out, true);
  const stderr = pyText(await err, true);
  if (stdout === undefined || stderr === undefined) return undefined;
  return { returncode: proc.exitCode ?? -1, stdout };
}

/** shutil.which(name) (見つからなければ undefined) */
export function pyWhich(name: string, env: Readonly<Record<string, string | undefined>>): string | undefined {
  return commandV(name, env);
}
