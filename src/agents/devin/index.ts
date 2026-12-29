// Devin CLI の hook。statusline は無い (Devin の使用量は Claude Code の statusline が出す)。
import type { Agent } from "../types.ts";
import { HOOKS } from "./hooks/index.ts";

export const devin: Agent = { hooks: HOOKS };
