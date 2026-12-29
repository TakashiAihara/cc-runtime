// 主体 (Claude Code・Devin など、hook を呼ぶ側の道具) ごとの入口の型。
// 主体に依らない部分は src/core/、主体ごとの実装は src/agents/<主体>/ に置く。
import type { Handler } from "../core/io.ts";

export type Agent = {
  /** `cc-runtime <主体> hook <name>` で呼ぶ hook */
  readonly hooks: Readonly<Record<string, Handler>>;
  /** `cc-runtime <主体> statusline` で呼ぶ statusline。無い主体もある */
  readonly statusline?: Handler;
};
