// UserPromptSubmit: user の turn を数える (statusline が表示する)。
// statusline は描画のたびに呼ばれ turn の区切りが分からないので、1 prompt に 1 回だけ来るこの hook で数える。
// 数は /tmp/claude-session-<session_id>-turns に整数で置く。
import { readText, writeAtomic } from "../../../core/fsx.ts";
import type { Handler } from "../../../core/io.ts";
import { parseJson, str } from "../../../core/payload.ts";
import { sessionFile } from "../paths.ts";

export const turnCounter: Handler = async (ctx) => {
  const sessionId = str(parseJson(await ctx.stdin()), "session_id");
  if (sessionId === undefined) return 0;
  const counter = sessionFile(sessionId, "turns");
  const prev = (readText(counter) ?? "").trim();
  const n = /^[0-9]+$/.test(prev) ? Number(prev) : 0;
  try {
    writeAtomic(counter, String(n + 1));
  } catch {
    // 書けなくても prompt は止めない
  }
  return 0;
};
