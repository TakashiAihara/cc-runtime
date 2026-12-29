// devin-memory-inject のテストの道具。repo (.git/config の origin) と 2 つの index の置き場を箱の中に作り、
// hook の stdout (hookSpecificOutput) を読む
import { expect } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Sandbox } from "../../lib/sandbox.ts";

export type Layout = {
  /** DEVIN_MEMORY_INJECT_CLAUDE_ROOT (memory clone の根。index は <root>/memory/<repo>/MEMORY.md) */
  claudeRoot: string;
  /** DEVIN_MEMORY_INJECT_DEVIN_ROOT (claude-config の根。index は <root>/devin/memories/MEMORY.md) */
  devinRoot: string;
  /** widget-one の Claude 側の index */
  claudeIndex: string;
  /** Devin 側の index */
  devinIndex: string;
  /** origin を持つ repo の根 */
  repo: string;
  /** hook を起こす cwd (repo のサブディレクトリ) */
  sub: string;
};

export function layout(sb: Sandbox): Layout {
  const claudeRoot = sb.path("claude");
  const devinRoot = sb.path("devinroot");
  const repo = sb.path("work", "repo");
  const l = {
    claudeRoot,
    devinRoot,
    claudeIndex: claudeIndexFor(claudeRoot, "widget-one"),
    devinIndex: join(devinRoot, "devin", "memories", "MEMORY.md"),
    repo,
    sub: join(repo, "pkg", "deep"),
  };
  for (const d of [l.sub, join(repo, ".git"), dirname(l.claudeIndex), dirname(l.devinIndex)]) mkdirSync(d, { recursive: true });
  setOrigin(l, "https://github.com/acme/widget-one.git");
  return l;
}

export function claudeIndexFor(claudeRoot: string, repo: string): string {
  return join(claudeRoot, "memory", repo, "MEMORY.md");
}

/** .git/config を origin の url だけ変えて書く。url が null なら origin の節を持たない */
export function setOrigin(l: Layout, url: string | null): void {
  const origin =
    url === null ? "" : `[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n`;
  writeFileSync(join(l.repo, ".git", "config"), `[core]\n\tbare = false\n${origin}`);
}

/** ファイルを親 dir ごと書く */
export function put(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

export type HookOutput = { hookEventName: string; additionalContext: string };

/** stdout は hookSpecificOutput を持つ JSON 1 つ (末尾の改行のみ許す) */
export function parseOutput(stdout: string): HookOutput {
  expect(stdout.endsWith("\n")).toBe(true);
  expect(stdout.trimEnd().split("\n")).toHaveLength(1);
  const o = JSON.parse(stdout) as { hookSpecificOutput?: HookOutput };
  expect(Object.keys(o)).toEqual(["hookSpecificOutput"]);
  const h = o.hookSpecificOutput;
  if (!h) throw new Error(`hookSpecificOutput が無い: ${stdout}`);
  expect(Object.keys(h).sort()).toEqual(["additionalContext", "hookEventName"]);
  return h;
}

/** n 行の index (各行 = 頭 + 埋め草) */
export function lines(n: number, line: (i: number) => string): string {
  return Array.from({ length: n }, (_, k) => `${line(k + 1)}\n`).join("");
}
