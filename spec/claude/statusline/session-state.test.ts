// L0 の印と role / label。ccx-agent に聞く分 (📌 📒 role label 💓) と、ファイルから決める分 (活動 / 🏁) を分けて見る
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Sandbox } from "../../lib/sandbox.ts";
import { Box } from "../../lib/statusline-helpers.ts";

let box: Box;
beforeEach(() => {
  box = new Box(new Sandbox());
});
afterEach(() => box.dispose());

const agent = (status: object) => box.sb.stub("ccx-agent", { stdout: JSON.stringify(status) });

describe("ccx-agent に聞く", () => {
  test("自分の session id で 1 描画 1 回だけ聞く", async () => {
    agent({ declared: {} });
    const i = box.input();
    await box.render(i);
    expect(box.sb.calls("ccx-agent").map((c) => c.argv)).toEqual([["status", "--session", i.session_id, "--json", "--timeout", "500ms"]]);
  });

  test.each([
    ["入っていない", undefined],
    ["exit 1 (agent が居ない)", { stdout: "", exit: 1 }],
    ["JSON でない", { stdout: "not json" }],
    ["空", { stdout: "" }],
  ])("%s なら L0 の最左に 🛰️✗、📌 は出さない", async (_l, spec) => {
    if (spec) box.sb.stub("ccx-agent", spec);
    const r = await box.render(box.input());
    expect(r.lines[0]).toStartWith("🛰️✗ ");
    expect(r.plain).not.toContain("📌");
  });

  test("答えられれば 🛰️✗ を出さない", async () => {
    agent({ declared: {} });
    const r = await box.render(box.input());
    expect(r.plain).not.toContain("🛰️✗");
  });

  test("metadata の pinned は 📌", async () => {
    agent({ declared: { metadata: { pinned: "1" } } });
    const r = await box.render(box.input());
    expect(r.lines[0]).toBe("❔ 📌 🔨");
  });

  test.each([
    ["manager", "🧭"],
    ["impl", "🔧"],
    ["research", "🔬"],
    ["review", "🧐"],
    ["ops", "🚒"],
    ["designer", "🎭designer"],
    // 照合は大文字小文字を区別する
    ["Impl", "🎭Impl"],
  ])("role %s は 📝 の行頭に %s", async (role, mark) => {
    agent({ declared: { role } });
    const r = await box.render(box.input({ session_name: "nm" }));
    expect(r.line("📝")).toBe(`📝 ${mark} nm`);
  });

  test("role の制御文字は空白に潰す (端末を乗っ取らせない)", async () => {
    agent({ declared: { role: "a\u001b[31mb" } });
    const r = await box.render(box.input({ session_name: "nm" }));
    expect(r.stdout).not.toContain("\u001b[31mb");
    expect(r.line("📝")).toBe("📝 🎭a [31mb nm");
  });

  test("label は 👉 で session name の後ろ。名前が無くても出す", async () => {
    agent({ declared: { label: "  fixing it  " } });
    expect((await box.render(box.input({ session_name: "nm" }))).line("📝")).toBe("📝 nm 👉 fixing it");
    expect((await box.render(box.input())).line("📝")).toBe("📝 👉 fixing it");
  });

  test("agent に聞けなければ role も label も出さない", async () => {
    box.sb.stub("ccx-agent", { exit: 1 });
    const r = await box.render(box.input({ session_name: "nm" }));
    expect(r.line("📝")).toBe("📝 nm");
  });

  test.each([
    ["3", { beatsSinceReal: 3 }, " 💓3"],
    ["0 も出す", { beatsSinceReal: 0 }, " 💓0"],
  ])("heartbeat %s", async (_l, heartbeat, want) => {
    agent({ declared: {}, heartbeat });
    const r = await box.render(box.input());
    expect(r.line("🆔")).toEndWith(want);
  });

  test.each([
    ["負", { beatsSinceReal: -1 }],
    ["数でない", { beatsSinceReal: "3" }],
    ["無い", undefined],
  ])("heartbeat が%sなら 💓 を出さない", async (_l, heartbeat) => {
    agent(heartbeat === undefined ? { declared: {} } : { declared: {}, heartbeat });
    const r = await box.render(box.input());
    expect(r.plain).not.toContain("💓");
  });
});

describe("📒 retro fork", () => {
  test("履歴を L0 の直後の専用の行に集計する", async () => {
    agent({ declared: { metadata: { "retro-fork-hist": "1:done 2:partial 3:failed 4:done" } } });
    const r = await box.render(box.input());
    expect(r.lines[1]).toBe("📒 retro fork 4回  ✓2 ⏳0 ✗1 ½1  · 最新 #4 ✓");
  });

  test("最新が走行中なら経過を添える", async () => {
    const t = new Date(Date.now() - 30_000).toISOString().replace(/\.\d+Z$/, "Z");
    agent({ declared: { metadata: { "retro-fork-hist": `1:done 2:started@${t}` } } });
    const r = await box.render(box.input());
    expect(r.lines[1]).toBe("📒 retro fork 2回  ✓1 ⏳1 ✗0 ½0  · 最新 #2 ⏳ <1m");
  });

  test("履歴に無い marker は L0 に 1 字の警告を出す", async () => {
    agent({ declared: { metadata: { "retro-fork": "failed" } } });
    const r = await box.render(box.input());
    expect(r.lines[0]).toBe("❔ 📒✗ 🔨");
    expect(r.plain).not.toContain("retro fork");
  });

  test("履歴と同じ状態の marker は L0 に出さない", async () => {
    agent({ declared: { metadata: { "retro-fork": "failed 2026-12-18T00:00:00Z compact#2", "retro-fork-hist": "1:done 2:failed" } } });
    const r = await box.render(box.input());
    expect(r.lines[0]).toBe("❔ 🔨");
    expect(r.lines[1]).toStartWith("📒 retro fork 2回");
  });
});

describe("活動とスコープ (~/.claude/sessions/<id>/ のファイル)", () => {
  const meta = (sid: string, stopped?: string, archived = false) => {
    const d = join(box.sb.home, ".claude", "sessions", sid);
    mkdirSync(join(d, "meta"), { recursive: true });
    if (stopped !== undefined) writeFileSync(join(d, "meta", "stopped"), stopped);
    if (archived) writeFileSync(join(d, "archived"), "");
  };

  test.each([
    ["working", "🏃"],
    ["user", "🤔"],
    ["unexpected", "🚨"],
    ["reported", "📭"],
    ["external", "✋"],
    ["unknown", "❔"],
    ["garbage", "❔"],
  ])("stopped=%s → %s", async (stopped, mark) => {
    agent({ declared: {} });
    const i = box.input();
    meta(i.session_id, stopped);
    const r = await box.render(i);
    expect(r.lines[0]).toBe(`${mark} 🔨`);
  });

  test("archived があれば活動の次に 🏁", async () => {
    agent({ declared: {} });
    const i = box.input();
    meta(i.session_id, "reported", true);
    const r = await box.render(i);
    expect(r.lines[0]).toBe("📭 🏁 🔨");
  });

  test("agent に聞けなくてもファイルから決める。並びは 🛰️✗ 活動 スコープ", async () => {
    const i = box.input();
    meta(i.session_id, "working", true);
    const r = await box.render(i);
    expect(r.lines[0]).toBe("🛰️✗ 🏃 🏁 🔨");
  });

  test("並びは 活動 スコープ 📌 📒 PR の進行状態", async () => {
    agent({ declared: { metadata: { pinned: "1", "retro-fork": "partial" } } });
    const i = box.input();
    meta(i.session_id, "user", true);
    const r = await box.render(i);
    expect(r.lines[0]).toBe("🤔 🏁 📌 📒½ 🔨");
  });
});

// 中ほどの長い空白。末尾を `[…]+$` で探すと 2 乗になる
test.each([
  ["role", (v: string) => ({ role: v })],
  ["label", (v: string) => ({ label: v })],
])("agent の %s の途中に空白が 20 万個あっても 5 秒未満で描く", async (_name, declared) => {
  const value = `x${" ".repeat(200_000)}y`;
  agent({ declared: declared(`  ${value}  `) });
  const t0 = performance.now();
  const r = await box.render(box.input());
  expect(performance.now() - t0).toBeLessThan(5000);
  expect(r.line("📝")).toContain(value);
}, 60_000);
