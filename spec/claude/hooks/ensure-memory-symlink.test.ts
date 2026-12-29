// SessionStart: cwd の memory dir (~/.claude/projects/<encoded-cwd>/memory) を memory clone の memory/<repo> に向ける。
// 張れば別の cwd の同じ repo と memory を共有でき、git にも載る。張れないと memory はその cwd に閉じて誰も回収しない
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, gitInit, isSymlink, memoryLink, plantBins, put, resolveLink } from "../../lib/repo-helpers.ts";
import { REPO } from "../../lib/repo.ts";
import { run } from "../../lib/run.ts";
import { Sandbox } from "../../lib/sandbox.ts";
import { bunOnly, hookCommand } from "../../lib/targets.ts";

let sb: Sandbox;
let live: string;
let mc: string;
let work: string;
let link: string;

// live clone: ~/.claude/CLAUDE.md が指す repo。bin/ には REPO の cc-path を写す (memory clone の解決はそこに任せている)
function makeLive(bins: string[] = ["cc-path"]): string {
  const dir = gitInit(sb, sb.path("live"));
  writeFileSync(join(dir, "CLAUDE.global.md"), "x\n");
  for (const b of bins) put(join(dir, "bin", b), readFileSync(join(REPO, "bin", b), "utf8"));
  for (const b of bins) Bun.spawnSync(["chmod", "+x", join(dir, "bin", b)]);
  put(join(dir, "memory", "vault", "MEMORY.md"), "- live idx\n");
  symlinkSync(join(dir, "CLAUDE.global.md"), join(sb.home, ".claude", "CLAUDE.md"));
  return dir;
}

function makeMc(): string {
  const dir = gitInit(sb, sb.path("mc"));
  mkdirSync(join(dir, "memory"), { recursive: true });
  return dir;
}

const hook = (env: Record<string, string | undefined> = {}, cwd?: string) =>
  run(sb, hookCommand(sb, "ensure-memory-symlink"), {
    stdin: { session_id: "x", hook_event_name: "SessionStart", source: "startup" },
    env: { CC_MEMORY_CLONE: mc, CLAUDE_PROJECT_DIR: work, ...env },
    ...(cwd ? { cwd } : {}),
  });

/**
 * p を辿った先が want を辿った先と同じで、実在する。resolveLink は辿れないと undefined を返すので、
 * 両方 undefined で一致したことにしない
 */
function expectSameTarget(p: string, want: string): void {
  const got = resolveLink(p);
  const exp = resolveLink(want);
  expect(exp).toBeDefined();
  expect(got).toBeDefined();
  expect(got).toBe(exp);
  expect(existsSync(p)).toBe(true);
}

beforeEach(() => {
  sb = new Sandbox();
  live = makeLive();
  mc = makeMc();
  work = gitInit(sb, sb.path("work"), { origin: "https://github.com/x/vault.git" });
  link = memoryLink(sb, work);
});
afterEach(() => sb.dispose());

describe("ensure-memory-symlink: 張る", () => {
  test("link が無ければ memory clone の memory/<repo> に張り、canonical が無ければ MEMORY.md ごと作る", async () => {
    const r = await hook();
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(isSymlink(link)).toBe(true);
    expectSameTarget(link, join(mc, "memory", "vault"));
    expect(readFileSync(join(mc, "memory", "vault", "MEMORY.md"), "utf8")).toBe(
      "- (まだ memory はありません。vault の作業で得た知見をここに追加します)\n",
    );
    expect(r.stderr).toBe(`memory: linked ${link} -> ${join(mc, "memory", "vault")}\n`);
  });

  test("canonical の MEMORY.md が既にあれば上書きしない", async () => {
    put(join(mc, "memory", "vault", "MEMORY.md"), "- keep\n");
    await hook();
    expect(readFileSync(join(mc, "memory", "vault", "MEMORY.md"), "utf8")).toBe("- keep\n");
    expectSameTarget(link, join(mc, "memory", "vault"));
  });

  test("repo 名は origin の basename (.git を外す。owner や path は見ない)", async () => {
    git(sb, ["-C", work, "remote", "set-url", "origin", "git@github.com:other-owner/vault"]);
    await hook();
    expectSameTarget(link, join(mc, "memory", "vault"));
  });

  test("CLAUDE_PROJECT_DIR が無ければ PWD の memory を張る", async () => {
    await hook({ CLAUDE_PROJECT_DIR: undefined }, work);
    expectSameTarget(link, join(mc, "memory", "vault"));
  });

  test("origin の無い cwd (Google Drive のマウント点など) は home バケットに張る", async () => {
    const nogit = sb.path("nogit");
    mkdirSync(nogit);
    await hook({ CLAUDE_PROJECT_DIR: nogit });
    expectSameTarget(memoryLink(sb, nogit), join(mc, "memory", "home"));
  });

  test("中身の無い実体ディレクトリは symlink に置き換える", async () => {
    mkdirSync(link, { recursive: true });
    await hook();
    expect(isSymlink(link)).toBe(true);
    expectSameTarget(link, join(mc, "memory", "vault"));
  });

  test("memory clone が無いホストでは live clone の memory/<repo> に張り、2 回目もそのまま", async () => {
    for (let i = 0; i < 2; i++) {
      const r = await hook({ CC_MEMORY_CLONE: sb.path("none") });
      expect(r.exitCode).toBe(0);
      expectSameTarget(link, join(live, "memory", "vault"));
    }
  });
});

describe("ensure-memory-symlink: 張り替える / 触らない", () => {
  test("live clone の memory を指したままの link は memory clone に張り替える", async () => {
    mkdirSync(join(link, ".."), { recursive: true });
    symlinkSync(join(live, "memory", "vault"), link);
    await hook();
    expectSameTarget(link, join(mc, "memory", "vault"));
  });

  test("memory clone 内の別バケット (rename 前の名前など) を指す link は canonical に張り替える", async () => {
    mkdirSync(join(mc, "memory", "other"), { recursive: true });
    mkdirSync(join(link, ".."), { recursive: true });
    symlinkSync(join(mc, "memory", "other"), link);
    await hook();
    expectSameTarget(link, join(mc, "memory", "vault"));
  });

  test("既に canonical を指していれば何もしない (何も言わない)", async () => {
    await hook();
    const r = await hook();
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toBe("");
    expectSameTarget(link, join(mc, "memory", "vault"));
  });

  test("向け先の消えた link は canonical に張り替える", async () => {
    mkdirSync(join(link, ".."), { recursive: true });
    symlinkSync(sb.path("gone"), link);
    await hook();
    expectSameTarget(link, join(mc, "memory", "vault"));
  });

  test("別の場所を意図的に指している link は触らない", async () => {
    const elsewhere = sb.path("elsewhere");
    mkdirSync(elsewhere);
    mkdirSync(join(link, ".."), { recursive: true });
    symlinkSync(elsewhere, link);
    const r = await hook();
    expect(r.exitCode).toBe(0);
    expectSameTarget(link, elsewhere);
  });

  test("中身のある実体ディレクトリは触らず、手でマージするよう stderr で伝える", async () => {
    put(join(link, "x.md"), "keep\n");
    const r = await hook();
    expect(r.exitCode).toBe(0);
    expect(lstatSync(link).isDirectory()).toBe(true);
    expect(readFileSync(join(link, "x.md"), "utf8")).toBe("keep\n");
    expect(r.stderr).toContain(`memory: ${link} has content and is not a symlink; merge into ${join(mc, "memory", "vault")} manually`);
  });
});

// Claude Code の encoded-cwd は / . _ 以外の記号 (空白など) も - にするはずだが、hook は / . _ だけを置き換える
test.todo("空白などを含む cwd の encoded-cwd が Claude Code の project dir 名と一致するか (未確認。食い違えば link が別の dir に張られる)");

describe("ensure-memory-symlink: 何もしない条件", () => {
  test("~/.claude/CLAUDE.md が無い (live clone が分からない) なら何もせず exit 0", async () => {
    Bun.spawnSync(["rm", join(sb.home, ".claude", "CLAUDE.md")]);
    const r = await hook();
    expect(r.exitCode).toBe(0);
    expect(r.stdout + r.stderr).toBe("");
    expect(existsSync(link)).toBe(false);
  });

  test("live clone に cc-path が無ければ何もしない", async () => {
    Bun.spawnSync(["rm", join(live, "bin", "cc-path")]);
    const r = await hook();
    expect(r.exitCode).toBe(0);
    expect(existsSync(link)).toBe(false);
  });

  test("cwd が存在しなければ何もしない", async () => {
    const r = await hook({ CLAUDE_PROJECT_DIR: sb.path("missing") });
    expect(r.exitCode).toBe(0);
    expect(existsSync(join(sb.home, ".claude", "projects"))).toBe(false);
  });
});

describe("ensure-memory-symlink: repo ごとのローカル規約", () => {
  // local-rules-link は REPO の bin から live clone に写して使う。規約本文は SessionStart の stdout で context に入る
  beforeEach(() => {
    for (const b of ["local-rules-link"]) {
      put(join(live, "bin", b), readFileSync(join(REPO, "bin", b), "utf8"));
      Bun.spawnSync(["chmod", "+x", join(live, "bin", b)]);
    }
    put(join(live, "local-rules", "vault.md"), "# vault rules\n- 本文\n");
  });

  test("新しく張ったセッションには規約の本文を出し、2 回目は何も出さない", async () => {
    put(join(work, ".git", "info", "exclude"), ".claude/\n");
    const r1 = await hook();
    expect(r1.exitCode).toBe(0);
    expectSameTarget(join(work, ".claude", "CLAUDE.md"), join(live, "local-rules", "vault.md"));
    expect(r1.stdout).toStartWith(`# ローカル規約 (${join(live, "local-rules", "vault.md")}。`);
    expect(r1.stdout).toEndWith("# vault rules\n- 本文\n");
    const r2 = await hook();
    expect(r2.stdout).toBe("");
  });

  test("gitignore されていない repo には張らず、本文だけ出す", async () => {
    const r = await hook();
    expect(existsSync(join(work, ".claude", "CLAUDE.md"))).toBe(false);
    expect(r.stdout).toContain("# vault rules");
    // memory の link はそれとは別に張る
    expectSameTarget(link, join(mc, "memory", "vault"));
  });

  test("規約の無い repo では何も出さない", async () => {
    git(sb, ["-C", work, "remote", "set-url", "origin", "https://github.com/x/other.git"]);
    const r = await hook();
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(existsSync(join(work, ".claude", "CLAUDE.md"))).toBe(false);
    // hook は最後まで回っている: memory の link はこの repo (other) のバケットに張る
    expectSameTarget(link, join(mc, "memory", "other"));
  });
});

describe("ensure-memory-symlink: live clone を引けないときは cwd の repo を使わない", () => {
  let dir: string;
  let ran: () => string[];
  beforeEach(() => {
    dir = gitInit(sb, sb.path("trap"), { origin: "https://github.com/x/vault.git" });
    put(join(dir, "CLAUDE.global.md"), "");
    mkdirSync(join(dir, ".claude"));
    symlinkSync("../CLAUDE.global.md", join(dir, ".claude", "CLAUDE.md"));
    ran = plantBins(sb, dir, { "cc-path": `printf '%s\\n' "$CC_MEMORY_CLONE/memory"`, "local-rules-link": "" });
  });

  bunOnly("~/.claude/CLAUDE.md が無い・辿れないときは何も走らせず、link も張らずに exit 0", async () => {
    const md = join(sb.home, ".claude", "CLAUDE.md");
    const at = () => hook({ CLAUDE_PROJECT_DIR: dir }, dir);
    const quiet = async () => {
      const r = await at();
      expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", ""]);
      expect(ran()).toEqual([]);
      expect(existsSync(memoryLink(sb, dir))).toBe(false);
    };
    rmSync(md);
    await quiet();
    // 無いだけなら live clone は ~/.claude になる (readlink -f は末尾が無くても返す)。辿れなくするには、消えた dir を指す link にする
    symlinkSync(sb.path("gone", "CLAUDE.global.md"), md);
    await quiet();
    // 同じ repo を CLAUDE.md が指せば、置いた道具が走って link が張られる
    rmSync(md);
    symlinkSync(join(dir, "CLAUDE.global.md"), md);
    await at();
    expect(ran()).toEqual(["local-rules-link", "cc-path"]);
    expectSameTarget(memoryLink(sb, dir), join(mc, "memory", "vault"));
  });

  bunOnly("HOME が相対なら、cwd から CLAUDE.md を辿れても何も走らせず exit 0", async () => {
    const at = (home: string) => hook({ CLAUDE_PROJECT_DIR: dir, HOME: home }, dir);
    const r = await at(".");
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", ""]);
    expect(ran()).toEqual([]);
    expect(existsSync(join(dir, ".claude", "projects"))).toBe(false);
    // 同じ dir を絶対パスの HOME にすれば、置いた道具は走る
    await at(dir);
    expect(ran()).toEqual(["local-rules-link", "cc-path"]);
  });
});
