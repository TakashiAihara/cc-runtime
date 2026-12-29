// Python の subprocess (Popen / run) と同じ形で外の道具を呼ぶ。Python で書かれていた hook を移すときに使う。
// core/proc.ts の runTimed (`timeout -k` の写し) とは次の点が違うので、分けてある:
//   - PATH の探し方が Python の _posixsubprocess と同じ。PATH の要素を順に execve し、ENOENT / ENOTDIR 以外の失敗
//     (実行できない ENOEXEC・EACCES など) は覚えて次の要素へ進む。どれも起動できなければ、最初に覚えた失敗
//     (無ければ最後の失敗) を OSError として投げる。文言も Python と同じ `[Errno 8] Exec format error: 'kaneo'`。
//     Bun.spawn に名前のまま渡すと、PATH の最初の実行できるファイルで止まり、後ろの要素を試さない
//   - 時間切れは SIGKILL だけを送る (TERM を挟まない)。group ごとか子 1 つかは呼び手が選ぶ
//     (Popen(start_new_session=True) + os.killpg と、subprocess.run の process.kill() の 2 つの形がある)
//   - signal で終わった子の終了コードは Python と同じく負の signal 番号
import { constants } from "node:os";
import { PyError } from "./py-error.ts";
import { spawnEnv } from "./proc.ts";

type Env = Readonly<Record<string, string | undefined>>;

/** glibc の strerror の文言 (Python の os.strerror)。表に無いものは glibc と同じく Unknown error N */
const STRERROR: Readonly<Record<number, string>> = {
  1: "Operation not permitted",
  2: "No such file or directory",
  5: "Input/output error",
  7: "Argument list too long",
  8: "Exec format error",
  11: "Resource temporarily unavailable",
  12: "Cannot allocate memory",
  13: "Permission denied",
  17: "File exists",
  20: "Not a directory",
  21: "Is a directory",
  22: "Invalid argument",
  24: "Too many open files",
  26: "Text file busy",
  28: "No space left on device",
  30: "Read-only file system",
  36: "File name too long",
  40: "Too many levels of symbolic links",
};

export function pyStrerror(errno: number): string {
  return STRERROR[errno] ?? `Unknown error ${errno}`;
}

/** errno → Python の OSError の子クラスの名前 (Python の errno と例外の対応表) */
export function pyOsErrorName(errno: number): string {
  const e = constants.errno as Record<string, number>;
  const is = (...names: string[]) => names.some((n) => e[n] === errno);
  if (is("ENOENT")) return "FileNotFoundError";
  if (is("EACCES", "EPERM")) return "PermissionError";
  if (is("EEXIST")) return "FileExistsError";
  if (is("EISDIR")) return "IsADirectoryError";
  if (is("ENOTDIR")) return "NotADirectoryError";
  if (is("EAGAIN", "EALREADY", "EWOULDBLOCK", "EINPROGRESS")) return "BlockingIOError";
  if (is("ECHILD")) return "ChildProcessError";
  if (is("EPIPE", "ESHUTDOWN")) return "BrokenPipeError";
  if (is("ECONNABORTED")) return "ConnectionAbortedError";
  if (is("ECONNREFUSED")) return "ConnectionRefusedError";
  if (is("ECONNRESET")) return "ConnectionResetError";
  if (is("EINTR")) return "InterruptedError";
  if (is("ESRCH")) return "ProcessLookupError";
  if (is("ETIMEDOUT")) return "TimeoutError";
  return "OSError";
}

/** Python の repr(str) (引用符の選び方と、よく出る escape だけ) */
export function pyReprString(s: string): string {
  const q = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = q;
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    if (ch === "\\") out += "\\\\";
    else if (ch === q) out += `\\${q}`;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (c < 0x20 || (c >= 0x7f && c < 0xa0)) out += `\\x${c.toString(16).padStart(2, "0")}`;
    else if (c >= 0xd800 && c <= 0xdfff) out += `\\u${c.toString(16).padStart(4, "0")}`;
    else out += ch;
  }
  return out + q;
}

/** Node の errno の code (ENOENT など) → 番号。分からなければ undefined */
export function errnoOf(e: unknown): number | undefined {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code !== "string") return undefined;
  return (constants.errno as Record<string, number>)[code];
}

/** Node の fs の失敗を Python の OSError (名前と `[Errno N] 文言: 'path'`) にする。errno の無い失敗はそのまま返す */
export function pyOsError(e: unknown, filename?: string): unknown {
  const n = errnoOf(e);
  if (n === undefined) return e;
  const msg = `[Errno ${n}] ${pyStrerror(n)}`;
  return new PyError(pyOsErrorName(n), filename === undefined ? msg : `${msg}: ${pyReprString(filename)}`);
}

/** os.get_exec_path(env): PATH が無ければ os.defpath。空の要素は残す (今のディレクトリ) */
function execPath(env: Env): string[] {
  const p = env.PATH;
  return (p === undefined ? "/bin:/usr/bin" : p).split(":");
}

export type PyPopenOptions = {
  env: Env;
  /** 子の stdin。inherit は親のものを継ぐ (Python の既定) */
  stdin: "inherit" | "ignore";
  /** stdout を受けるか (受けなければ /dev/null) */
  captureStdout: boolean;
  /** start_new_session=True (setsid) */
  newSession: boolean;
  /** 上限 (秒)。過ぎたら SIGKILL を送り、終わりを待ってから timedOut を返す */
  timeoutSec?: number;
  /** 時間切れに SIGKILL を送る先。group は os.killpg、child は Popen.kill() */
  killOnTimeout: "group" | "child";
};

export type PyPopenResult = { timedOut: true } | { timedOut: false; returncode: number; stdout: Uint8Array };

/**
 * Popen(argv) して終わりを待つ (communicate(timeout))。起動できなければ OSError (PyError) を投げる。
 * argv に文字列でないものがあれば TypeError、NUL を含めば ValueError (Python と同じく起動の前に落ちる)
 */
export async function pyPopen(argv: readonly unknown[], opts: PyPopenOptions): Promise<PyPopenResult> {
  for (const a of argv) {
    if (typeof a !== "string") throw new PyError("TypeError", "expected str, bytes or os.PathLike object");
    if (a.includes("\0")) throw new PyError("ValueError", "embedded null byte");
  }
  const args = argv as readonly string[];
  const exe = args[0] ?? "";
  const candidates = exe.includes("/") ? [exe] : execPath(opts.env).map((d) => (d === "" ? `./${exe}` : `${d.replace(/\/+$/, "")}/${exe}`));
  let proc: Bun.Subprocess<"inherit" | "ignore", "pipe" | "ignore", "ignore"> | undefined;
  let saved: number | undefined;
  let last = 2;
  for (const c of candidates) {
    try {
      proc = Bun.spawn([c, ...args.slice(1)], {
        argv0: exe,
        env: spawnEnv(opts.env),
        stdin: opts.stdin,
        stdout: opts.captureStdout ? "pipe" : "ignore",
        stderr: "ignore",
        detached: opts.newSession,
      });
      break;
    } catch (e) {
      const n = errnoOf(e) ?? 2;
      last = n;
      const code = (e as { code?: string }).code;
      if (code !== "ENOENT" && code !== "ENOTDIR" && saved === undefined) saved = n;
    }
  }
  if (proc === undefined) {
    const n = saved ?? last;
    throw new PyError(pyOsErrorName(n), `[Errno ${n}] ${pyStrerror(n)}: ${pyReprString(exe)}`);
  }
  const p = proc;
  const out = p.stdout instanceof ReadableStream ? new Response(p.stdout).bytes() : Promise.resolve(new Uint8Array());
  const done = Promise.all([out, p.exited]).then(([bytes]) => bytes);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit =
    opts.timeoutSec === undefined
      ? new Promise<never>(() => {})
      : new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), opts.timeoutSec! * 1000)));
  const first = await Promise.race([done, limit]);
  clearTimeout(timer);
  if (first === "timeout") {
    try {
      if (opts.killOnTimeout === "group") process.kill(-p.pid, "SIGKILL");
      else p.kill("SIGKILL");
    } catch {
      // もう居ない
    }
    await p.exited;
    return { timedOut: true };
  }
  const sig = p.signalCode;
  const returncode = p.exitCode ?? (sig ? -((constants.signals as Record<string, number>)[sig] ?? 0) : 0);
  return { timedOut: false, returncode, stdout: first };
}
