// UserPromptSubmit で 1 ターンずつ数え、statusline が読む /tmp/claude-session-<id>-turns に書く
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { userPromptSubmit } from "../../lib/payload.ts";
import { run } from "../../lib/run.ts";
import { Sandbox } from "../../lib/sandbox.ts";
import { hookCommand } from "../../lib/targets.ts";

let sb: Sandbox;
beforeEach(() => {
  sb = new Sandbox();
});
afterEach(() => sb.dispose());

// 書き先は /tmp 決め打ち (TMPDIR ではない)。statusline の他のキャッシュと同じ規約
const counterPath = (sid: string) => `/tmp/claude-session-${sid}-turns`;

// uuid を名前に持つものは、動いている本物のセッションや並走する別のテストが書く。こちらの入力には uuid が無いので数えない
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
/**
 * /tmp の claude-session-*turns* (uuid の名前を除く) の名前と mtime。消さずに見るだけ。
 * turns に絞るのは、statusline のテストが同じ接頭辞の別のキャッシュを並走して書くため
 */
function tmpSessionEntries(): Map<string, number> {
  const m = new Map<string, number>();
  for (const name of readdirSync("/tmp")) {
    if (!name.startsWith("claude-session-") || !name.includes("turns") || UUID.test(name)) continue;
    try {
      m.set(name, statSync(`/tmp/${name}`).mtimeMs);
    } catch {
      // 見ている間に消えた
    }
  }
  return m;
}
/** before の後に増えたか書き換わったもの */
const touchedSince = (before: Map<string, number>): string[] =>
  [...tmpSessionEntries()].filter(([name, mtime]) => before.get(name) !== mtime).map(([name]) => name);

describe("turn-counter", () => {
  test("初回は 1 を書き、呼ぶたびに 1 ずつ増える", async () => {
    const p = userPromptSubmit("hi");
    sb.cleanupLater(counterPath(p.session_id));
    for (const want of ["1", "2", "3"]) {
      const r = await run(sb, hookCommand(sb, "turn-counter"), { stdin: p });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toBe("");
      expect(readFileSync(counterPath(p.session_id), "utf8")).toBe(want);
    }
  });

  test("壊れた値が入っていたら 0 から数え直す", async () => {
    const p = userPromptSubmit("hi");
    sb.cleanupLater(counterPath(p.session_id));
    writeFileSync(counterPath(p.session_id), "abc");
    await run(sb, hookCommand(sb, "turn-counter"), { stdin: p });
    expect(readFileSync(counterPath(p.session_id), "utf8")).toBe("1");
  });

  test.each([
    ["空の stdin", ""],
    ["JSON でない", "not json"],
    ["session_id が無い", JSON.stringify({ hook_event_name: "UserPromptSubmit" })],
  ])("%s なら何も書かず exit 0", async (_label, stdin) => {
    // unknown / null / 空の id などどの名前に書いても見えるよう、/tmp の claude-session-*turns* を前後で比べる (他人のファイルは消さない)
    const before = tmpSessionEntries();
    const r = await run(sb, hookCommand(sb, "turn-counter"), { stdin });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    const touched = touchedSince(before);
    expect(touched).toEqual([]);
  });
});
