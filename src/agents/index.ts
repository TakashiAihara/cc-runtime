// 主体の一覧。`cc-runtime <主体> ...` の <主体> はここの名前。
import type { Agent } from "./types.ts";
import { claude } from "./claude/index.ts";
import { devin } from "./devin/index.ts";

export const AGENTS: Readonly<Record<string, Agent>> = { claude, devin };

/** 主体を書かない形 (`cc-runtime hook <name>` / `cc-runtime statusline`) で呼ぶ主体 */
export const DEFAULT_AGENT = "claude";
