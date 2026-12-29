// 28 個の event の入口。どれも payload をマスクしてから収集に送る (送る前のマスクを 1 箇所に寄せるため)。
// SessionStart は resume で akapen の文書を戻し、SessionEnd は akapen-gc でセッションの後片付けをする。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fakeAwsKeyId, sentPayloads, settle } from "../../lib/collect-helpers.ts";
import { type HookEventName, payload, sessionStart } from "../../lib/payload.ts";
import { run } from "../../lib/run.ts";
import { Sandbox } from "../../lib/sandbox.ts";
import { bunOnly, EVENT_HOOKS, type HookName, hookCommand } from "../../lib/targets.ts";

let sb: Sandbox;
beforeEach(() => {
  // 実在しない宛先。curl は偽物なので、どこにも出ない
  sb = new Sandbox({ env: { CLAUDE_HOOKS_VECTOR_URL: "http://vector.invalid:1" } });
});
afterEach(() => sb.dispose());

const eventHook = (name: string) => hookCommand(sb, `event:${name}` as HookName);
const gcLog = () => sb.path("home", ".claude", "akapen-gc.log");
const readGcLog = () => (existsSync(gcLog()) ? readFileSync(gcLog(), "utf8") : "");
const TS = "\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z";

describe("event の入口", () => {
  test("28 個ある", () => {
    expect(EVENT_HOOKS).toHaveLength(28);
  });

  test.each(EVENT_HOOKS)("%s: payload をマスクして 1 回送り、stdout は空で exit 0", async (name) => {
    sb.stub("curl");
    const secret = fakeAwsKeyId();
    const p = payload(name as HookEventName, { note: `key ${secret}` });
    const r = await run(sb, eventHook(name), { stdin: p });
    expect(r.exitCode).toBe(0);
    // SessionStart / UserPromptSubmit などの stdout は model の context に入る
    expect(r.stdout).toBe("");
    expect(sb.calls("curl")).toHaveLength(1);
    const sent = sentPayloads(sb)[0]!;
    expect(JSON.stringify(sent)).not.toContain(secret);
    // 項目ごと落としたのではなく、秘密の部分だけを伏せて送る
    expect(sent.note).toMatch(/^key <REDACTED:secret#\d+>$/);
    expect(sent).toMatchObject({ session_id: p.session_id, hook_event_name: name, cwd: p.cwd });
  });

  test.each(EVENT_HOOKS)("%s: 送信が失敗しても exit 0 (PreToolUse では tool 呼び出しを止めうる)", async (name) => {
    sb.stub("curl", { exit: 7 });
    const r = await run(sb, eventHook(name), { stdin: payload(name as HookEventName) });
    // 送ろうとして失敗したこと (送信を省いた版で通らないように)
    expect(sb.calls("curl")).toHaveLength(1);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
  });
});

describe("SessionStart: resume で akapen restore", () => {
  beforeEach(() => sb.stub("curl"));

  test("resume なら akapen restore <session id> を呼び、出力は stdout ではなく akapen-gc.log へ", async () => {
    sb.stub("akapen", { stdout: "restored-url-line\n", stderr: "akapen-stderr-line\n" });
    const p = sessionStart("resume", { cwd: "/x" });
    const r = await run(sb, eventHook("SessionStart"), { stdin: p });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
    expect(sb.calls("akapen").map((c) => c.argv)).toEqual([["restore", p.session_id]]);
    const log = readGcLog();
    expect(log).toMatch(new RegExp(`^${TS}\\t${p.session_id}\\trestore$`, "m"));
    expect(log).toContain("restored-url-line");
    expect(log).toContain("akapen-stderr-line");
    // restore しても収集は送る
    expect(sentPayloads(sb)[0]).toMatchObject({ session_id: p.session_id, source: "resume" });
  });

  test.each(["startup", "clear", "compact"] as const)("source=%s では restore を呼ばず、log も書かない", async (src) => {
    sb.stub("akapen");
    const r = await run(sb, eventHook("SessionStart"), { stdin: sessionStart(src) });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(sb.calls("akapen")).toHaveLength(0);
    expect(existsSync(gcLog())).toBe(false);
    expect(sb.calls("curl")).toHaveLength(1);
  });

  test("source が無ければ restore を呼ばない (収集は送る)", async () => {
    sb.stub("akapen");
    const p = payload("SessionStart");
    const r = await run(sb, eventHook("SessionStart"), { stdin: p });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(sb.calls("akapen")).toHaveLength(0);
    expect(sb.calls("curl")).toHaveLength(1);
  });

  test("session_id が無ければ restore を呼ばず、log も書かない (収集は送る)", async () => {
    sb.stub("akapen");
    const r = await run(sb, eventHook("SessionStart"), { stdin: { source: "resume", hook_event_name: "SessionStart" } });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(sb.calls("akapen")).toHaveLength(0);
    expect(existsSync(gcLog())).toBe(false);
    expect(sb.calls("curl")).toHaveLength(1);
  });

  test("restore が失敗しても exit 0 で stdout は空", async () => {
    sb.stub("akapen", { stdout: "partial\n", exit: 1 });
    const p = sessionStart("resume");
    const r = await run(sb, eventHook("SessionStart"), { stdin: p });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(sb.calls("akapen")).toHaveLength(1);
  });

  test("akapen が PATH に無ければ、飛ばしたことを log に残して exit 0", async () => {
    const p = sessionStart("resume");
    const r = await run(sb, eventHook("SessionStart"), { stdin: p });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
    expect(readGcLog()).toMatch(new RegExp(`^${TS}\\t${p.session_id}\\trestore skipped: akapen is not on the hook PATH$`, "m"));
    // それでも収集は送る
    expect(sb.calls("curl")).toHaveLength(1);
  });

  test("resume 以外では akapen が無くても log を書かない", async () => {
    await run(sb, eventHook("SessionStart"), { stdin: sessionStart("startup") });
    expect(existsSync(gcLog())).toBe(false);
  });
});

describe("SessionEnd: akapen-gc でセッションの文書を外す", () => {
  beforeEach(() => sb.stub("curl"));

  test("akapen remove --session <id> を呼び、経過を akapen-gc.log に残す", async () => {
    sb.stub("akapen", { stdout: "removed 2 documents\n" });
    const p = payload("SessionEnd", { cwd: sb.home, reason: "other" });
    const r = await run(sb, eventHook("SessionEnd"), { stdin: p });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
    expect(sb.calls("akapen").map((c) => c.argv)).toEqual([["remove", "--session", p.session_id]]);
    const log = readGcLog();
    expect(log).toMatch(new RegExp(`^${TS}\\t${p.session_id}\\tsession$`, "m"));
    expect(log).toContain("removed 2 documents");
    expect(sentPayloads(sb)[0]).toMatchObject({ session_id: p.session_id, hook_event_name: "SessionEnd" });
  });

  test("akapen remove が失敗しても exit 0、失敗は log に残る", async () => {
    sb.stub("akapen", { stderr: "server down\n", exit: 1 });
    const p = payload("SessionEnd");
    const r = await run(sb, eventHook("SessionEnd"), { stdin: p });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(readGcLog()).toContain("server down");
  });

  test("akapen が PATH に無くても exit 0 で、外せなかったことを log に残す", async () => {
    const p = payload("SessionEnd");
    const r = await run(sb, eventHook("SessionEnd"), { stdin: p });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    const log = readGcLog();
    expect(log).toMatch(new RegExp(`^${TS}\\t${p.session_id}\\tsession$`, "m"));
    expect(log).toContain("not on PATH");
  });

  test("session_id が無ければ何もせず、log も書かない", async () => {
    sb.stub("akapen");
    const r = await run(sb, eventHook("SessionEnd"), { stdin: { hook_event_name: "SessionEnd" } });
    expect(r.exitCode).toBe(0);
    await settle();
    expect(sb.calls("akapen")).toHaveLength(0);
    expect(existsSync(gcLog())).toBe(false);
  });

  test("同じ cwd で直前に background へ fork した job があれば、文書を外さない (子が使い続ける)", async () => {
    sb.stub("akapen");
    const cwd = sb.path("work");
    const createdAt = new Date(Date.now() - 10_000).toISOString();
    sb.write("home/.claude/jobs/job1/state.json", JSON.stringify({ interactiveLineage: true, cwd, createdAt, daemonShort: "job1" }));
    const p = payload("SessionEnd", { cwd });
    // createdAt は UTC。TZ が夏時間のある地域だと 1 時間ずれて窓を外れるので固定する
    const r = await run(sb, eventHook("SessionEnd"), { stdin: p, env: { TZ: "UTC" } });
    expect(r.exitCode).toBe(0);
    expect(sb.calls("akapen")).toHaveLength(0);
    expect(readGcLog()).toContain("forked to job job1");
  });

  test("AKAPEN_GC_REMOVE_WAIT_S は Python の float が読む区切りの _ を読み、その秒数で akapen remove を打ち切る", async () => {
    sb.stub("akapen", { body: "sleep 1; echo removed-documents" });
    const r = await run(sb, eventHook("SessionEnd"), { stdin: payload("SessionEnd"), env: { AKAPEN_GC_REMOVE_WAIT_S: "0.0_5" } });
    expect(r.exitCode).toBe(0);
    expect(readGcLog()).toContain("akapen-gc: akapen remove did not finish within 0.05s");
  });

  // Python 版は float() の ValueError で落ちるので、Bun 版だけ
  bunOnly.each(["0__.05", "_0.05"])("AKAPEN_GC_REMOVE_WAIT_S=%s は数と読まず、1 秒かかる akapen remove を打ち切らない", async (wait) => {
    sb.stub("akapen", { body: "sleep 1; echo removed-documents" });
    const r = await run(sb, eventHook("SessionEnd"), { stdin: payload("SessionEnd"), env: { AKAPEN_GC_REMOVE_WAIT_S: wait } });
    expect(r.exitCode).toBe(0);
    expect(readGcLog()).toContain("akapen remove: removed-documents");
    expect(readGcLog()).not.toContain("did not finish");
  });

  test("fork した job の cwd が違えば外す", async () => {
    sb.stub("akapen");
    const createdAt = new Date(Date.now() - 10_000).toISOString();
    sb.write("home/.claude/jobs/job1/state.json", JSON.stringify({ interactiveLineage: true, cwd: "/elsewhere", createdAt }));
    const p = payload("SessionEnd", { cwd: sb.path("work") });
    await run(sb, eventHook("SessionEnd"), { stdin: p, env: { TZ: "UTC" } });
    expect(sb.calls("akapen").map((c) => c.argv)).toEqual([["remove", "--session", p.session_id]]);
  });
});

describe("HOME の扱いと長い入力", () => {
  // /.claude のある機械では本物に追記するので流さない
  test.skipIf(existsSync("/.claude"))("HOME が空なら log は /.claude の下。cwd の .claude には書かない", async () => {
    const cwd = sb.path("cwd");
    mkdirSync(join(cwd, ".claude"), { recursive: true });
    const r = await run(sb, eventHook("SessionStart"), { stdin: { session_id: "s", source: "resume" }, cwd, env: { HOME: "" } });
    expect(r.stderr).toContain(" /.claude/akapen-gc.log");
    expect(existsSync(join(cwd, ".claude", "akapen-gc.log"))).toBe(false);
  });

  bunOnly("入力の途中に改行が 20 万個あっても 5 秒未満で送る", async () => {
    sb.stub("curl");
    const r = await run(sb, eventHook("Notification"), { stdin: `{"session_id":"s1",${"\n".repeat(200_000)}"note":"n"}\n` });
    expect(r.exitCode).toBe(0);
    expect(sentPayloads(sb)[0]).toMatchObject({ session_id: "s1", note: "n" });
    expect(r.durationMs).toBeLessThan(5000);
  }, 60_000);

  bunOnly("読み出した値の途中に改行が 20 万個あっても 5 秒未満で log に書く", async () => {
    const id = `a${"\n".repeat(200_000)}b`;
    const r = await run(sb, eventHook("SessionStart"), { stdin: { session_id: id, source: "resume" } });
    expect(r.exitCode).toBe(0);
    expect(readGcLog()).toContain(`\t${id}\trestore skipped`);
    expect(r.durationMs).toBeLessThan(5000);
  }, 60_000);
});
