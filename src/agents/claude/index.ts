// Claude Code の hook と statusline。
import type { Agent } from "../types.ts";
import { HOOKS } from "./hooks/index.ts";
import { statusline } from "./statusline/index.ts";

export const claude: Agent = { hooks: HOOKS, statusline };
