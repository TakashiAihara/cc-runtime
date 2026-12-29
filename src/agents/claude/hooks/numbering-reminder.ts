// UserPromptSubmit: 直前の応答で番号付きリストが 1 に戻っていたら、次のターンに 1 行で知らせる。
// claude-config の hook-scripts/numbering-reminder.py を移したもの。
//
// 規約 (global CLAUDE.md の「番号は 1 応答で 1 本の連番」) は 4 か所に書いてあるが、2026-09-22 に直近 14 日を数えると、
// 番号付きリストを含む応答 593 件のうち 186 件 (31%) で行頭の `1.` が 2 回以上出ていた。書き直させる Stop hook は
// トークンが増えるので最終手段とし、ここは次のターンで気づかせるだけにする。
//
// 見るのは直前のユーザー発言より後の assistant の text で、コードブロックの中と字下げした子項目は数えない。
// 注意を出すだけで何も止めないので、壊れた入力は黙って通す (Python 版は main 全体を except Exception で包んでいる。
// transcript の途中に dict でない JSON の行があると、そこで黙って抜けることも含めて同じにする)。
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { Handler } from "../../../core/io.ts";
import { fsEncode } from "../../../core/py-os.ts";
import { pyTryLoads } from "../../../core/py-json-loads.ts";
import { isDict, pyGet, type PyVal } from "../../../core/py-value.ts";
import { pyStrip, pyTruthy, splitLines } from "../../../core/text.ts";
import { pyCompile } from "./collect-pyregex.ts";
import { decodeUtf8Ignore, readPyPayload } from "./py-payload.ts";

const TAIL_BYTES = 4 * 1024 * 1024;

/** Python がここで例外を投げる (main の except Exception で黙って exit 0 になる) */
class Bail extends Error {}

/** Python の `for b in v` (v は `content or []` の後)。list は要素、str は文字、dict は key。それ以外は TypeError */
function iterate(v: PyVal): PyVal[] {
  if (Array.isArray(v)) return v;
  if (typeof v === "string") return Array.from(v);
  if (isDict(v)) return [...v.keys()];
  throw new Bail("not iterable");
}

/** "\n".join(xs) (str でない要素があれば TypeError) */
function joinStrs(xs: PyVal[]): string {
  if (!xs.every((x) => typeof x === "string")) throw new Bail("join of non-str");
  return (xs as string[]).join("\n");
}

/** 人の発言ならその本文、tool_result だけなら undefined (Python の None) */
function humanText(content: PyVal | undefined): string | undefined {
  if (typeof content === "string") return content;
  const blocks = content !== undefined && pyTruthy(content) ? iterate(content) : [];
  const parts: PyVal[] = [];
  for (const b of blocks) {
    if (isDict(b) && b.get("type") === "text") parts.push(pyGet(b, "text", ""));
  }
  return parts.length > 0 ? joinStrs(parts) : undefined;
}

/** transcript の末尾 TAIL_BYTES を bytes で読む (Python の open(path, "rb") → seek → read)。str 以外のパスは扱わない */
function readTail(path: PyVal, tail: number): Uint8Array {
  // Python の open は int を fd として開く (hook の fd 0〜2 は pipe で seek できず OSError)。それ以外の型は TypeError
  if (typeof path !== "string") throw new Bail("bad path");
  const fd = openSync(fsEncode(path), "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - tail);
    const chunks: Buffer[] = [];
    let pos = start;
    for (;;) {
      const buf = Buffer.alloc(1 << 20);
      const n = readSync(fd, buf, 0, buf.length, pos);
      if (n === 0) break;
      chunks.push(buf.subarray(0, n));
      pos += n;
    }
    return Buffer.concat(chunks);
  } finally {
    closeSync(fd);
  }
}

function lastTurnText(path: PyVal, prompt: PyVal): string {
  const lines = splitLines(decodeUtf8Ignore(readTail(path, TAIL_BYTES)));
  const texts: PyVal[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const d = pyTryLoads(lines[i]!);
    if (d === undefined) continue;
    const m = pyGet(d, "message");
    const msg = pyTruthy(m) ? m : new Map();
    const content = pyGet(msg, "content");
    const type = pyGet(d, "type");
    if (type === "user") {
      // tool_result も role=user で来る。人の発言に当たったら、そこがターンの頭。
      // hook の時点で今回のプロンプトが transcript に書かれていることがあるので、それは飛ばす
      const h = humanText(content);
      if (h === undefined) continue;
      if (texts.length === 0 && pyTruthy(prompt)) {
        if (typeof prompt !== "string") throw new Bail("prompt.strip");
        if (pyStrip(h) === pyStrip(prompt)) continue;
      }
      break;
    }
    if (type === "assistant") {
      const blocks = pyTruthy(content) ? iterate(content) : [];
      for (const b of blocks) {
        if (isDict(b) && b.get("type") === "text") texts.push(pyGet(b, "text", ""));
      }
    }
  }
  return joinStrs(texts.reverse());
}

const FENCE = pyCompile("```.*?```", "s");
const RESTART = pyCompile("(?m)^1\\. ");

function countRestarts(text: string): number {
  return [...text.replace(FENCE, "").matchAll(RESTART)].length;
}

export const numberingReminder: Handler = async (ctx) => {
  let n: number;
  try {
    const data = await readPyPayload(ctx);
    if (data === undefined) return 0;
    // data["transcript_path"] (dict でない・key が無いなら例外)
    if (!isDict(data) || !data.has("transcript_path")) return 0;
    const path = data.get("transcript_path")!;
    const prompt = pyGet(data, "prompt", "");
    n = countRestarts(lastTurnText(path, prompt));
  } catch {
    return 0;
  }
  if (n >= 2) {
    ctx.out(
      `[numbering] 直前の応答で行頭の \`1.\` が ${n} 回出ていた (番号が見出しごとに 1 に戻っている)。` +
        "今回の応答は 1 本の連番にする: 見出しの下でリストを始める前に直前の番号を見て +1 から書く。\n",
    );
  }
  return 0;
};
