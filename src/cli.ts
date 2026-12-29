#!/usr/bin/env bun
// cc-runtime: Claude Code などの hooks と statusline を 1 本にしたもの。
//   cc-runtime <agent> hook <name> [args...]   その主体の hook (agent は src/agents/index.ts の名前)
//   cc-runtime <agent> statusline              その主体の statusline
//   cc-runtime hook <name> [args...]           claude hook と同じ (settings.json の hooks から呼ぶ形)
//   cc-runtime statusline                      claude statusline と同じ (settings.json の statusLine.command)
//   cc-runtime [<agent>] hooks                 その主体の hook の名前を 1 行ずつ (主体を書かなければ claude)。
//                                              claude-config の入口 (hook-scripts/cc-runtime) が、このバイナリに任せてよい
//                                              hook かを決めるのに読む (知らない名前を任せると exit 1 で素通りになるので)
//   cc-runtime version
import { AGENTS, DEFAULT_AGENT } from "./agents/index.ts";
import type { Agent } from "./agents/types.ts";
import { processCtx } from "./core/io.ts";
import pkg from "../package.json" with { type: "json" };

const USAGE =
  `usage: cc-runtime [${Object.keys(AGENTS).join("|")}] hook <name> [args...] | ` +
  "[<agent>] statusline | [<agent>] hooks | version\n";

async function runAgent(agentName: string, agent: Agent, argv: readonly string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "hook": {
      const [name, ...args] = rest;
      const handler = name === undefined ? undefined : agent.hooks[name];
      if (handler === undefined) {
        // exit 1 は Claude Code でも Devin でも「止めない失敗」。知らない名前で作業を止めない
        process.stderr.write(`cc-runtime: unknown hook for ${agentName}: ${name ?? "(none)"}\n`);
        return 1;
      }
      return await handler(processCtx(args));
    }
    case "hooks":
      process.stdout.write(Object.keys(agent.hooks).sort().map((n) => `${n}\n`).join(""));
      return 0;
    case "statusline":
      if (agent.statusline === undefined) {
        process.stderr.write(`cc-runtime: ${agentName} has no statusline\n`);
        return 1;
      }
      return await agent.statusline(processCtx(rest));
    default:
      process.stderr.write(USAGE);
      return 1;
  }
}

async function main(argv: readonly string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === "version" || cmd === "--version") {
    process.stdout.write(`${pkg.version}\n`);
    return 0;
  }
  if (cmd !== undefined && Object.hasOwn(AGENTS, cmd)) {
    const agent = AGENTS[cmd];
    if (agent !== undefined) return await runAgent(cmd, agent, rest);
  }
  const fallback = AGENTS[DEFAULT_AGENT];
  if (fallback === undefined || (cmd !== "hook" && cmd !== "statusline" && cmd !== "hooks")) {
    process.stderr.write(USAGE);
    return 1;
  }
  return await runAgent(DEFAULT_AGENT, fallback, argv);
}

process.exitCode = await main(process.argv.slice(2));
