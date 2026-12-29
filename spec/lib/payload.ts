// hook に流す payload。Claude Code が送る形のうち、テストで要る項目だけを持つ。
// 置き換えた Bun 版はこの形を型として受けるので、項目を足すときはここに足す。
import { randomUUID } from "node:crypto";

export type HookEventName =
  | "ConfigChange" | "CwdChanged" | "Elicitation" | "ElicitationResult" | "FileChanged" | "InstructionsLoaded"
  | "Notification" | "PermissionDenied" | "PostCompact" | "PostToolBatch" | "PostToolUse" | "PostToolUseFailure"
  | "PreCompact" | "PreToolUse" | "SessionEnd" | "SessionStart" | "Setup" | "Stop" | "StopFailure"
  | "SubagentStart" | "SubagentStop" | "TaskCompleted" | "TaskCreated" | "TeammateIdle"
  | "UserPromptExpansion" | "UserPromptSubmit" | "WorktreeCreate" | "WorktreeRemove";

export type CommonPayload = {
  session_id: string;
  transcript_path: string;
  cwd: string;
  hook_event_name: HookEventName;
  [key: string]: unknown;
};

/** Claude Code と同じ uuid 形の session id */
export const newSessionId = (): string => randomUUID();

export function payload(event: HookEventName, fields: Partial<CommonPayload> = {}): CommonPayload {
  const session_id = fields.session_id ?? newSessionId();
  return {
    session_id,
    transcript_path: `/nonexistent/${session_id}.jsonl`,
    cwd: "/nonexistent",
    hook_event_name: event,
    ...fields,
  };
}

export const sessionStart = (source: "startup" | "resume" | "clear" | "compact", fields: Partial<CommonPayload> = {}) =>
  payload("SessionStart", { source, ...fields });

export const userPromptSubmit = (prompt: string, fields: Partial<CommonPayload> = {}) =>
  payload("UserPromptSubmit", { prompt, ...fields });

export const preToolUseBash = (command: string, fields: Partial<CommonPayload> = {}) =>
  payload("PreToolUse", { tool_name: "Bash", tool_input: { command }, tool_use_id: `toolu_${randomUUID()}`, ...fields });
