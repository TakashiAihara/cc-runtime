// herdr-agent-state-gated: herdr 管理の ~/.claude/hooks/herdr-agent-state.sh に、Claude の session (uuid の id) のときだけ委譲する。
// Devin が取り込んだ hook (slug の id) から委譲すると、pane の報告を devin-herdr と取り合う。
// 本体の代わりに、受けた引数と stdin を記録する偽物を置く。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { newSessionId } from "../../lib/payload.ts";
import { run } from "../../lib/run.ts";
import { Sandbox } from "../../lib/sandbox.ts";
import { bunOnly, hookCommand } from "../../lib/targets.ts";

let sb: Sandbox;
beforeEach(() => {
  sb = new Sandbox();
  sb.stub("delegate-probe");
  // 本体は herdr が上書きする場所に居て、bash で読まれる (実行 bit は要らない)
  sb.write("home/.claude/hooks/herdr-agent-state.sh", 'exec delegate-probe "$@"\n');
});
afterEach(() => sb.dispose());

const gated = (stdin: string, ...args: string[]) => run(sb, hookCommand(sb, "herdr-agent-state-gated", ...args), { stdin });
const delegated = () => sb.calls("delegate-probe");

async function expectCleanExit(stdin: string, ...args: string[]) {
  const r = await gated(stdin, ...args);
  // 委譲しない側の pin が「落ちて本体に届かなかった」で通らないように、静かに 0 で抜けることも見る
  expect(r.exitCode).toBe(0);
  expect(r.stderr).toBe("");
  return r;
}

describe("herdr-agent-state-gated: 委譲する", () => {
  test("uuid の id なら引数と payload をそのまま本体に渡す", async () => {
    const stdin = JSON.stringify({ session_id: newSessionId(), source: "startup" });
    await expectCleanExit(stdin, "session");
    expect(delegated().map((c) => [c.argv, c.stdin])).toEqual([[["session"], stdin]]);
  });

  test("payload はバイト列のまま流す (末尾の改行も落とさない)", async () => {
    const stdin = `${JSON.stringify({ session_id: newSessionId(), note: "あ\tい" })}\n\n`;
    await expectCleanExit(stdin, "session");
    expect(delegated()[0]!.stdin).toBe(stdin);
  });

  test("引数は個数と空白を保って渡す", async () => {
    await expectCleanExit(JSON.stringify({ session_id: newSessionId() }), "session", "extra arg", "");
    expect(delegated()[0]!.argv).toEqual(["session", "extra arg", ""]);
  });

  test("引数が無くても委譲する", async () => {
    await expectCleanExit(JSON.stringify({ session_id: newSessionId() }));
    expect(delegated()[0]!.argv).toEqual([]);
  });

  test("大文字の uuid でも委譲する", async () => {
    await expectCleanExit(JSON.stringify({ session_id: newSessionId().toUpperCase() }), "session");
    expect(delegated()).toHaveLength(1);
  });
});

describe("herdr-agent-state-gated: 委譲しない", () => {
  const sid = newSessionId();
  test.each([
    ["Devin の slug の id", JSON.stringify({ session_id: "dedicated-mascara", source: "startup" }), "session"],
    ["slug の id で release", JSON.stringify({ session_id: "dedicated-mascara" }), "release"],
    ["uuid に空白が混ざった id", JSON.stringify({ session_id: `${sid} extra` }), "session"],
    ["uuid に改行が混ざった id", JSON.stringify({ session_id: `${sid}\n` }), "session"],
    ["session_id が文字列でない", JSON.stringify({ session_id: 12345 }), "session"],
    ["session_id が無い", JSON.stringify({ source: "startup" }), "session"],
    ["壊れた JSON", "not json", "session"],
    ["空の stdin", "", "session"],
  ])("%s", async (_label, stdin, arg) => {
    const r = await expectCleanExit(stdin, arg);
    expect(r.stdout).toBe("");
    expect(delegated()).toHaveLength(0);
  });

  test("本体が無い機械では何も出さず exit 0", async () => {
    const bare = new Sandbox();
    try {
      bare.stub("delegate-probe");
      const r = await run(bare, hookCommand(bare, "herdr-agent-state-gated", "session"), {
        stdin: JSON.stringify({ session_id: newSessionId() }),
      });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe("");
      expect(bare.calls("delegate-probe")).toHaveLength(0);
    } finally {
      bare.dispose();
    }
  });
});

// shell 版は "$HOME/..." のまま辿るので cwd のものを走らせる
bunOnly("HOME が相対パスなら、cwd の .claude/hooks/herdr-agent-state.sh を走らせない", async () => {
  const marker = sb.path("cwd-hook-ran");
  sb.write("work/rel/.claude/hooks/herdr-agent-state.sh", `echo ran > ${JSON.stringify(marker)}\n`);
  const r = await run(sb, hookCommand(sb, "herdr-agent-state-gated"), {
    stdin: JSON.stringify({ session_id: newSessionId() }),
    cwd: sb.path("work"),
    env: { HOME: "rel" },
  });
  expect([r.exitCode, r.stderr]).toEqual([0, ""]);
  expect(existsSync(marker)).toBe(false);
});
