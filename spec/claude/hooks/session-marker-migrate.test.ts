// SessionStart (切り離して呼ぶ): 旧形式の session marker (~/.claude/sessions/<id>/<name> の空ファイル) を ccx に写して消す。
// 写せないまま消すと reaper の pinned などが黙って失われるので、写せたものだけを消す
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { newSessionId } from "../../lib/payload.ts";
import { put, read, stubCcx } from "../../lib/repo-helpers.ts";
import { run } from "../../lib/run.ts";
import { Sandbox } from "../../lib/sandbox.ts";
import { hookCommand, shellOnly } from "../../lib/targets.ts";

let sb: Sandbox;
let S: string;
let LOG: string;
let LOCK: string;
beforeEach(() => {
  sb = new Sandbox();
  S = join(sb.home, ".claude", "sessions");
  LOG = join(sb.home, ".claude", "session-marker-migrate.log");
  LOCK = join(sb.home, ".claude", ".marker-migrate.lock");
});
afterEach(() => sb.dispose());

const migrate = (env: Record<string, string> = {}) => run(sb, hookCommand(sb, "session-marker-migrate"), { env });
const old = (id: string, name: string, content = "") => put(join(S, id, name), content);
const logLines = () => read(LOG).split("\n").filter((l) => l !== "");
// argv は join せずに比べる。空白を含む値が 1 引数で渡ったか、分かれて渡ったかを区別する
const argvs = () => sb.calls("ccx").map((c) => c.argv);
const sorted = (xs: string[][]) => [...xs].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
// log の 1 行: <UTC 時刻>\t<結果>\t<詳細>
const TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

describe("session-marker-migrate: 写す", () => {
  test("done / pinned / retro-fork を ccx に写し、旧ファイルを消して migrated と記録する", async () => {
    stubCcx(sb);
    const a = newSessionId();
    old(a, "done");
    old(a, "pinned");
    old(a, "retro-fork", "done 2026-09-26T00:00:00Z compact#1 child /x/retro-ledger.md\n");
    const r = await migrate();
    expect(r.exitCode).toBe(0);
    expect(r.stdout + r.stderr).toBe("");
    expect(sorted(argvs())).toEqual(
      sorted([
        ["session", "mark", "archived", a],
        ["session", "meta", "set", "pinned", a],
        // 空白を含む値全体で 1 引数、その次が session id
        ["session", "meta", "set", "retro-fork=done 2026-09-26T00:00:00Z compact#1 child /x/retro-ledger.md", a],
      ]),
    );
    for (const n of ["done", "pinned", "retro-fork"]) expect(existsSync(join(S, a, n))).toBe(false);
    const lines = logLines();
    expect(lines).toHaveLength(3);
    for (const l of lines) {
      const [ts, result, f] = l.split("\t");
      expect(ts).toMatch(TS);
      expect(result).toBe("migrated");
      expect(f).toStartWith(join(S, a) + "/");
    }
  });

  test("廃止した印 (delete / editing-claude-config / retro) と空の retro-fork は写さず消し、dropped と記録する", async () => {
    stubCcx(sb);
    const a = newSessionId();
    const b = newSessionId();
    for (const n of ["delete", "editing-claude-config", "retro", "retro-fork"]) old(a, n);
    old(b, "delete");
    const r = await migrate();
    expect(r.exitCode).toBe(0);
    expect(sb.calls("ccx")).toEqual([]);
    expect(readdirSync(join(S, a))).toEqual([]);
    expect(readdirSync(join(S, b))).toEqual([]);
    const lines = logLines();
    expect(lines).toHaveLength(5);
    for (const l of lines) expect(l.split("\t")[1]).toBe("dropped");
    expect(lines.some((l) => l.endsWith(`\t${join(S, a, "retro-fork")}`))).toBe(true);
  });

  test("ccx の meta に写し済みの廃止した印は ccx で外し、残す印 (pinned) は触らない", async () => {
    stubCcx(sb);
    const b = newSessionId();
    for (const k of ["delete-on-end", "editing-claude-config", "retro", "pinned"]) old(b, join("meta", k));
    const r = await migrate();
    expect(r.exitCode).toBe(0);
    expect(sorted(argvs())).toEqual(
      sorted([
        ["session", "meta", "unset", "delete-on-end", b],
        ["session", "meta", "unset", "editing-claude-config", b],
        ["session", "meta", "unset", "retro", b],
      ]),
    );
    expect(existsSync(join(S, b, "meta", "pinned"))).toBe(true);
    expect(logLines().every((l) => l.split("\t")[1] === "dropped")).toBe(true);
    expect(logLines()).toHaveLength(3);
  });

  test("写す対象が無ければ ccx も log も触らない (2 回目は何もしない)", async () => {
    stubCcx(sb);
    const a = newSessionId();
    old(a, "pinned");
    await migrate();
    const before = read(LOG);
    const calls = sb.calls("ccx").length;
    const r = await migrate();
    expect(r.exitCode).toBe(0);
    expect(read(LOG)).toBe(before);
    expect(sb.calls("ccx")).toHaveLength(calls);
  });

  test("sessions dir が無ければ何もせず exit 0", async () => {
    const r = await migrate();
    expect(r.exitCode).toBe(0);
    expect(existsSync(LOG)).toBe(false);
  });

  test("深さの違うファイル (sessions/<id>/sub/pinned や sessions/pinned) は対象にしない", async () => {
    stubCcx(sb);
    const a = newSessionId();
    old(a, join("sub", "pinned"));
    put(join(S, "pinned"), "");
    await migrate();
    expect(sb.calls("ccx")).toEqual([]);
    expect(existsSync(join(S, a, "sub", "pinned"))).toBe(true);
    expect(existsSync(join(S, "pinned"))).toBe(true);
  });
});

describe("session-marker-migrate: 写せないとき", () => {
  test("ccx が失敗したら旧ファイルを残し failed と記録する。次の run はすぐ写し直せる (ロックを残さない)", async () => {
    stubCcx(sb, { exit: 1 });
    const a = newSessionId();
    old(a, "pinned");
    const r = await migrate();
    expect(r.exitCode).toBe(0);
    expect(existsSync(join(S, a, "pinned"))).toBe(true);
    const l = logLines().find((x) => x.split("\t")[1] === "failed");
    expect(l?.split("\t")[2]).toBe(join(S, a, "pinned"));
    // ロックが残っていれば、次の run は「別の run が回している」とみなして抜ける
    stubCcx(sb);
    const r2 = await migrate();
    expect(r2.exitCode).toBe(0);
    expect(existsSync(join(S, a, "pinned"))).toBe(false);
    expect(argvs().at(-1)).toEqual(["session", "meta", "set", "pinned", a]);
  });

  // ロックファイルの置き場所 (~/.claude/.marker-migrate.lock) は今の shell の作り
  shellOnly("ccx が失敗しても .marker-migrate.lock を残さない", async () => {
    stubCcx(sb, { exit: 1 });
    old(newSessionId(), "pinned");
    await migrate();
    expect(logLines().some((x) => x.split("\t")[1] === "failed")).toBe(true);
    expect(existsSync(LOCK)).toBe(false);
  });

  test("ccx が PATH に無ければ何も消さず、残した件数を skipped と記録する", async () => {
    const a = newSessionId();
    old(a, "pinned");
    old(a, "done");
    old(newSessionId(), join("meta", "retro"));
    const r = await migrate();
    expect(r.exitCode).toBe(0);
    expect(existsSync(join(S, a, "pinned"))).toBe(true);
    const lines = logLines();
    expect(lines).toHaveLength(1);
    const [ts, result, detail] = lines[0]!.split("\t");
    expect(ts).toMatch(TS);
    expect(result).toBe("skipped");
    expect(detail).toBe("ccx not on PATH (3 old markers left)");
  });
});

describe("session-marker-migrate: ロックと時間の上限", () => {
  // ロックを外から置くには置き場所 (~/.claude/.marker-migrate.lock) と形 (dir) を知っている必要がある。今の shell の作り
  shellOnly("30 分以内のロックがあれば別の run が回しているとみなして抜ける", async () => {
    stubCcx(sb);
    const a = newSessionId();
    old(a, "pinned");
    mkdirSync(LOCK, { recursive: true });
    await migrate();
    expect(existsSync(join(S, a, "pinned"))).toBe(true);
    expect(existsSync(LOCK)).toBe(true);
    expect(sb.calls("ccx")).toEqual([]);
  });

  shellOnly("30 分を超えたロックは落ちた run の残骸として取り直し、終われば消す", async () => {
    stubCcx(sb);
    const a = newSessionId();
    old(a, "pinned");
    mkdirSync(LOCK, { recursive: true });
    const t = new Date(Date.now() - 31 * 60 * 1000);
    utimesSync(LOCK, t, t);
    await migrate();
    expect(existsSync(join(S, a, "pinned"))).toBe(false);
    expect(existsSync(LOCK)).toBe(false);
  });

  test("上限 (MARKER_MIGRATE_MAX_SEC) を過ぎたら残りを次に回し、stopped を 1 行だけ記録する", async () => {
    stubCcx(sb);
    const a = newSessionId();
    old(a, "pinned");
    await migrate({ MARKER_MIGRATE_MAX_SEC: "0" });
    expect(existsSync(join(S, a, "pinned"))).toBe(true);
    const lines = logLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]!.split("\t")[1]).toBe("stopped");
    expect(lines[0]!.split("\t")[2]).toMatch(/^\d+ s elapsed, rest left for the next start$/);
    await migrate();
    expect(existsSync(join(S, a, "pinned"))).toBe(false);
  });

  test("廃止した key の掃除も上限で打ち切り、次の run で消す", async () => {
    stubCcx(sb);
    const b = newSessionId();
    old(b, join("meta", "retro"));
    await migrate({ MARKER_MIGRATE_MAX_SEC: "0" });
    expect(existsSync(join(S, b, "meta", "retro"))).toBe(true);
    expect(logLines().at(-1)?.split("\t")[1]).toBe("stopped");
    await migrate();
    expect(existsSync(join(S, b, "meta", "retro"))).toBe(false);
  });

  test("数でない上限は既定 (600 秒) に倒す", async () => {
    stubCcx(sb);
    const a = newSessionId();
    old(a, "pinned");
    await migrate({ MARKER_MIGRATE_MAX_SEC: "abc" });
    expect(existsSync(join(S, a, "pinned"))).toBe(false);
    expect(logLines().some((l) => l.split("\t")[1] === "stopped")).toBe(false);
  });

  test("廃止 key の掃除が遅くても、pinned の移行 (reaper が読む) を先に済ませる", async () => {
    // unset だけ 2 秒かかる ccx
    stubCcx(sb, { extra: '[ "$3" = unset ] && sleep 2' });
    const b = newSessionId();
    old(b, join("meta", "retro"));
    old(b, join("meta", "editing-claude-config"));
    old(b, "pinned");
    await migrate({ MARKER_MIGRATE_MAX_SEC: "1" });
    expect(existsSync(join(S, b, "pinned"))).toBe(false);
    expect(argvs()).toContainEqual(["session", "meta", "set", "pinned", b]);
    expect(argvs()[0]).toEqual(["session", "meta", "set", "pinned", b]);
    const lines = logLines();
    expect(lines.filter((l) => l.split("\t")[1] === "stopped")).toHaveLength(1);
    expect(lines.some((l) => l.split("\t")[1] === "dropped" && l.split("\t")[2]!.startsWith(join(S, b, "meta") + "/"))).toBe(true);
  });
});

// /.claude のある機械では本物を移行するので流さない
describe.skipIf(existsSync("/.claude"))("HOME が空", () => {
  test("/.claude/sessions を見るので、cwd の .claude/sessions は移行しない (対照: HOME がその場所なら移行する)", async () => {
    const id = newSessionId();
    const marker = join(S, id, "pinned");
    // stubCcx は "$HOME/.claude/sessions" に書くので、HOME が空だと / の直下に書く。ここでは呼ばれ方だけを残す偽物にする
    sb.stub("ccx");
    old(id, "pinned");
    const r = await run(sb, hookCommand(sb, "session-marker-migrate"), { cwd: sb.home, env: { HOME: "" } });
    expect(r.exitCode).toBe(0);
    expect(argvs()).toEqual([]);
    expect(existsSync(marker)).toBe(true);
    expect(existsSync(LOG)).toBe(false);
    await run(sb, hookCommand(sb, "session-marker-migrate"), { cwd: sb.home });
    expect(argvs()).toEqual([["session", "meta", "set", "pinned", id]]);
  });
});
