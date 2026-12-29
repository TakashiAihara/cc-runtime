// Claude Code のセッション名を transcript から読む (claude-config の bin/claude-session-title と同じ規則)。
// 名前は `{"type":"custom-title","customTitle":"…"}` (/rename などで付けた名前) の最後の 1 つ、無ければ
// `{"type":"ai-title","aiTitle":"…"}` の最後の 1 つ。行頭がその 2 種の行だけを見る (会話の本文に同じ文字列があっても当てない)。
// 壊れた行は読み飛ばしてその前の正しい行を使う。制御文字は空白に潰し、前後の空白は落とす。空の名前は取らない。
import { readFileSync } from "node:fs";
import { pyStrip } from "../../core/text.ts";

const HEAD_RE = /^\{"type":"(custom-title|ai-title)"/;

/** 名前。取れなければ (ファイルが無い・名前の行が無い) undefined */
export function readSessionTitle(transcriptPath: string): string | undefined {
  if (transcriptPath === "") return undefined;
  let text: string;
  try {
    text = readFileSync(transcriptPath, "utf8");
  } catch {
    return undefined;
  }
  let custom: string | undefined;
  let ai: string | undefined;
  for (const line of text.split("\n")) {
    if (!HEAD_RE.test(line)) continue;
    let o: unknown;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o === null || typeof o !== "object" || Array.isArray(o)) continue;
    const rec = o as Record<string, unknown>;
    const pick = (key: string): string | undefined => {
      const v = rec[key];
      if (typeof v !== "string") return undefined;
      // 制御文字 (U+0000〜U+001F, U+007F) を空白にし、前後の空白 (半角だけ) を落とす
      const s = pyStrip(v.replace(/[\u0000-\u001f\u007f]/g, " "), " ");
      return s === "" ? undefined : s;
    };
    if (rec.type === "custom-title") custom = pick("customTitle") ?? custom;
    else if (rec.type === "ai-title") ai = pick("aiTitle") ?? ai;
  }
  return custom ?? ai;
}
