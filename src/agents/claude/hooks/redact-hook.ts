// redact-pre-tool-use と redact-post-tool-use が共有する小道具。どちらも claude-config の Python の hook を移したもので、
// payload の読み方 (json.load)、対応表の置き場、例外を文字にする形を Python 版に揃える。
import type { Ctx } from "../../../core/io.ts";
import { PyError } from "../../../core/py-error.ts";
import { expanduser } from "../../../core/py-os.ts";
import { purePath } from "../../../core/py-pathlib.ts";
import { type PyDict, pyReprStr, pyStr, pyTypeName, type PyVal } from "../../../core/py-value.ts";
import { pyTruthy } from "../../../core/text.ts";

/**
 * セッションの対応表の置き場: Path(CLAUDE_REDACT_MAP or Path.home() / ".claude" / "redact-maps" / f"{session}.json")。
 * session は payload の session_id (偽なら "nosession")。Python の Path と同じく字面を畳む (.. は残す)。
 * home が決まらないと Python は RuntimeError で落ちる (呼ぶ側の try の外)
 */
export function redactMapPath(payload: PyDict, env: Readonly<Record<string, string | undefined>>): string {
  const explicit = env.CLAUDE_REDACT_MAP;
  if (explicit) return purePath(explicit);
  const sid = payload.get("session_id");
  const session = sid !== undefined && pyTruthy(sid) ? pyStr(sid) : "nosession";
  const home = expanduser("~", env);
  if (home.startsWith("~")) throw new PyError("RuntimeError", "Could not determine home directory.");
  return purePath(home, ".claude", "redact-maps", `${session}.json`);
}

/** Linux の errno と strerror (Python の OSError の str に出るもの) */
const ERRNO: Readonly<Record<string, [number, string]>> = {
  EPERM: [1, "Operation not permitted"],
  ENOENT: [2, "No such file or directory"],
  EIO: [5, "Input/output error"],
  EACCES: [13, "Permission denied"],
  ENOTDIR: [20, "Not a directory"],
  EISDIR: [21, "Is a directory"],
  EINVAL: [22, "Invalid argument"],
  EROFS: [30, "Read-only file system"],
  ENAMETOOLONG: [36, "File name too long"],
  ELOOP: [40, "Too many levels of symbolic links"],
};

/**
 * 例外を Python の str(e) の形にする。PyError はそのまま、fs の失敗は OSError の形 (`[Errno 2] No such file or directory: '<path>'`)。
 * それ以外 (規則の JSON が壊れている等) は Python と文言が違う (`redact-*: ` に続く中身だけが違い、exit code と出し方は同じ)
 */
export function pyExcStr(e: unknown): string {
  if (e instanceof PyError) return e.message;
  const ne = e as NodeJS.ErrnoException;
  if (ne && typeof ne.code === "string" && ERRNO[ne.code]) {
    const [n, msg] = ERRNO[ne.code]!;
    return typeof ne.path === "string" ? `[Errno ${n}] ${msg}: ${pyReprStr(ne.path)}` : `[Errno ${n}] ${msg}`;
  }
  return e instanceof Error ? e.message : String(e);
}

/**
 * Python 版が try の外で落ちたとき (traceback を stderr に出して exit 1) の形。
 * traceback の中身 (ファイルと行) までは合わせず、最後の `<例外の名前>: <中身>` の行を合わせる
 */
export function pyCrash(ctx: Ctx, e: PyError): number {
  ctx.err(`Traceback (most recent call last):\n${e.name}: ${e.message}\n`);
  return 1;
}

/** Python の dict.get を非 dict に呼んだときの AttributeError */
export function noGet(v: PyVal): PyError {
  return new PyError("AttributeError", `'${pyTypeName(v)}' object has no attribute 'get'`);
}
