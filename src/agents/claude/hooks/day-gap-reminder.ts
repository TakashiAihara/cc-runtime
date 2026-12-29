// UserPromptSubmit: 直前の人のプロンプトから 1 日以上空いた最初の人のプロンプトにだけ、1 行を注入する。
// claude-config の hook-scripts/day-gap-reminder.py を移したもの。
//
// 規約 (global CLAUDE.md の「日をまたいだら retro-metrics を流す」「再開したら保留項目を全文出す」) は、heartbeat で
// 開いたままのセッションでは SessionStart が走らず発火しない。UserPromptSubmit なら拾える。空きが 2 週間以上なら、
// USER.md の「数週間止まった作業は新しいセッションで始める」も同じ 1 行に足す。毎ターン書き直させる hook ではなく、
// 空いた後の最初の 1 回だけ出す。
//
// 対象は人のプロンプトだけ。UserPromptSubmit は task-notification / channel (ccx heartbeat・akapen) でも発火するので、
// prompt がその形なら何もせず、時刻も進めない。
//
// 直前の時刻は、セッションごとの状態ファイル (最後に見た人のプロンプトの時刻) を正とする。transcript に今回のプロンプトが
// 書き込み済みかを hook の側から確かめる手段が無く、文面の一致では短い繰り返し (続き / ? / .) やスラッシュコマンドを
// 取り違えるため。状態ファイルが無い最初の 1 回だけ transcript の末尾 TAIL_BYTES を後ろ向きに読む。状態ファイルが
// 1 日以上前を指すときも、出す前に同じ読みで裏を取り、新しい方を採る (別ホストで進んだ分・古い状態ファイル対策)。
// 読みでは、時刻が今回の直近 NOW_WINDOW 秒以内の最後の人の記録は今回のものとして飛ばす。受け入れている誤りが 1 つある:
// 状態ファイルが無く、今回が未書き込みで、直前の本物のプロンプトが NOW_WINDOW 秒以内にあると、それを今回と取り違えて、
// さらに前の発言からの空きを出す (状態ファイルが書けないときだけ起きる)。状態ファイルは PRUNE_SECONDS 以上触られて
// いないものを書き込みのたびに消す。transcript で人の発言とは、tool_result・isMeta・sidechain・compact summary でなく、
// origin が無いか origin.kind が human の user 記録をいう。
//
// 時刻は Python と同じく読む: transcript の timestamp は datetime.fromisoformat (Z は +00:00 に置き換える) で読み、
// 時差の無い値は TZ の現地時刻とみなす (core/py-datetime.ts)。状態ファイルには repr(float) の秒を書く。
// 注意を出すだけで何も止めないので、壊れた入力・書けない状態ファイルは黙って通す。Python 版で try の外へ抜ける
// 例外 (prompt や content の型が違う等) も、main の except Exception で黙って exit 0 になる (状態ファイルも書かない)。
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import type { Handler } from "../../../core/io.ts";
import { PyValueError, fromIsoformat, timestamp } from "../../../core/py-datetime.ts";
import { PyError } from "../../../core/py-error.ts";
import { pyTryLoads } from "../../../core/py-json-loads.ts";
import { dirname, expanduser, fsEncode, pathJoin } from "../../../core/py-os.ts";
import { isDict, pyFloatRepr, pyGet, PyNum, type PyVal } from "../../../core/py-value.ts";
import { pyFloat, pyTruthy, splitLines } from "../../../core/text.ts";
import { pyMatch } from "./collect-pyregex.ts";
import { decodeUtf8Ignore, readPyPayload } from "./py-payload.ts";

// USER.md の「数週間止まった作業を再開するときは、その場で続けず issue に範囲を書き直して新しいセッションで始める側」。
// 再開した turn で「このセッションで続ける」を推奨にして返された (15 日空いた再開) ので、空きがこの長さ以上なら知らせる
const STALL_SECONDS = 14 * 24 * 3600;
const GAP_SECONDS = 24 * 60 * 60;
const NOW_WINDOW = 120;
const PRUNE_SECONDS = 90 * 24 * 60 * 60;
const MIN_VALID_TS = 946684800;
const FUTURE_SLACK = 24 * 60 * 60;
const TAIL_BYTES = 16 * 1024 * 1024;
const NOT_HUMAN_PROMPT = "^\\s*<(task-notification|channel)\\b";

/** Python の例外で main の except Exception まで抜ける (黙って exit 0、状態ファイルも書かない) */
class Bail extends Error {}

/** prompt の本文 (文字列か text block の配列) */
function promptText(prompt: PyVal | undefined): string {
  if (typeof prompt === "string") return prompt;
  if (Array.isArray(prompt)) {
    const parts = prompt.filter(isDict).map((b) => pyGet(b, "text", ""));
    if (!parts.every((x) => typeof x === "string")) throw new Bail("join of non-str");
    return (parts as string[]).join("\n");
  }
  return "";
}

/** 人の発言ならその本文、tool_result だけなら undefined。content の型が違うと TypeError (Bail) */
function humanText(content: PyVal | undefined): string | undefined {
  if (typeof content === "string") return content;
  let blocks: PyVal[] = [];
  if (content !== undefined && pyTruthy(content)) {
    if (Array.isArray(content)) blocks = content;
    else if (isDict(content)) blocks = [...content.keys()];
    else throw new Bail("not iterable");
  }
  const parts: PyVal[] = [];
  for (const b of blocks) if (isDict(b) && b.get("type") === "text") parts.push(pyGet(b, "text", ""));
  if (parts.length === 0) return undefined;
  if (!parts.every((x) => typeof x === "string")) throw new Bail("join of non-str");
  return parts.join("\n");
}

/** 記録の読みで飛ばす (Python の except (ValueError, AttributeError): continue の ValueError の側) */
class Skip extends Error {}

function isHumanRecord(d: PyVal): boolean {
  if (pyGet(d, "type") !== "user") return false;
  for (const k of ["isMeta", "isSidechain", "isCompactSummary"]) {
    if (pyTruthy(pyGet(d, k))) return false;
  }
  const origin = pyGet(d, "origin");
  if (origin !== null && pyGet(origin, "kind") !== "human") return false;
  const m = pyGet(d, "message");
  const msg = pyTruthy(m) ? m : new Map();
  return humanText(pyGet(msg, "content")) !== undefined;
}

/** datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() */
function parseTs(value: PyVal): number {
  if (typeof value !== "string") throw new Skip("no replace");
  try {
    return timestamp(fromIsoformat(value.replaceAll("Z", "+00:00")));
  } catch (e) {
    if (e instanceof PyValueError) throw new Skip(e.message);
    throw e;
  }
}

/** 末尾 tail バイトを読む。開けない・読めない (Python の OSError / ValueError) は undefined。str 以外のパスは扱いを分ける */
function readTail(path: PyVal, tail: number): Uint8Array | undefined {
  // Python の open は int (bool も) を fd として開く。hook の fd 0〜2 は pipe なので seek で OSError になる。
  // C の int に収まらない値は OverflowError で main まで抜ける
  if (typeof path === "boolean") return undefined;
  if (path instanceof PyNum && /^-?\d+$/.test(path.text)) {
    if (BigInt(path.text) > 2147483647n || BigInt(path.text) < -2147483648n) throw new Bail("fd overflow");
    return undefined;
  }
  // それ以外の str でない値は TypeError で、main まで抜ける
  if (typeof path !== "string") throw new Bail("open of non-str");
  let fd: number;
  try {
    fd = openSync(fsEncode(path), "r");
  } catch {
    return undefined;
  }
  try {
    const size = fstatSync(fd).size;
    let pos = Math.max(0, size - tail);
    const chunks: Buffer[] = [];
    for (;;) {
      const buf = Buffer.alloc(1 << 20);
      const n = readSync(fd, buf, 0, buf.length, pos);
      if (n === 0) break;
      chunks.push(buf.subarray(0, n));
      pos += n;
    }
    return Buffer.concat(chunks);
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** 今回より前の、最後の人の発言の時刻 (epoch 秒)。TAIL_BYTES の中に無ければ undefined */
function scanTranscript(path: PyVal, now: number): number | undefined {
  const bytes = readTail(path, TAIL_BYTES);
  if (bytes === undefined) return undefined;
  // 先頭の途中で切れた行は json として読めず、下で飛ばす
  const lines = splitLines(decodeUtf8Ignore(bytes));
  let skippedCurrent = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    let ts: number;
    try {
      const d = pyTryLoads(lines[i]!);
      if (d === undefined || !isHumanRecord(d)) continue;
      const t = pyGet(d, "timestamp");
      if (!pyTruthy(t)) continue;
      ts = parseTs(t);
    } catch (e) {
      if (e instanceof Skip || (e instanceof PyError && e.name === "AttributeError")) continue;
      throw e;
    }
    if (!skippedCurrent) {
      skippedCurrent = true;
      if (now - ts <= NOW_WINDOW) continue;
    }
    return ts;
  }
  return undefined;
}

function statePath(sid: string, env: Readonly<Record<string, string | undefined>>): string {
  const base = env.XDG_STATE_HOME || pathJoin(expanduser("~", env), ".local", "state");
  return pathJoin(base, "claude-day-gap", sid.replace(/[^A-Za-z0-9_-]/gu, "_"));
}

/** Unicode の 10 進数字を ASCII に (Python の float() は ١٢٣ なども数字として読む) */
function asciiDigits(s: string): string {
  return s.replace(/\p{Nd}/gu, (ch) => {
    let cp = ch.codePointAt(0)!;
    let k = 0;
    while (/^\p{Nd}$/u.test(String.fromCodePoint(cp - 1))) {
      cp--;
      k++;
    }
    return String(k % 10);
  });
}

/** 状態ファイルの時刻。読めない・範囲外 (途中で切れた書き込みが 1970 年に読める等) は undefined */
function readState(path: string, now: number): number | undefined {
  let value: number | undefined;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(fsEncode(path)));
    value = pyFloat(asciiDigits(text));
  } catch {
    return undefined;
  }
  if (value === undefined) return undefined;
  return MIN_VALID_TS <= value && value <= now + FUTURE_SLACK ? value : undefined;
}

/** os.stat(p).st_mtime (秒 + ナノ秒 * 1e-9 の float) */
function mtime(p: Buffer): number {
  const st = statSync(p, { bigint: true });
  return Number(st.mtimeNs / 1_000_000_000n) + Number(st.mtimeNs % 1_000_000_000n) * 1e-9;
}

/** tmp に書いて置き換える (読む側が書きかけを見ない)。90 日以上触られていない他の状態ファイルも消す。OSError は黙る */
function writeState(path: string, now: number): void {
  try {
    const directory = dirname(path);
    mkdirSync(fsEncode(directory), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(fsEncode(tmp), pyFloatRepr(now));
    renameSync(fsEncode(tmp), fsEncode(path));
    const dir = fsEncode(directory);
    for (const name of readdirSync(dir, { encoding: "buffer" })) {
      const other = Buffer.concat([dir, Buffer.from(directory === "" || directory.endsWith("/") ? "" : "/"), name]);
      if (now - mtime(other) > PRUNE_SECONDS) unlinkSync(other);
    }
  } catch {
    // 状態ファイルが書けなくても注意は出す
  }
}

/** Python の float の a // b (b > 0) */
function pyFloorDiv(a: number, b: number): number {
  const mod = a % b;
  let div = (a - mod) / b;
  if (mod && b < 0 !== mod < 0) div -= 1;
  let floordiv = Math.floor(div);
  if (div - floordiv > 0.5) floordiv += 1;
  return floordiv;
}

/** datetime.now(timezone.utc).timestamp(): µs の刻みの秒 */
function nowSeconds(): number {
  return Math.floor((performance.timeOrigin + performance.now()) * 1000) / 1e6;
}

export const dayGapReminder: Handler = async (ctx) => {
  let gap: number;
  try {
    const data = await readPyPayload(ctx);
    if (data === undefined) return 0;
    if (!isDict(data)) return 0;
    if (pyMatch(NOT_HUMAN_PROMPT, promptText(data.get("prompt")))) return 0;
    if (!data.has("session_id")) return 0;
    const sid = data.get("session_id")!;
    if (!pyTruthy(sid)) return 0;
    const now = nowSeconds();
    // re.sub は str でない sid で TypeError
    if (typeof sid !== "string") return 0;
    const path = statePath(sid, ctx.env);
    let prev = readState(path, now);
    if (prev === undefined || now - prev >= GAP_SECONDS) {
      // 状態ファイルはホストごとで、別ホストで進んだ分を知らない。出す前に transcript で裏を取り、新しい方を採る。
      // 状態ファイルが無い・書けない場合もここを通る。transcript_path が無ければ KeyError で main まで抜ける
      if (!data.has("transcript_path")) return 0;
      const scanned = scanTranscript(data.get("transcript_path")!, now);
      if (scanned !== undefined && (prev === undefined || scanned > prev)) prev = scanned;
    }
    writeState(path, now);
    if (prev === undefined) return 0;
    gap = now - prev;
  } catch {
    return 0;
  }
  if (gap >= GAP_SECONDS) {
    const days = pyFloorDiv(gap, GAP_SECONDS);
    ctx.out(
      `[day-gap] 直前のユーザー発言から ${days} 日以上空いている (再開扱い)。` +
        "最初の報告の前に `retro-metrics` を流して `behind` と開始後の変更を読み、" +
        "保留項目は「変化なし」に畳まず全文出す。" +
        (gap >= STALL_SECONDS
          ? "2 週間以上止まった作業なので、このセッションで続けず、範囲を issue / kaneo に書き直して新しいセッションで始める案を推奨にする (USER.md)。"
          : "") +
        "\n",
    );
  }
  return 0;
};
