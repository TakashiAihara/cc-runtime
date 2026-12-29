// テストが叩く先。テストは「どの hook か」だけを名前で言い、実体 (Bun 版か、今の shell か) はここで決める。
// CC_IMPL=bun (既定) は cc-runtime を叩く。CC_RUNTIME_BIN があればそのバイナリ、無ければ `bun src/cli.ts`。
// CC_IMPL=shell は claude-config の hook-scripts/ と statusline-command.sh を叩く (CLAUDE_CONFIG_REPO が要る)。
// テストは claude-config で shell に対して書いたもの。shell で通ったテストが Bun 版の合格条件になる。
import { test } from "bun:test";
import { join } from "node:path";
import { AGENTS } from "../../src/agents/index.ts";
import { HOOKS } from "../../src/agents/claude/hooks/index.ts";
import { REPO, ROOT } from "./repo.ts";
import type { Sandbox } from "./sandbox.ts";

export type Impl = "shell" | "bun";

function readImpl(): Impl {
  const v = process.env.CC_IMPL;
  if (v === undefined || v === "" || v === "bun") return "bun";
  if (v === "shell") return "shell";
  // typo で静かに shell を叩くと、Bun 版を確かめたつもりで shell を確かめてしまう
  throw new Error(`CC_IMPL は shell か bun: ${JSON.stringify(v)}`);
}
export const IMPL: Impl = readImpl();

/**
 * 今の shell 実装の中身 (jq や flock(2) を使うこと、--run で自分を呼び直すこと、ロックファイルの場所など) に
 * 結びついたテスト。外から見える約束ではないので、Bun 版では流さない。
 * 置き換えの合格条件は、これ以外のテスト。
 * もう 1 つは、Bun 版が意図して先に変えた振る舞いの、shell 版に残る古い形 (対になる bunOnly の隣に、いつ消すかを書く)。
 */
export const shellOnly = test.skipIf(IMPL !== "shell");

/**
 * Bun 版にしか無い入口 (statusline の `__bg` など、shell 版では subshell だったもの) のテスト。
 * shell 版には対応するものが無いので、CC_IMPL=shell では流さない
 */
export const bunOnly = test.skipIf(IMPL !== "bun");

/** hook-scripts/ のうち、ここで叩く対象 (名前 → shell 版のファイル名) */
const SHELL_HOOKS = {
  "collect-send": "collect-send.sh",
  "ccx-collect": "ccx-collect.sh",
  "hook-run": "hook-run",
  "turn-counter": "turn-counter.sh",
  "session-tmpdir": "session-tmpdir.sh",
  "requested-by": "requested-by.sh",
  "herdr-agent-state-gated": "herdr-agent-state-gated.sh",
  "herdr-stopped-token": "herdr-stopped-token.sh",
  "herdr-workspace-sid-label": "herdr-workspace-sid-label.sh",
  "stopped-marker-clear": "stopped-marker-clear.sh",
  "ensure-memory-symlink": "ensure-memory-symlink.sh",
  "session-marker-migrate": "session-marker-migrate.sh",
  "claude-config-behind": "claude-config-behind.sh",
  "precompact-retro-fork": "precompact-retro-fork.sh",
  // Python の hook (claude-config の hook-scripts/*.py)
  "block-background-output-truncation": "block-background-output-truncation.py",
  "block-claude-config-hardcoded-path": "block-claude-config-hardcoded-path.py",
  "block-destructive-rm": "block-destructive-rm.py",
  "block-git-worktree": "block-git-worktree.py",
  "block-hand-rolled-port-kill": "block-hand-rolled-port-kill.py",
  "block-infisical-read": "block-infisical-read.py",
  "block-pipe-exit-misread": "block-pipe-exit-misread.py",
  "block-pr-ready-without-milestone": "block-pr-ready-without-milestone.py",
  "block-python-heredoc-replace": "block-python-heredoc-replace.py",
  "block-redundant-cd": "block-redundant-cd.py",
  "block-scratchpad-hardcoded-path": "block-scratchpad-hardcoded-path.py",
  "dangerous-command-guard": "dangerous-command-guard.py",
  "day-gap-reminder": "day-gap-reminder.py",
  "kaneo-attach-nudge": "kaneo-attach-nudge.py",
  "numbering-reminder": "numbering-reminder.py",
  "redact-post-tool-use": "redact-post-tool-use.py",
  "redact-pre-tool-use": "redact-pre-tool-use.py",
  "stop-continuation-guard": "stop-continuation-guard.py",
  "warn-repo-outside-attached-task": "warn-repo-outside-attached-task.py",
  "event:ConfigChange": "ConfigChange.sh",
  "event:CwdChanged": "CwdChanged.sh",
  "event:Elicitation": "Elicitation.sh",
  "event:ElicitationResult": "ElicitationResult.sh",
  "event:FileChanged": "FileChanged.sh",
  "event:InstructionsLoaded": "InstructionsLoaded.sh",
  "event:Notification": "Notification.sh",
  "event:PermissionDenied": "PermissionDenied.sh",
  "event:PostCompact": "PostCompact.sh",
  "event:PostToolBatch": "PostToolBatch.sh",
  "event:PostToolUse": "PostToolUse.sh",
  "event:PostToolUseFailure": "PostToolUseFailure.sh",
  "event:PreCompact": "PreCompact.sh",
  "event:PreToolUse": "PreToolUse.sh",
  "event:SessionEnd": "SessionEnd.sh",
  "event:SessionStart": "SessionStart.sh",
  "event:Setup": "Setup.sh",
  "event:Stop": "Stop.sh",
  "event:StopFailure": "StopFailure.sh",
  "event:SubagentStart": "SubagentStart.sh",
  "event:SubagentStop": "SubagentStop.sh",
  "event:TaskCompleted": "TaskCompleted.sh",
  "event:TaskCreated": "TaskCreated.sh",
  "event:TeammateIdle": "TeammateIdle.sh",
  "event:UserPromptExpansion": "UserPromptExpansion.sh",
  "event:UserPromptSubmit": "UserPromptSubmit.sh",
  "event:WorktreeCreate": "WorktreeCreate.sh",
  "event:WorktreeRemove": "WorktreeRemove.sh",
} as const;

export type HookName = keyof typeof SHELL_HOOKS;

/** hook-scripts の event 名 (各 event の入口になっている stub) の一覧 */
export const EVENT_HOOKS = Object.keys(SHELL_HOOKS)
  .filter((k) => k.startsWith("event:"))
  .map((k) => k.slice("event:".length));

/**
 * hook を叩く argv。本番と同じく ~/.claude/hook-scripts/ 越しのパスにする
 * (script は $HOME/.claude/hook-scripts/... や readlink -f "$0" で隣の道具を探す)
 */
export function hookCommand(sb: Sandbox, name: HookName, ...args: string[]): string[] {
  if (IMPL === "bun") {
    if (!(name in HOOKS)) throw new Error(`Bun 版の ${name} はまだ無い`);
    return [...runtimeCommand(), "hook", name, ...args];
  }
  return [join(sb.home, ".claude", "hook-scripts", SHELL_HOOKS[name]), ...args];
}

/** cc-runtime の起動の仕方。箱の PATH には bun が無いので、どちらも絶対パスにする */
export function runtimeCommand(): string[] {
  const bin = process.env.CC_RUNTIME_BIN;
  if (bin) return [bin];
  return [process.execPath, join(ROOT, "src", "cli.ts")];
}

/** Bun 版で、その hook の名前がもうあるか (テストを流す範囲を決めるのに使う) */
export function bunHas(name: HookName): boolean {
  return name in HOOKS;
}

/** statusline の argv (settings.json の statusLine.command と同じ ~/.claude/statusline-command.sh) */
export function statuslineCommand(sb: Sandbox): string[] {
  if (IMPL === "bun") return [...runtimeCommand(), "statusline"];
  return [join(sb.home, ".claude", "statusline-command.sh")];
}

/** 名前 → shell 版のファイル名 (hook-scripts/ の中)。settings.json の配線と突き合わせるテストが読む */
export const SHELL_HOOK_FILES: Readonly<Record<HookName, string>> = SHELL_HOOKS;

/**
 * Devin CLI の hook (名前 → shell 版の場所、claude-config の中の相対パス)。
 * Bun 版では `cc-runtime devin hook <名前>` で呼ぶ。名前は Devin の分の中の名前なので devin- を付けない。
 * 今の実装は Python なので、shell 版は本番と同じく `python3 <path>` で呼ぶ (Devin の設定で使っている形)。
 */
const SHELL_DEVIN_HOOKS = {
  herdr: "bin/devin-herdr",
  "session-marker": "bin/devin-session-marker",
  "memory-inject": "bin/devin-memory-inject",
  "done-guard": "bin/devin-done-guard",
  guard: "devin/hooks/guard.py",
} as const;

export type DevinHookName = keyof typeof SHELL_DEVIN_HOOKS;

/** Devin の hook を叩く argv。shell 版は claude-config の checkout の script を python3 で呼ぶ */
export function devinHookCommand(name: DevinHookName, ...args: string[]): string[] {
  if (IMPL === "bun") {
    if (!bunHasDevin(name)) throw new Error(`Bun 版の devin ${name} はまだ無い`);
    return [...runtimeCommand(), "devin", "hook", name, ...args];
  }
  return ["python3", join(REPO, SHELL_DEVIN_HOOKS[name]), ...args];
}

/** Devin の hook の shell 版の場所 (claude-config の中の絶対パス)。script の隣を見るテストが読む */
export function devinHookPath(name: DevinHookName): string {
  return join(REPO, SHELL_DEVIN_HOOKS[name]);
}

/** Bun 版に Devin の hook がもうあるか (テストを流す範囲を決めるのに使う) */
export function bunHasDevin(name: string): boolean {
  const devin = AGENTS.devin;
  return devin !== undefined && name in devin.hooks;
}

/** Devin の hook の名前の一覧 */
export const DEVIN_HOOKS = Object.keys(SHELL_DEVIN_HOOKS) as DevinHookName[];
