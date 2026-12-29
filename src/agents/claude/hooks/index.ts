// hook の名前 → 実装。名前は claude-config の hook-scripts/ の名前 (拡張子なし) に揃える。
import type { Handler } from "../../../core/io.ts";
import { ccxCollect } from "./ccx-collect.ts";
import { collectSendHook } from "./collect-send.ts";
import { EVENT_HOOKS } from "./event-stubs.ts";
import { hookRun, hookRunSend } from "./hook-run.ts";
import { herdrAgentStateGated } from "./herdr-agent-state-gated.ts";
import { herdrStoppedToken } from "./herdr-stopped-token.ts";
import { herdrWorkspaceSidLabel } from "./herdr-workspace-sid-label.ts";
import { requestedBy } from "./requested-by.ts";
import { sessionTmpdir } from "./session-tmpdir.ts";
import { stoppedMarkerClear } from "./stopped-marker-clear.ts";
import { claudeConfigBehind } from "./claude-config-behind.ts";
import { ensureMemorySymlink } from "./ensure-memory-symlink.ts";
import { precompactRetroFork } from "./precompact-retro-fork.ts";
import { sessionMarkerMigrate } from "./session-marker-migrate.ts";
import { turnCounter } from "./turn-counter.ts";
// Python の hook (claude-config の hook-scripts/*.py)
import { blockBackgroundOutputTruncation } from "./block-background-output-truncation.ts";
import { blockClaudeConfigHardcodedPath } from "./block-claude-config-hardcoded-path.ts";
import { blockDestructiveRm } from "./block-destructive-rm.ts";
import { blockGitWorktree } from "./block-git-worktree.ts";
import { blockHandRolledPortKill } from "./block-hand-rolled-port-kill.ts";
import { blockInfisicalRead } from "./block-infisical-read.ts";
import { blockPipeExitMisread } from "./block-pipe-exit-misread.ts";
import { blockPrReadyWithoutMilestone } from "./block-pr-ready-without-milestone.ts";
import { blockPythonHeredocReplace } from "./block-python-heredoc-replace.ts";
import { blockRedundantCd } from "./block-redundant-cd.ts";
import { blockScratchpadHardcodedPath } from "./block-scratchpad-hardcoded-path.ts";
import { dangerousCommandGuard, dangerousCommandGuardJudge } from "./dangerous-command-guard.ts";
import { dayGapReminder } from "./day-gap-reminder.ts";
import { kaneoAttachNudge } from "./kaneo-attach-nudge.ts";
import { numberingReminder } from "./numbering-reminder.ts";
import { redactPostToolUse } from "./redact-post-tool-use.ts";
import { redactPreToolUse } from "./redact-pre-tool-use.ts";
import { stopContinuationGuard } from "./stop-continuation-guard.ts";
import { warnRepoOutsideAttachedTask } from "./warn-repo-outside-attached-task.ts";

export const HOOKS: Readonly<Record<string, Handler>> = {
  "turn-counter": turnCounter,
  "collect-send": collectSendHook,
  "ccx-collect": ccxCollect,
  "hook-run": hookRun,
  // hook-run が切り離して起こす送り手 (内部の口。settings.json からは呼ばない)
  "hook-run:send": hookRunSend,
  ...Object.fromEntries(Object.entries(EVENT_HOOKS).map(([name, h]) => [`event:${name}`, h])),
  "herdr-agent-state-gated": herdrAgentStateGated,
  "herdr-stopped-token": herdrStoppedToken,
  "herdr-workspace-sid-label": herdrWorkspaceSidLabel,
  "stopped-marker-clear": stoppedMarkerClear,
  "requested-by": requestedBy,
  "session-tmpdir": sessionTmpdir,
  "ensure-memory-symlink": ensureMemorySymlink,
  "session-marker-migrate": sessionMarkerMigrate,
  "claude-config-behind": claudeConfigBehind,
  "precompact-retro-fork": precompactRetroFork,
  // Python の hook (claude-config の hook-scripts/*.py)
  "block-background-output-truncation": blockBackgroundOutputTruncation,
  "block-claude-config-hardcoded-path": blockClaudeConfigHardcodedPath,
  "block-destructive-rm": blockDestructiveRm,
  "block-git-worktree": blockGitWorktree,
  "block-hand-rolled-port-kill": blockHandRolledPortKill,
  "block-infisical-read": blockInfisicalRead,
  "block-pipe-exit-misread": blockPipeExitMisread,
  "block-pr-ready-without-milestone": blockPrReadyWithoutMilestone,
  "block-python-heredoc-replace": blockPythonHeredocReplace,
  "block-redundant-cd": blockRedundantCd,
  "block-scratchpad-hardcoded-path": blockScratchpadHardcodedPath,
  "dangerous-command-guard": dangerousCommandGuard,
  // dangerous-command-guard が切り離して起こす判定側 (内部の口。settings.json からは呼ばない)
  "dangerous-command-guard:judge": dangerousCommandGuardJudge,
  "day-gap-reminder": dayGapReminder,
  "kaneo-attach-nudge": kaneoAttachNudge,
  "numbering-reminder": numberingReminder,
  "redact-post-tool-use": redactPostToolUse,
  "redact-pre-tool-use": redactPreToolUse,
  "stop-continuation-guard": stopContinuationGuard,
  "warn-repo-outside-attached-task": warnRepoOutsideAttachedTask,
};
