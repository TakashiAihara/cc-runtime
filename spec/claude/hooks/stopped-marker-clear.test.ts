// stopped-marker-clear.sh: session の止まった理由 (ccx の meta `stopped`) を、ターンの再開・起動・失敗・人の答え待ちに合わせて
// 書き換え、sidebar の印 (herdr-stopped-token.sh 経由) を揃える。起動のときは直近のターンの判定し直しを切り離して起こす
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  flagsArgv,
  herdrDone,
  holdHostLock,
  newPaneId,
  pythonDone,
  pythonSid,
  readMeta,
  registerPaneFiles,
  setArchived,
  setMeta,
  stubCcx,
  stubGuardPython,
  stubHerdr,
} from "../../lib/herdr-helpers.ts";
import { newSessionId, payload, sessionStart, userPromptSubmit } from "../../lib/payload.ts";
import { pathWithout, waitFor } from "../../lib/proc-helpers.ts";
import { type RunOptions, run } from "../../lib/run.ts";
import { pidsWithHome, Sandbox, shq, sysbin } from "../../lib/sandbox.ts";
import { jsonl, U } from "../../lib/stop-guard-helpers.ts";
import { bunOnly, hookCommand, IMPL, shellOnly } from "../../lib/targets.ts";

let sb: Sandbox;
let sid: string;
let pane: string;

beforeEach(() => {
  sb = new Sandbox();
  sid = newSessionId();
  pane = newPaneId();
  registerPaneFiles(sb, sid, pane);
  stubCcx(sb);
  stubHerdr(sb);
  stubGuardPython(sb);
});
afterEach(() => sb.dispose());

const clear = (args: string[], stdin: string | object, opts: RunOptions = {}) =>
  run(sb, hookCommand(sb, "stopped-marker-clear", ...args), {
    ...opts,
    stdin,
    env: { HERDR_PANE_ID: pane, CLAUDE_CODE_ENTRYPOINT: "cli", ...opts.env },
  });
const ccxArgv = () => sb.calls("ccx").map((c) => c.argv);
const herdrArgv = () => sb.calls("herdr").map((c) => c.argv);
const setTo = (v: string) => ["session", "meta", "set", `stopped=${v}`, sid];
const guardCalls = () => sb.calls("python3");
/** Bun 版の判定し直しの子 (cc-runtime hook stop-continuation-guard ...) の pid と、hook の名前から後ろの引数 */
const guardChildren = () =>
  pidsWithHome(sb.home).flatMap((pid) => {
    try {
      const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").slice(0, -1);
      const i = argv.indexOf("stop-continuation-guard");
      return i < 0 ? [] : [{ pid, args: argv.slice(i + 1) }];
    } catch {
      return [];
    }
  });
/** 人の入力に答えていない transcript。判定し直しは判断モデルに聞かずに unexpected と決める */
const unanswered = () => sb.write("transcript.jsonl", jsonl([U("新しい依頼")]));
// 起こさないことは、hook を subreaper の下で走らせ、hook より後に残った子を全部回収して数えて見る。
// build したバイナリの子は 20 ms ほどで抜けるので、/proc を見に行くのでは間に合わない
const REAPER = [
  "import ctypes, os, subprocess, sys",
  "PR_SET_CHILD_SUBREAPER = 36",
  "if ctypes.CDLL(None).prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0: sys.exit('prctl')",
  "p = subprocess.Popen(sys.argv[2:])",
  "code, left = None, 0",
  "while True:",
  "    try: pid, st = os.wait()",
  "    except ChildProcessError: break",
  "    if pid == p.pid: code = os.waitstatus_to_exitcode(st)",
  "    else: left += 1",
  "open(sys.argv[1], 'w').write(str(left))",
  "sys.exit(code)",
].join("\n");
const clearWithoutGuard = async (args: string[], stdin: string | object, opts: RunOptions = {}) => {
  const out = sb.path("left-children");
  const r = await run(sb, [join(sysbin(), "python3"), "-c", REAPER, out, ...hookCommand(sb, "stopped-marker-clear", ...args)], {
    ...opts,
    stdin,
    env: { HERDR_PANE_ID: pane, CLAUDE_CODE_ENTRYPOINT: "cli", ...opts.env },
  });
  expect(readFileSync(out, "utf8")).toBe("0");
  return r;
};
/** /proc/<pid>/stat の session id (6 番目)。2 番目の comm は空白や ) を含みうるので、最後の ")" の後から数える */
const sessionIdOf = (stat: string): string | undefined => stat.slice(stat.lastIndexOf(")") + 2).split(" ")[3];
const HEARTBEAT = '<channel source="ccx" kind="heartbeat">\nheartbeat\n</channel>';

describe("引数なし (UserPromptSubmit): 再開したら working", () => {
  test("止まった理由が立っていれば working にし、🏃 を送り終えてから返る", async () => {
    setMeta(sb, sid, "external");
    const r = await clear([], userPromptSubmit("続きをお願いします", { session_id: sid }), { env: { FAKE_HERDR_DELAY: "0.5" } });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(readMeta(sb, sid)).toBe("working");
    expect(ccxArgv()).toEqual([setTo("working")]);
    // meta を書いてから送るので ✋ を送り返さない。返る前に送り終えている (待たずに返ると次の Stop の送信と順序が入れ替わる)
    expect(herdrArgv()).toEqual([flagsArgv(pane, "🏃", 6)]);
    expect(herdrDone(sb)).toBe(1);
  });

  test("done marker のセッションも再開すれば 🏃 にスコープの 🏁 を添える", async () => {
    setMeta(sb, sid, "external");
    setArchived(sb, sid, true);
    await clear([], userPromptSubmit("続き", { session_id: sid }));
    expect(readMeta(sb, sid)).toBe("working");
    expect(herdrArgv()).toEqual([flagsArgv(pane, "🏃", 6, { scope: "🏁" })]);
  });

  test("marker が無くても working を書く (無い = 作業中とは読まない)", async () => {
    await clear([], userPromptSubmit("こんにちは", { session_id: sid }));
    expect(readMeta(sb, sid)).toBe("working");
    expect(ccxArgv()).toEqual([setTo("working")]);
    expect(herdrArgv()).toEqual([flagsArgv(pane, "🏃", 6)]);
  });

  test("marker が無く done marker だけでも 🏃🏁 を送る", async () => {
    setArchived(sb, sid, true);
    await clear([], userPromptSubmit("こんにちは", { session_id: sid }));
    expect(herdrArgv()).toEqual([flagsArgv(pane, "🏃", 6, { scope: "🏁" })]);
  });

  test("既に working なら ccx は呼ばず、sidebar には送る", async () => {
    setMeta(sb, sid, "working");
    await clear([], userPromptSubmit("もう 1 回", { session_id: sid }));
    expect(ccxArgv()).toEqual([]);
    expect(readMeta(sb, sid)).toBe("working");
    expect(herdrArgv()).toEqual([flagsArgv(pane, "🏃", 6)]);
  });

  test("task-notification も再開として working にする", async () => {
    setMeta(sb, sid, "external");
    await clear([], userPromptSubmit("<task-notification>\n<status>completed</status>\n</task-notification>", { session_id: sid }));
    expect(readMeta(sb, sid)).toBe("working");
  });

  // heartbeat だけのターンは待機の続き
  test.each([
    ["文字列", HEARTBEAT],
    ["配列", [{ type: "text", text: HEARTBEAT }]],
    ["前後に空白", `  \n${HEARTBEAT}\n `],
  ])("ccx の heartbeat だけのターン (%s) は触らない", async (_label, prompt) => {
    setMeta(sb, sid, "external");
    const r = await clear([], payload("UserPromptSubmit", { session_id: sid, prompt }));
    expect(r.exitCode).toBe(0);
    expect(readMeta(sb, sid)).toBe("external");
    expect(ccxArgv()).toEqual([]);
    expect(herdrArgv()).toEqual([]);
  });

  test("heartbeat に別の入力が混ざれば working にする", async () => {
    setMeta(sb, sid, "external");
    await clear([], userPromptSubmit(`${HEARTBEAT}\nこれも見て`, { session_id: sid }));
    expect(readMeta(sb, sid)).toBe("working");
  });

  test("配列の prompt の人の入力でも working にする", async () => {
    setMeta(sb, sid, "external");
    const r = await clear([], payload("UserPromptSubmit", { session_id: sid, prompt: [{ type: "text", text: "続き" }] }));
    expect(r.exitCode).toBe(0);
    expect(readMeta(sb, sid)).toBe("working");
  });

  // timeout / flock の無い PATH での代わりの経路は shell 実装の作り
  shellOnly("timeout / flock の無いホストでも working にして 🏃 を送る", async () => {
    setMeta(sb, sid, "external");
    await clear([], userPromptSubmit("続き", { session_id: sid }), { env: { PATH: pathWithout(sb, ["timeout", "flock"]) } });
    expect(readMeta(sb, sid)).toBe("working");
    expect(herdrArgv()).toEqual([flagsArgv(pane, "🏃", 6)]);
  });

  // 入力を止めすぎない。set が間に合わず meta が残れば、sidebar は残った meta (正本) に従う
  test("ccx が固まっても 2〜5 秒で抜け、残った meta の ✋ を送る", async () => {
    setMeta(sb, sid, "external");
    const r = await clear([], userPromptSubmit("続き", { session_id: sid }), { env: { FAKE_CCX_HANG: "1" } });
    expect(r.durationMs).toBeGreaterThanOrEqual(1800);
    expect(r.durationMs).toBeLessThanOrEqual(5000);
    expect(ccxArgv()).toHaveLength(1);
    expect(readMeta(sb, sid)).toBe("external");
    expect(herdrArgv()).toEqual([flagsArgv(pane, "✋", 5)]);
  });

  for (const [label, t] of [
    ["既定の PATH", test],
    ["timeout / flock の無い PATH", shellOnly],
  ] as const) {
    t(`${label}: TERM を無視して固まる ccx も上限内で止め、helper まで進む`, async () => {
      setMeta(sb, sid, "external");
      const PATH = label === "既定の PATH" ? sb.env.PATH : pathWithout(sb, ["timeout", "flock"]);
      const r = await clear([], userPromptSubmit("続き", { session_id: sid }), { env: { PATH, FAKE_CCX_HANG: "term" } });
      expect(r.durationMs).toBeGreaterThanOrEqual(1800);
      expect(r.durationMs).toBeLessThanOrEqual(5000);
      expect(herdrArgv()).toEqual([flagsArgv(pane, "✋", 5)]);
    });
  }

  test("herdr の pane の外では meta だけ書き、herdr は呼ばない", async () => {
    setMeta(sb, sid, "external");
    await clear([], userPromptSubmit("続き", { session_id: sid }), { env: { HERDR_PANE_ID: undefined } });
    expect(readMeta(sb, sid)).toBe("working");
    expect(herdrArgv()).toEqual([]);
  });

  test("claude -p の子 (sdk-cli) は親の印を書き換えない", async () => {
    setMeta(sb, sid, "external");
    await clear([], userPromptSubmit("続き", { session_id: sid }), { env: { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" } });
    expect(herdrArgv()).toEqual([]);
  });

  test.each([
    ["空の stdin", ""],
    ["JSON でない", "not json"],
    ["session_id が無い", JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt: "hi" })],
  ])("%s なら何もせず exit 0", async (_label, stdin) => {
    const r = await clear([], stdin);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(ccxArgv()).toEqual([]);
    expect(herdrArgv()).toEqual([]);
  });

  test("知らない引数は何もせず、stderr 1 行と exit 1", async () => {
    setMeta(sb, sid, "working");
    const r = await clear(["bogus"], sessionStart("startup", { session_id: sid }));
    expect(r.exitCode).toBe(1);
    expect(r.stderr.split("\n").filter(Boolean)).toHaveLength(1);
    expect(r.stderr).toContain("unknown argument: bogus");
    expect(readMeta(sb, sid)).toBe("working");
    expect(ccxArgv()).toEqual([]);
    expect(herdrArgv()).toEqual([]);
  });
});

describe("session-start (SessionStart): 落ちて残った working を unknown に", () => {
  test.each(["startup", "resume"] as const)("%s で working が残っていれば unknown にして ❔ を送る", async (source) => {
    setMeta(sb, sid, "working");
    const r = await clear(["session-start"], sessionStart(source, { session_id: sid }));
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(readMeta(sb, sid)).toBe("unknown");
    expect(ccxArgv()).toEqual([setTo("unknown")]);
    expect(herdrArgv()).toEqual([flagsArgv(pane, "❔", 3)]);
  });

  // compact はターンの途中で走る。許可するのは起動の 2 つだけ
  test.each([["compact"], ["clear"], ["other"], [null]])("source=%p は working に触らず、判定し直しも起こさない", async (source) => {
    setMeta(sb, sid, "working");
    const p = source === null ? payload("SessionStart", { session_id: sid }) : payload("SessionStart", { session_id: sid, source });
    await clearWithoutGuard(["session-start"], p);
    expect(readMeta(sb, sid)).toBe("working");
    expect(ccxArgv()).toEqual([]);
    expect(herdrArgv()).toEqual([]);
  });

  test.each([["external"], ["user"], [null]])("startup で marker が %p なら meta に触らず、ccx も herdr も呼ばない", async (v) => {
    setMeta(sb, sid, v);
    await clear(["session-start"], sessionStart("startup", { session_id: sid }));
    expect(readMeta(sb, sid)).toBe(v);
    expect(ccxArgv()).toEqual([]);
    expect(herdrArgv()).toEqual([]);
  });

  // 判定し直しの子には、起動時に決めた marker の値を渡す (子が読み直すと、後から来た新しいターンの working と取り違える)
  const cases: Array<["startup" | "resume", string | null, string]> = [];
  for (const source of ["startup", "resume"] as const) {
    for (const [v, want] of [
      [null, ""],
      ["unknown", "unknown"],
      ["working", "unknown"],
    ] as const) {
      cases.push([source, v, want]);
    }
  }
  const LINUX = process.platform === "linux";
  // 排他を先に持って子を待たせ、その間に引数を見る。放した後の判定が、入力 (session_id / source / transcript_path) が届いた証拠になる
  bunOnly.skipIf(!LINUX).each(cases)("%s で marker が %p なら自分のバイナリで判定し直し、起動時の値 %p を渡す", async (source, v, want) => {
    setMeta(sb, sid, v);
    const lock = await holdHostLock(sb, 20);
    await clear(["session-start"], sessionStart(source, { session_id: sid, transcript_path: unanswered() }));
    expect(guardChildren().map((c) => c.args)).toEqual([["session-start", want]]);
    process.kill(lock.pid);
    // 決めた理由は、子が sidebar にも送る
    expect(await waitFor(() => herdrDone(sb) > 0 && Bun.deepEquals(herdrArgv().at(-1), flagsArgv(pane, "🚨", 2)), 5000)).toBe(true);
    expect(readMeta(sb, sid)).toBe("unexpected");
    expect(guardCalls()).toEqual([]);
  });

  shellOnly.each(cases)("%s で marker が %p なら判定し直しを起こし、入力と値 %p を渡す", async (source, v, want) => {
    setMeta(sb, sid, v);
    const p = sessionStart(source, { session_id: sid, transcript_path: sb.path("transcript.jsonl") });
    await clear(["session-start"], p);
    expect(await waitFor(() => pythonDone(sb), 3000)).toBe(true);
    const calls = guardCalls();
    expect(calls).toHaveLength(1);
    const argv = calls[0]?.argv ?? [];
    expect(argv).toHaveLength(3);
    expect(argv[0]).toMatch(/(^|\/)stop-continuation-guard\.py$/);
    expect(argv.slice(1)).toEqual(["session-start", want]);
    expect(JSON.parse(calls[0]?.stdin ?? "")).toEqual(p);
  });

  test.skipIf(!LINUX)("判定し直しの子は hook とは別の session で動く (hook の group への signal を受けない)", async () => {
    setMeta(sb, sid, "unknown");
    const lock = IMPL === "bun" ? await holdHostLock(sb, 20) : undefined;
    await clear(["session-start"], sessionStart("startup", { session_id: sid }));
    let child: string | undefined;
    if (lock === undefined) {
      expect(await waitFor(() => pythonDone(sb), 3000)).toBe(true);
      child = pythonSid(sb);
    } else child = sessionIdOf(readFileSync(`/proc/${guardChildren()[0]?.pid}/stat`, "utf8"));
    const mine = sessionIdOf(readFileSync("/proc/self/stat", "utf8"));
    expect(mine).toMatch(/^\d+$/);
    expect(child).toMatch(/^\d+$/);
    expect(child).not.toBe(mine);
  });

  test("判定し直しが遅くても、hook の出力を受ける側は待たされない", async () => {
    setMeta(sb, sid, "unknown");
    if (IMPL === "bun") await holdHostLock(sb, 2);
    const r = await clear(["session-start"], sessionStart("resume", { session_id: sid, transcript_path: unanswered() }), { env: { FAKE_PY_DELAY: "2" } });
    expect(r.durationMs).toBeLessThan(1200);
    expect(readMeta(sb, sid)).toBe("unknown");
    expect(await waitFor(() => (IMPL === "bun" ? readMeta(sb, sid) === "unexpected" : pythonDone(sb)), 5000)).toBe(true);
  });

  test.each(["external", "user", "reported", "unexpected"])("理由が立っている (%s) セッションは判定し直しを起こさない", async (v) => {
    setMeta(sb, sid, v);
    await clearWithoutGuard(["session-start"], sessionStart("startup", { session_id: sid }));
  });

  test.each(["compact", "clear", "other"])("source=%s は marker が unknown でも判定し直しを起こさない", async (source) => {
    setMeta(sb, sid, "unknown");
    await clearWithoutGuard(["session-start"], payload("SessionStart", { session_id: sid, source }));
  });

  // working が残ったままでは、落ちて残ったものか新しいターンのものか子に区別できない
  test("ccx が固まって working が残れば、判定し直しを起こさず、残った meta の 🏃 を送る", async () => {
    setMeta(sb, sid, "working");
    const r = await clearWithoutGuard(["session-start"], sessionStart("resume", { session_id: sid }), { env: { FAKE_CCX_HANG: "1" } });
    expect(r.durationMs).toBeGreaterThanOrEqual(1800);
    expect(r.durationMs).toBeLessThanOrEqual(5000);
    expect(readMeta(sb, sid)).toBe("working");
    expect(herdrArgv()).toEqual([flagsArgv(pane, "🏃", 6)]);
  });

  test("pane の外では meta だけ unknown にする", async () => {
    setMeta(sb, sid, "working");
    await clear(["session-start"], sessionStart("startup", { session_id: sid }), { env: { HERDR_PANE_ID: undefined } });
    expect(readMeta(sb, sid)).toBe("unknown");
    expect(herdrArgv()).toEqual([]);
  });
});

describe("stop-failure (StopFailure): 越えられない失敗で止まった", () => {
  const sf = () => payload("StopFailure", { session_id: sid, error: "rate_limit" });

  test("working が残っていれば unexpected にして 🚨 を送る", async () => {
    setMeta(sb, sid, "working");
    const r = await clear(["stop-failure"], sf());
    expect(r.exitCode).toBe(0);
    expect(readMeta(sb, sid)).toBe("unexpected");
    expect(ccxArgv()).toEqual([setTo("unexpected")]);
    expect(herdrArgv()).toEqual([flagsArgv(pane, "🚨", 2)]);
  });

  test("done marker があっても沈めず 🚨🏁 (st=2)", async () => {
    setMeta(sb, sid, "working");
    setArchived(sb, sid, true);
    await clear(["stop-failure"], sf());
    expect(herdrArgv()).toEqual([flagsArgv(pane, "🚨", 2, { scope: "🏁" })]);
  });

  // 失敗した heartbeat のターンが待ちの印を壊さない
  test.each([["external"], ["reported"], ["unknown"], ["user"], ["unexpected"], [null]])(
    "working 以外 (%p) には触らず、ccx も herdr も呼ばない",
    async (v) => {
      setMeta(sb, sid, v);
      await clear(["stop-failure"], sf());
      expect(readMeta(sb, sid)).toBe(v);
      expect(ccxArgv()).toEqual([]);
      expect(herdrArgv()).toEqual([]);
    },
  );

  test.each([["unknown"], [null]])("marker が %p でも判定し直しは起こさない", async (v) => {
    setMeta(sb, sid, v);
    await clearWithoutGuard(["stop-failure"], sf());
  });

  test("ccx が固まっても 2〜5 秒で抜ける", async () => {
    setMeta(sb, sid, "working");
    const r = await clear(["stop-failure"], sf(), { env: { FAKE_CCX_HANG: "1" } });
    expect(r.durationMs).toBeGreaterThanOrEqual(1800);
    expect(r.durationMs).toBeLessThanOrEqual(5000);
    expect(readMeta(sb, sid)).toBe("working");
  });
});

describe("permission-prompt / tool-done: ターンの途中で人の答えを待つ間", () => {
  const pp = (extra: Record<string, unknown> = {}) =>
    payload("Notification", { session_id: sid, notification_type: "permission_prompt", message: "Claude needs your permission", ...extra });
  const td = (event: "PostToolUse" | "PostToolUseFailure" = "PostToolUse", extra: Record<string, unknown> = {}) =>
    payload(event, { session_id: sid, tool_name: "AskUserQuestion", ...extra });

  test("permission-prompt: working なら user にして 🤔 を送る", async () => {
    setMeta(sb, sid, "working");
    const r = await clear(["permission-prompt"], pp());
    expect(r.exitCode).toBe(0);
    expect(readMeta(sb, sid)).toBe("user");
    expect(ccxArgv()).toEqual([setTo("user")]);
    expect(herdrArgv()).toEqual([flagsArgv(pane, "🤔", 1)]);
  });

  test.each([["external"], ["reported"], ["unknown"], ["user"], ["unexpected"], [null]])(
    "permission-prompt: working 以外 (%p) には触らない",
    async (v) => {
      setMeta(sb, sid, v);
      const r = await clear(["permission-prompt"], pp());
      expect(r.exitCode).toBe(0);
      expect(readMeta(sb, sid)).toBe(v);
      expect(ccxArgv()).toEqual([]);
      expect(herdrArgv()).toEqual([]);
    },
  );

  // subagent の許可の確認も人の答えが要る
  test("permission-prompt: agent_id 付きでも user にする", async () => {
    setMeta(sb, sid, "working");
    await clear(["permission-prompt"], pp({ agent_id: "a1b2c3" }));
    expect(readMeta(sb, sid)).toBe("user");
    expect(herdrArgv()).toEqual([flagsArgv(pane, "🤔", 1)]);
  });

  test("permission-prompt: done marker があっても沈めず 🤔🏁 (st=1)", async () => {
    setMeta(sb, sid, "working");
    setArchived(sb, sid, true);
    await clear(["permission-prompt"], pp());
    expect(herdrArgv()).toEqual([flagsArgv(pane, "🤔", 1, { scope: "🏁" })]);
  });

  test("permission-prompt: pane の外では meta だけ user にする", async () => {
    setMeta(sb, sid, "working");
    await clear(["permission-prompt"], pp(), { env: { HERDR_PANE_ID: undefined } });
    expect(readMeta(sb, sid)).toBe("user");
    expect(herdrArgv()).toEqual([]);
  });

  test.each(["PostToolUse", "PostToolUseFailure"] as const)("tool-done (%s): user なら working に戻して 🏃 を送る", async (ev) => {
    setMeta(sb, sid, "user");
    const r = await clear(["tool-done"], td(ev));
    expect(r.exitCode).toBe(0);
    expect(readMeta(sb, sid)).toBe("working");
    expect(ccxArgv()).toEqual([setTo("working")]);
    expect(herdrArgv()).toEqual([flagsArgv(pane, "🏃", 6)]);
  });

  test.each([["working"], ["external"], ["reported"], ["unknown"], ["unexpected"], [null]])("tool-done: user 以外 (%p) には触らない", async (v) => {
    setMeta(sb, sid, v);
    const r = await clear(["tool-done"], td());
    expect(r.exitCode).toBe(0);
    expect(readMeta(sb, sid)).toBe(v);
    expect(ccxArgv()).toEqual([]);
    expect(herdrArgv()).toEqual([]);
  });

  // 止まって答えを待つ親を、background の subagent の道具の終わりで 🏃 にしない
  test("tool-done: subagent の event (agent_id 付き) では user を戻さない", async () => {
    setMeta(sb, sid, "user");
    await clear(["tool-done"], td("PostToolUse", { agent_id: "a1b2c3", tool_name: "Bash" }));
    expect(readMeta(sb, sid)).toBe("user");
    expect(ccxArgv()).toEqual([]);
    expect(herdrArgv()).toEqual([]);
  });

  test("tool-done: ccx が固まっても 2〜5 秒で抜け、残った meta の 🤔 を送る", async () => {
    setMeta(sb, sid, "user");
    const r = await clear(["tool-done"], td(), { env: { FAKE_CCX_HANG: "1" } });
    expect(r.exitCode).toBe(0);
    expect(r.durationMs).toBeGreaterThanOrEqual(1800);
    expect(r.durationMs).toBeLessThanOrEqual(5000);
    expect(readMeta(sb, sid)).toBe("user");
    expect(herdrArgv()).toEqual([flagsArgv(pane, "🤔", 1)]);
  });

  test.each([
    ["permission-prompt", "working"],
    ["tool-done", "user"],
  ])("%s: 壊れた入力では何もしない", async (arg, v) => {
    setMeta(sb, sid, v);
    const r = await clear([arg], "not json");
    expect(r.exitCode).toBe(0);
    expect(readMeta(sb, sid)).toBe(v);
    expect(ccxArgv()).toEqual([]);
    expect(herdrArgv()).toEqual([]);
  });
});

describe("走っている間に自分のバイナリが動かされる", () => {
  /** 箱に写した実行ファイルで hook を走らせる。子を起こす手前の ccx が swap を流す */
  const clearSwapping = (swap: (exe: string) => string) => {
    const [exe = "", ...rest] = hookCommand(sb, "stopped-marker-clear", "session-start");
    const mine = sb.path("runtime");
    copyFileSync(exe, mine);
    sb.stub("ccx", { body: `f="$HOME/.claude/sessions/$5/meta/\${4%%=*}"; printf "%s" "\${4#*=}" > "$f"\n[ "$4" = stopped=unknown ] && { ${swap(shq(mine))}; }\nexit 0` });
    setMeta(sb, sid, "working");
    return run(sb, [mine, ...rest], {
      stdin: sessionStart("resume", { session_id: sid, transcript_path: unanswered() }),
      env: { HERDR_PANE_ID: pane, CLAUDE_CODE_ENTRYPOINT: "cli" },
    });
  };

  // install は隣に置いてから rename するので、走っている側の実行ファイルは消えた扱いになる
  bunOnly("新しい版に入れ替わっても、判定し直しを起こす", async () => {
    const r = await clearSwapping((exe) => `cp ${exe} ${exe}.new && mv -f ${exe}.new ${exe}`);
    expect([r.exitCode, r.stderr]).toEqual([0, ""]);
    expect(await waitFor(() => readMeta(sb, sid) === "unexpected", 5000)).toBe(true);
  });

  bunOnly("無くなっていたら、起こせなかったことを stderr に 1 行出す", async () => {
    const r = await clearSwapping((exe) => `rm -f ${exe}`);
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toBe("stopped-marker-clear: failed to start stop-continuation-guard\n");
    expect(readMeta(sb, sid)).toBe("unknown");
  });
});

describe("長い入力", () => {
  bunOnly("入力の途中に改行が 20 万個あっても 5 秒未満で返り、判定し直しに全部届く", async () => {
    setMeta(sb, sid, "unknown");
    const stdin = `{"session_id":"${sid}",${"\n".repeat(200_000)}"source":"startup","transcript_path":${JSON.stringify(unanswered())}}\n\n`;
    const r = await clear(["session-start"], stdin);
    expect(r.exitCode).toBe(0);
    expect(r.durationMs).toBeLessThan(5000);
    expect(await waitFor(() => readMeta(sb, sid) === "unexpected", 5000)).toBe(true);
  }, 60_000);
});
