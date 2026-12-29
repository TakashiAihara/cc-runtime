// Python で書かれた PreToolUse の関門 (claude-config の hook-scripts/block-*.py) を外から叩くテストの小道具。
// どの関門も json.load(sys.stdin) で読み、読めなければ exit 2、思わぬ型では Python の例外 (traceback と exit 1) で終わる。
import { expect } from "bun:test";
import { writeFileSync } from "node:fs";
import { type RunOptions, type RunResult, run } from "./run.ts";
import { type Sandbox, shq } from "./sandbox.ts";
import { type HookName, hookCommand } from "./targets.ts";

/** 読めない入力で止めるときの文言 (どの関門も同じ) */
export const PARSE_DENIAL = "BLOCKED: hook input could not be parsed; refusing to guess.\n";
/** payload が object でないときの文言 (isinstance(payload, dict) を見る関門だけ) */
export const NOT_OBJECT_DENIAL = "BLOCKED: hook input is not a JSON object; refusing to guess.\n";

/** Bash の PreToolUse の payload (要る項目だけ)。command は文字列以外も渡せる (型の誤りを見るテスト用) */
export const bash = (command: unknown, extra: Record<string, unknown> = {}) => ({
  tool_name: "Bash",
  tool_input: { command, ...extra },
});

/** 関門を 1 回叩く */
export const gate = (sb: Sandbox, name: HookName, stdin: string | object, opts: RunOptions = {}) =>
  run(sb, hookCommand(sb, name), { stdin, ...opts });

/** stdin にバイト列 (壊れた UTF-8 など) を流して叩く。run の stdin は文字列しか取らないので、ファイルから流す */
export function gateBytes(sb: Sandbox, name: HookName, bytes: Uint8Array, opts: RunOptions = {}): Promise<RunResult> {
  const file = sb.path("stdin.bin");
  writeFileSync(file, bytes);
  return run(sb, ["/bin/sh", "-c", `exec "$@" < ${shq(file)}`, "sh", ...hookCommand(sb, name)], opts);
}

/** Python が落ちたときと同じ終わり方か: exit 1、stdout は空、stderr は traceback で最後の行が last */
export function expectPyCrash(r: RunResult, last: string): void {
  expect(r.exitCode).toBe(1);
  expect(r.stdout).toBe("");
  expect(r.stderr.startsWith("Traceback (most recent call last):\n")).toBe(true);
  expect(r.stderr.endsWith(`\n${last}\n`)).toBe(true);
}

/** 止めたか (exit 2、stdout は空、stderr は firstLine で始まる) */
export function expectBlocked(r: RunResult, firstLine: string): void {
  expect({ exit: r.exitCode, stdout: r.stdout, head: r.stderr.split("\n")[0] }).toEqual({ exit: 2, stdout: "", head: firstLine });
}

/** 通したか (exit 0、stdout も stderr も空) */
export function expectAllowed(r: RunResult): void {
  expect({ exit: r.exitCode, stdout: r.stdout, stderr: r.stderr }).toEqual({ exit: 0, stdout: "", stderr: "" });
}

/** 入れ子が n 段の配列 (3.12.13 の json は payload 全体で 9998 段から RecursionError) */
export const nested = (n: number, inner = "") => `${"[".repeat(n)}${inner}${"]".repeat(n)}`;
