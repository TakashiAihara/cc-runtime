// session-tmpdir: SessionStart で Bash tool の TMPDIR を <base>/claude-<uid>/tmp/<session id> に向け (CLAUDE_ENV_FILE に書く)、
// 終わったセッションの一時ファイルを裏の sweep で消す。/tmp に誰のものか分からないファイルが積もるのを防ぐため。
// 基点は sandbox の TMPDIR の中に置き、sweep が箱の外に届かないようにする。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ageTree, sourceEnvFile, waitFor } from "../../lib/collect-helpers.ts";
import { newSessionId } from "../../lib/payload.ts";
import { run } from "../../lib/run.ts";
import { Sandbox } from "../../lib/sandbox.ts";
import { REPO } from "../../lib/repo.ts";
import { bunOnly, hookCommand, IMPL } from "../../lib/targets.ts";

let sb: Sandbox;
let envFile: string;
// sweep を切り離さないテストでだけ false にする。false のテストは待たずに箱を消す
let sweeps: boolean;
beforeEach(() => {
  sb = new Sandbox();
  envFile = sb.write("envfile", "");
  sweeps = true;
});
afterEach(async () => {
  // 箱を消す前に裏の sweep を待つ。待ちの結果は捨てない: sweep が起きるはずのテストで起きなければ、
  // 3 秒待ったことを黙って飲み込まずにそのテストを落とす
  const swept = sweeps ? await sweepDone() : true;
  sb.dispose();
  if (!swept) throw new Error("the background sweep did not log within 3s");
});

const uid = process.getuid?.() ?? 0;
const logPath = () => sb.path("home", ".claude", "session-tmp-gc.log");
const readLog = () => (existsSync(logPath()) ? readFileSync(logPath(), "utf8") : "");
const envFileText = () => readFileSync(envFile, "utf8");

const hook = (stdin: string | object, env: Record<string, string | undefined> = {}) =>
  run(sb, hookCommand(sb, "session-tmpdir"), { stdin, env: { CLAUDE_ENV_FILE: envFile, ...env } });

/** 裏の sweep が終わるまで待つ (箱を消す前に。どの sweep も最後に 1 行は log に書く) */
const sweepDone = () => waitFor(() => /session-tmp-gc: |removed: \d+|dry-run: \d+/.test(readLog()), 3000);

/** claude の居ない偽の /proc。本物では「registry が空なのに claude が居る」で sweep が止まり、消す側に届かない */
function fakeProc(): string {
  const p = sb.path("proc0");
  mkdirSync(join(p, "self"), { recursive: true });
  writeFileSync(join(p, "self", "stat"), "");
  return p;
}

describe("session-tmpdir: TMPDIR を向ける", () => {
  test("source すると TMPDIR が <base>/claude-<uid>/tmp/<sid>、CLAUDE_CODE_TMPDIR が基点になり、先を作る", async () => {
    const sid = newSessionId();
    const r = await hook({ session_id: sid, source: "startup" });
    expect(r.exitCode).toBe(0);
    // SessionStart の stdout は model の context に入る
    expect(r.stdout).toBe("");
    const want = join(sb.tmp, `claude-${uid}`, "tmp", sid);
    expect(sourceEnvFile(envFile, ["TMPDIR", "CLAUDE_CODE_TMPDIR"])).toEqual({ TMPDIR: want, CLAUDE_CODE_TMPDIR: sb.tmp });
    expect(existsSync(want)).toBe(true);
    expect(envFileText().split("\n").filter(Boolean)).toHaveLength(1);
  });

  test("基点は CLAUDE_CODE_TMPDIR を TMPDIR より先に使う (別セッションの Bash から起動されたとき)", async () => {
    const sid = newSessionId();
    const cc = sb.path("cc");
    await hook({ session_id: sid }, { CLAUDE_CODE_TMPDIR: cc, TMPDIR: sb.path("other") });
    expect(sourceEnvFile(envFile, ["TMPDIR", "CLAUDE_CODE_TMPDIR"])).toEqual({
      TMPDIR: join(cc, `claude-${uid}`, "tmp", sid),
      CLAUDE_CODE_TMPDIR: cc,
    });
  });

  test("空の CLAUDE_CODE_TMPDIR は無いものとして TMPDIR を使う", async () => {
    const sid = newSessionId();
    await hook({ session_id: sid }, { CLAUDE_CODE_TMPDIR: "" });
    expect(sourceEnvFile(envFile, ["CLAUDE_CODE_TMPDIR"]).CLAUDE_CODE_TMPDIR).toBe(sb.tmp);
  });

  test("値に引用符があっても source でき、値がそのまま入る (毎回 source されるので shell として走らせない)", async () => {
    const sid = newSessionId();
    const base = join(sb.tmp, `q'x $(touch ${sb.path("pwned")})`);
    await hook({ session_id: sid }, { TMPDIR: base });
    expect(sourceEnvFile(envFile, ["TMPDIR", "CLAUDE_CODE_TMPDIR"])).toEqual({
      TMPDIR: join(base, `claude-${uid}`, "tmp", sid),
      CLAUDE_CODE_TMPDIR: base,
    });
    expect(existsSync(sb.path("pwned"))).toBe(false);
  });

  test("基点の . / .. を畳み、symlink は辿らない", async () => {
    const hb = sb.path("hb");
    mkdirSync(hb);
    symlinkSync(hb, sb.path("hblink"));
    await hook({ session_id: newSessionId() }, { CLAUDE_CODE_TMPDIR: `${sb.path("hblink")}/./x/..` });
    expect(sourceEnvFile(envFile, ["CLAUDE_CODE_TMPDIR"]).CLAUDE_CODE_TMPDIR).toBe(sb.path("hblink"));
  });

  test("基点の末尾の / は落とす", async () => {
    const sid = newSessionId();
    const hb = sb.path("hb");
    await hook({ session_id: sid }, { CLAUDE_CODE_TMPDIR: `${hb}//` });
    expect(sourceEnvFile(envFile, ["TMPDIR", "CLAUDE_CODE_TMPDIR"])).toEqual({
      TMPDIR: join(hb, `claude-${uid}`, "tmp", sid),
      CLAUDE_CODE_TMPDIR: hb,
    });
  });
});

describe("session-tmpdir: 向けない", () => {
  test("基点が相対パスなら何も書かず、sweep も飛ばしたと log に残して exit 0", async () => {
    sweeps = false;
    const r = await hook({ session_id: newSessionId() }, { CLAUDE_CODE_TMPDIR: "relative" });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(envFileText()).toBe("");
    expect(readLog()).toMatch(/^\S+Z session-tmpdir: base relative is not an absolute path, TMPDIR not set and the sweep skipped$/m);
  });

  test.each([
    ["uuid でない id (shell を混ぜたもの)", `x'; touch PWNED #`],
    ["形は uuid だが引用符を含む id", "0000000'-0000-4000-8000-000000000000"],
    ["空の id", ""],
  ])("%s なら書かずに log に残す", async (_label, sid) => {
    const r = await hook({ session_id: sid.replace("PWNED", sb.path("pwned")) });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(envFileText()).toBe("");
    expect(readLog()).toContain("session-tmpdir: no uuid session id in the hook input, TMPDIR not set");
    expect(existsSync(sb.path("pwned"))).toBe(false);
  });

  test.each([
    ["JSON でない", "not json"],
    ["空の stdin", ""],
  ])("入力が %s でも exit 0 で何も書かない", async (_label, stdin) => {
    const r = await hook(stdin);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(envFileText()).toBe("");
  });

  test("CLAUDE_ENV_FILE が無ければ TMPDIR の先を作らず exit 0", async () => {
    const sid = newSessionId();
    const r = await hook({ session_id: sid }, { CLAUDE_ENV_FILE: undefined });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(existsSync(join(sb.tmp, `claude-${uid}`, "tmp", sid))).toBe(false);
  });

  // /proc の無い機械 (macOS) では生死が分からず sweep が走らないので、共有の /tmp に積もるだけになる
  test("/proc が無ければ TMPDIR を向けない", async () => {
    sweeps = false;
    const r = await hook({ session_id: newSessionId() }, { SESSION_TMP_GC_PROC: sb.path("noproc") });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(envFileText()).toBe("");
  });
});

/** harness のディレクトリと TMPDIR の両方を作り、2 時間前にする */
function mkSession(root: string, sid: string) {
  const h = join(root, "-cwd", sid);
  const t = join(root, "tmp", sid);
  mkdirSync(join(h, "scratchpad"), { recursive: true });
  mkdirSync(join(t, "sub"), { recursive: true });
  writeFileSync(join(h, "scratchpad", "f"), "x");
  writeFileSync(join(t, "sub", "f"), "x");
  ageTree(h, 7200);
  ageTree(t, 7200);
  return { h, t };
}

describe("session-tmpdir: 裏の sweep", () => {
  test.each([
    ["env file あり", true],
    ["env file 無し", false],
  ])("死んだセッションのディレクトリを消し、resume した自分の古いディレクトリは残す (%s)", async (_label, withEnvFile) => {
    const root = join(sb.tmp, `claude-${uid}`);
    mkdirSync(sb.path("home", ".claude", "sessions"), { recursive: true });
    const dead = mkSession(root, newSessionId());
    // 長く idle した後の resume: ディレクトリは古く、registry にもまだ居ない
    const resumed = newSessionId();
    const own = mkSession(root, resumed);
    const r = await hook(
      { session_id: resumed, source: "resume" },
      { SESSION_TMP_GC_PROC: fakeProc(), ...(withEnvFile ? {} : { CLAUDE_ENV_FILE: undefined }) },
    );
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(await waitFor(() => /removed: \d+/.test(readLog()))).toBe(true);
    expect(existsSync(dead.h)).toBe(false);
    expect(existsSync(dead.t)).toBe(false);
    expect(readLog()).toContain(`remove ${dead.h}`);
    expect(existsSync(join(own.h, "scratchpad", "f"))).toBe(true);
    expect(existsSync(join(own.t, "sub", "f"))).toBe(true);
  });
});

describe("sweep の生死の判定", () => {
  /** sweep を直に走らせる (shell 版は bin/session-tmp-gc)。掃く先が箱の外なら、走らせずに投げる */
  function sweep(env: Record<"SESSION_TMP_GC_ROOT" | "SESSION_TMP_GC_SESSIONS" | "SESSION_TMP_GC_PROC", string>) {
    for (const [k, v] of Object.entries(env)) {
      if (!resolve(v).startsWith(`${sb.root}/`)) throw new Error(`${k} が箱の外: ${v}`);
    }
    const argv = IMPL === "shell" ? [join(REPO, "bin", "session-tmp-gc"), "--yes"] : hookCommand(sb, "session-tmpdir", "__sweep");
    return run(sb, argv, { env });
  }

  test("記録の pid が同じ起動時刻で生きているセッションは残し、記録が無い・pid が死んでいる・起動時刻が違うセッションは消す", async () => {
    // sweep を直に叩くので、裏の sweep の log は出ない
    sweeps = false;
    const root = sb.path("gcroot");
    const sessions = sb.path("registry");
    const proc = fakeProc();
    mkdirSync(sessions);
    /** /proc/<pid>/stat の 22 番目が起動時刻 */
    const alive = (pid: number, start: string) => {
      mkdirSync(join(proc, String(pid)));
      writeFileSync(join(proc, String(pid), "stat"), `${pid} (a b) S ${"0 ".repeat(18)}${start} 0\n`);
    };
    const session = (record?: { pid: number; procStart: string }) => {
      const sid = newSessionId();
      if (record) writeFileSync(join(sessions, `${record.pid}.json`), JSON.stringify({ sessionId: sid, ...record }));
      return mkSession(root, sid);
    };
    alive(100, "111");
    alive(300, "999");
    const dirs = {
      running: session({ pid: 100, procStart: "111" }),
      deadPid: session({ pid: 200, procStart: "222" }),
      reusedPid: session({ pid: 300, procStart: "333" }),
      unrecorded: session(),
    };

    const r = await sweep({ SESSION_TMP_GC_ROOT: root, SESSION_TMP_GC_SESSIONS: sessions, SESSION_TMP_GC_PROC: proc });

    const left = Object.fromEntries(
      Object.entries(dirs).map(([name, d]) => [name, [existsSync(join(d.h, "scratchpad", "f")), existsSync(join(d.t, "sub", "f"))]]),
    );
    expect(left).toEqual({ running: [true, true], deadPid: [false, false], reusedPid: [false, false], unrecorded: [false, false] });
    expect([r.exitCode, r.stderr]).toEqual([0, ""]);
    expect(r.stdout).toContain("removed: 6 session dir(s), 1 live session(s) spared");
  });
});

describe("sweep の HOME", () => {
  bunOnly("HOME が無ければ sessions は passwd の home の下を読む", async () => {
    const home = Bun.spawnSync(["getent", "passwd", String(process.getuid?.())]).stdout.toString().trim().split(":")[5];
    // sweep を直に叩くので、裏の sweep の log は出ない
    sweeps = false;
    // claude が居る偽の /proc。どの session も生きていないので、何も消さずに理由を出して止まる
    const proc = fakeProc();
    mkdirSync(join(proc, "7"), { recursive: true });
    writeFileSync(join(proc, "7", "comm"), "claude\n");
    mkdirSync(sb.path("gcroot"), { recursive: true });
    const r = await run(sb, hookCommand(sb, "session-tmpdir", "__sweep"), {
      env: { HOME: undefined, SESSION_TMP_GC_ROOT: sb.path("gcroot"), SESSION_TMP_GC_PROC: proc },
    });
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toContain(` ${home}/.claude/sessions`);
  });
});
