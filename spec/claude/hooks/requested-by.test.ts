// requested-by: 起動元が env CCX_REQUESTED_BY で渡した <host>:<親 session id> を、子セッション自身の
// ccx metadata requested-by に書く。書き込みは切り離して走るので、ccx の呼び出しは待って見る。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { settle, waitFor } from "../../lib/collect-helpers.ts";
import { newSessionId, sessionStart } from "../../lib/payload.ts";
import { run } from "../../lib/run.ts";
import { Sandbox, shq } from "../../lib/sandbox.ts";
import { hookCommand } from "../../lib/targets.ts";

let sb: Sandbox;
beforeEach(() => {
  sb = new Sandbox();
});
afterEach(() => sb.dispose());

const PARENT = "h1:11111111-2222-4333-8444-555555555555";
const logPath = () => sb.path("home", ".claude", "requested-by.log");
const readLog = () => (existsSync(logPath()) ? readFileSync(logPath(), "utf8") : "");
const logLines = () => readLog().split("\n").filter((l) => l !== "");
const TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/**
 * 入っているロケールのうち、bash の [[ =~ ]] で é が [A-Za-z] に当たるもの (緩い範囲を持つもの)。無ければ undefined。
 * 名前だけで決めない: 入っていなければ黙って C に落ちる
 */
const LOOSE_LOCALE: string | undefined = (() => {
  const listed = Bun.spawnSync(["locale", "-a"], { stderr: "ignore" });
  const names = listed.success ? listed.stdout.toString().split("\n").filter((l) => /utf-?8/i.test(l)) : [];
  for (const loc of ["en_US.UTF-8", ...names]) {
    const r = Bun.spawnSync(["bash", "-c", "[[ $1 =~ ^[A-Za-z]$ ]]", "_", "é"], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: loc, LANG: loc },
      stdout: "ignore",
      stderr: "ignore",
    });
    if (r.exitCode === 0) return loc;
  }
  return undefined;
})();

const hook = (stdin: string | object, env: Record<string, string | undefined>) =>
  run(sb, hookCommand(sb, "requested-by"), { stdin, env });

describe("requested-by: 書く", () => {
  test("source=startup なら ccx session meta set requested-by=<値> <id> を呼ぶ", async () => {
    sb.stub("ccx");
    const p = sessionStart("startup");
    const r = await hook(p, { CCX_REQUESTED_BY: PARENT });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(await waitFor(() => sb.calls("ccx").length > 0)).toBe(true);
    expect(sb.calls("ccx").map((c) => c.argv)).toEqual([["session", "meta", "set", `requested-by=${PARENT}`, p.session_id]]);
    expect(existsSync(logPath())).toBe(false);
  });

  test("uuid の大文字は通し、id 側だけ小文字にする (host はそのまま)", async () => {
    sb.stub("ccx");
    const p = sessionStart("startup");
    await hook(p, { CCX_REQUESTED_BY: "H1:ABCDEF12-2222-4333-8444-555555555555" });
    expect(await waitFor(() => sb.calls("ccx").length > 0)).toBe(true);
    expect(sb.calls("ccx")[0]!.argv[3]).toBe("requested-by=H1:abcdef12-2222-4333-8444-555555555555");
  });

  test("ccx が遅くても hook はすぐ戻り、書き込みは後で終わる", async () => {
    const done = sb.path("ccx-done");
    sb.stub("ccx", { body: `sleep 1.5; : > ${shq(done)}` });
    const r = await hook(sessionStart("startup"), { CCX_REQUESTED_BY: PARENT });
    // Claude Code は hook の stdout を EOF まで読むので、切り離した側が掴んだままだと待たされる
    expect(r.durationMs).toBeLessThan(1000);
    expect(r.stdout).toBe("");
    expect(existsSync(done)).toBe(false);
    expect(await waitFor(() => existsSync(done), 3000)).toBe(true);
  });

  test("入力の session_id のセッションに書く", async () => {
    sb.stub("ccx");
    const a = newSessionId();
    const b = newSessionId();
    await hook(sessionStart("startup", { session_id: a }), { CCX_REQUESTED_BY: PARENT });
    await hook(sessionStart("startup", { session_id: b }), { CCX_REQUESTED_BY: PARENT });
    expect(await waitFor(() => sb.calls("ccx").length === 2)).toBe(true);
    expect(sb.calls("ccx").map((c) => c.argv[4]).sort()).toEqual([a, b].sort());
  });
});

describe("requested-by: 書かない", () => {
  test("env が無ければ何もしない", async () => {
    sb.stub("ccx");
    const r = await hook(sessionStart("startup"), {});
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    await settle();
    expect(sb.calls("ccx")).toHaveLength(0);
    expect(existsSync(logPath())).toBe(false);
  });

  // 同じプロセスで開いた別セッションにも env は残る。startup 以外で書くと別セッションの依頼元を上書きする
  test.each(["resume", "fork", "clear", "compact"])("source=%s では env があっても書かない", async (src) => {
    sb.stub("ccx");
    const r = await hook({ ...sessionStart("startup"), source: src }, { CCX_REQUESTED_BY: PARENT });
    expect(r.exitCode).toBe(0);
    await settle();
    expect(sb.calls("ccx")).toHaveLength(0);
    expect(existsSync(logPath())).toBe(false);
  });
});

describe("requested-by: 書けないときは exit 0 で log に 1 行残す", () => {
  test.each([
    ["空の stdin", ""],
    ["JSON でない", "not json"],
  ])("%s", async (_label, stdin) => {
    sb.stub("ccx");
    const r = await hook(stdin, { CCX_REQUESTED_BY: PARENT });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    const lines = logLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]!.split("\t")).toEqual([expect.stringMatching(TS), "failed", "cannot parse hook input (jq)", PARENT]);
    await settle();
    expect(sb.calls("ccx")).toHaveLength(0);
  });

  test("値の改行・タブは潰して 1 行 4 列にする (読めない入力)", async () => {
    await hook("not json", { CCX_REQUESTED_BY: "x\ty\nz" });
    const lines = logLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]!.split("\t")).toHaveLength(4);
  });

  test("session_id が無ければ書かずに log に残す (改行入りの値でも 1 行)", async () => {
    sb.stub("ccx");
    const r = await hook({ source: "startup", session_id: "" }, { CCX_REQUESTED_BY: "x\ny" });
    expect(r.exitCode).toBe(0);
    const lines = logLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]!.split("\t").slice(1)).toEqual(["failed", "no session_id in hook input", "x y"]);
    await settle();
    expect(sb.calls("ccx")).toHaveLength(0);
  });

  const rejects = async (value: string, env: Record<string, string> = {}) => {
    sb.stub("ccx");
    const p = sessionStart("startup");
    const r = await hook(p, { CCX_REQUESTED_BY: value, ...env });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    const lines = logLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]!.split("\t").slice(1)).toEqual(["failed", p.session_id, `malformed value ${value}`]);
    await settle();
    expect(sb.calls("ccx")).toHaveLength(0);
  };

  test.each([
    "garbage",
    "h1:zzzzzzzz-2222-4333-8444-555555555555",
    "d 1:11111111-2222-4333-8444-555555555555",
    "a:b:11111111-2222-4333-8444-555555555555",
    "h1:11111111-2222-4333-8444-555555555555x",
    "é:11111111-2222-4333-8444-555555555555",
  ])("形の違う値 (%s) は書かずに log に残す", async (value) => {
    await rejects(value);
  });

  // 緩い UTF-8 ロケールでは é が [A-Za-z] に当たる。ロケールに依らず弾くこと。
  // 入っていないロケールを LC_ALL に渡すと glibc は黙って C に落ち、é を試さずに通ってしまうので、
  // é が本当に [A-Za-z] に当たるロケールが入っているときだけ流す
  test.skipIf(LOOSE_LOCALE === undefined)(
    `é が [A-Za-z] に当たるロケール (${LOOSE_LOCALE ?? "入っていないので skip"}) でも é の値は弾く`,
    async () => {
      const loc = LOOSE_LOCALE as string;
      await rejects("é:11111111-2222-4333-8444-555555555555", { LC_ALL: loc, LANG: loc });
    },
  );

  test("改行・タブ入りの値でも log は 1 行 4 列", async () => {
    await hook(sessionStart("startup"), { CCX_REQUESTED_BY: "bad\tvalue\nsecond" });
    const lines = logLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]!.split("\t")).toHaveLength(4);
  });

  test("ccx が失敗したら、複数行の stderr を 1 行に潰して理由ごと残す", async () => {
    sb.stub("ccx", { stderr: "boom\n\tbang\n", exit: 1 });
    const p = sessionStart("startup");
    const r = await hook(p, { CCX_REQUESTED_BY: PARENT });
    expect(r.exitCode).toBe(0);
    expect(await waitFor(() => logLines().length > 0)).toBe(true);
    const lines = logLines();
    expect(lines).toHaveLength(1);
    const cols = lines[0]!.split("\t");
    expect(cols.slice(0, 4)).toEqual([expect.stringMatching(TS), "failed", p.session_id, PARENT]);
    expect(cols).toHaveLength(5);
    expect(cols[4]).toContain("boom");
    expect(cols[4]).toContain("bang");
  });

  // 末尾の改行を `\n+$` で落とすと、改行の並びの後ろに別の字がある stderr で 2 乗の時間になる
  test("ccx の stderr に改行が 20 万個並んでも 5 秒未満で log に残し、末尾の改行だけを落とす", async () => {
    const err = sb.write("ccx-stderr", `boom${"\n".repeat(200_000)}bang\n\n`);
    sb.stub("ccx", { body: `cat ${shq(err)} >&2; exit 1` });
    await hook(sessionStart("startup"), { CCX_REQUESTED_BY: PARENT });
    expect(await waitFor(() => readLog().endsWith("\n"), 5000)).toBe(true);
    expect(readLog()).toContain("boom");
    expect(readLog()).toEndWith("bang\n");
  }, 60_000);

  test("~/.claude が無くても log を作って書く", async () => {
    const home = sb.path("home2");
    await hook({ source: "startup", session_id: "" }, { CCX_REQUESTED_BY: PARENT, HOME: home });
    expect(readFileSync(`${home}/.claude/requested-by.log`, "utf8")).toContain("no session_id in hook input");
  });
});
