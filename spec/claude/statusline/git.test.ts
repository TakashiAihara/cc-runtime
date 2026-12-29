// git の行 (🐙 🌿)。本物の git で箱の中に repo を作り、数と色を外から見る
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Sandbox } from "../../lib/sandbox.ts";
import { Box, C, git, gitRepo } from "../../lib/statusline-helpers.ts";

let box: Box;
beforeEach(() => {
  box = new Box(new Sandbox());
});
afterEach(() => box.dispose());

const inDir = (dir: string) => box.input({ workspace: { current_dir: dir, project_dir: dir } });

describe("branch と作業ツリーの状態", () => {
  test("きれいな repo は 🌿 branch だけ", async () => {
    const dir = gitRepo(box.sb, "proj", "feature/x");
    const r = await box.render(inDir(dir));
    expect(r.line("🐙")).toBe("🐙 proj 🌿 feature/x");
  });

  test("staged / modified / untracked を [+n~n?n] で色分けして出す", async () => {
    const dir = gitRepo(box.sb);
    for (const f of ["a", "b"]) {
      writeFileSync(join(dir, f), "1\n");
      git(box.sb, dir, "add", f);
    }
    appendFileSync(join(dir, "README"), "more\n");
    for (const f of ["u1", "u2", "u3"]) writeFileSync(join(dir, f), "1\n");
    const r = await box.render(inDir(dir));
    expect(r.line("🐙")).toBe("🐙 repo 🌿 main [+2~1?3]");
    expect(r.stdout).toContain(`[${C.green}+2${C.off}${C.base}${C.yellow}~1${C.off}${C.base}${C.red}?3${C.off}${C.base}]`);
  });

  test("upstream との差は ↑ahead ↓behind (cyan / magenta)", async () => {
    const origin = box.sb.path("work", "origin.git");
    git(box.sb, box.sb.path(), "init", "-q", "--bare", "-b", "main", origin);
    const dir = gitRepo(box.sb);
    git(box.sb, dir, "remote", "add", "origin", origin);
    git(box.sb, dir, "push", "-q", "-u", "origin", "main");
    // origin を 2 つ進め、手元は 1 つ進める
    const other = box.sb.path("work", "other");
    git(box.sb, box.sb.path(), "clone", "-q", origin, other);
    for (const n of ["1", "2"]) {
      writeFileSync(join(other, n), n);
      git(box.sb, other, "add", n);
      git(box.sb, other, "commit", "-q", "-m", n);
    }
    git(box.sb, other, "push", "-q", "origin", "main");
    git(box.sb, dir, "fetch", "-q");
    writeFileSync(join(dir, "mine"), "m");
    git(box.sb, dir, "add", "mine");
    git(box.sb, dir, "commit", "-q", "-m", "mine");
    const r = await box.render(inDir(dir));
    expect(r.line("🐙")).toContain("🌿 main [↑1↓2]");
    expect(r.stdout).toContain(`${C.cyan}↑1${C.off}`);
    expect(r.stdout).toContain(`${C.magenta}↓2${C.off}`);
  });

  test("worktree では [wt:<名前>] を足す", async () => {
    const dir = gitRepo(box.sb);
    const wt = box.sb.path("work", "wt-a");
    git(box.sb, dir, "worktree", "add", "-q", "-b", "side", wt);
    const r = await box.render(inDir(wt));
    expect(r.line("🐙")).toBe("🐙 wt-a 🌿 side [wt:wt-a]");
  });

  test("detached HEAD は 🌿 を出さない", async () => {
    const dir = gitRepo(box.sb);
    git(box.sb, dir, "checkout", "-q", "--detach");
    const r = await box.render(inDir(dir));
    expect(r.line("🐙")).toBe("🐙 repo");
  });

  test("git repo の外では 🌿 も 🐇 の行も出さない", async () => {
    const plain = box.sb.path("work", "plain");
    mkdirSync(plain, { recursive: true });
    const r = await box.render(inDir(plain));
    expect(r.line("🐙")).toBe("🐙 plain");
    expect(r.line("🐇")).toBeUndefined();
  });
});

describe("進行中の操作と stash", () => {
  test("merge の途中は ⚠️ MERGE (赤の太字)", async () => {
    const dir = gitRepo(box.sb);
    git(box.sb, dir, "checkout", "-q", "-b", "b");
    writeFileSync(join(dir, "README"), "b\n");
    git(box.sb, dir, "commit", "-q", "-am", "b");
    git(box.sb, dir, "checkout", "-q", "main");
    writeFileSync(join(dir, "README"), "main\n");
    git(box.sb, dir, "commit", "-q", "-am", "m");
    try {
      git(box.sb, dir, "merge", "-q", "b");
    } catch {
      // 衝突させるのが目的
    }
    // Claude Code は statusline を session の dir で起こす
    const r = await box.render(inDir(dir), { cwd: dir });
    expect(r.line("🐙")).toContain(" ⚠️ MERGE");
    expect(r.stdout).toContain(`⚠️ ${C.red}${C.bold}MERGE${C.off}`);
  });

  // 疑わしい: rev-parse --git-dir は repo の根では相対 (.git) を返し、それを描画の cwd から見ている
  test.todo("描画の cwd が repo と違っても (cd した後など) merge の途中を ⚠️ MERGE で出す");

  test("stash があれば 📦 件数", async () => {
    const dir = gitRepo(box.sb);
    for (const n of ["1", "2"]) {
      writeFileSync(join(dir, "README"), `${n}\n`);
      git(box.sb, dir, "stash", "-q");
    }
    const r = await box.render(inDir(dir));
    expect(r.line("🐙")).toEndWith(" 📦 2");
  });
});

describe("L0 の PR の進行状態 (PR が無いとき)", () => {
  test("既定ブランチ (origin/HEAD が無ければ main) では 🔨 を出さない", async () => {
    const dir = gitRepo(box.sb, "repo", "main");
    const r = await box.render(inDir(dir));
    expect(r.lines[0]).not.toContain("🔨");
  });

  test("既定以外のブランチでは 🔨", async () => {
    const dir = gitRepo(box.sb, "repo", "topic");
    const r = await box.render(inDir(dir));
    expect(r.lines[0]).toEndWith("🔨");
  });

  test("origin/HEAD があればそれを既定ブランチとして扱う", async () => {
    const origin = box.sb.path("work", "origin.git");
    git(box.sb, box.sb.path(), "init", "-q", "--bare", "-b", "trunk", origin);
    const dir = gitRepo(box.sb, "repo", "trunk");
    git(box.sb, dir, "remote", "add", "origin", origin);
    git(box.sb, dir, "push", "-q", "-u", "origin", "trunk");
    git(box.sb, dir, "remote", "set-head", "origin", "trunk");
    expect((await box.render(inDir(dir))).lines[0]).not.toContain("🔨");
    git(box.sb, dir, "checkout", "-q", "-b", "main");
    expect((await box.render(inDir(dir))).lines[0]).toEndWith("🔨");
  });

  test("git repo の外でも 🔨 を出す", async () => {
    const r = await box.render(box.input());
    expect(r.lines[0]).toEndWith("🔨");
  });
});

describe("CodeRabbit の行 (🐇)", () => {
  test("cr が無い機械では git repo の中で cr:cli? を赤で出す", async () => {
    const dir = gitRepo(box.sb);
    const r = await box.render(inDir(dir));
    expect(r.line("🐇")).toBe("🐇 cr:cli?");
    expect(r.stdout).toContain(`cr:${C.red}cli?${C.off}`);
  });
});
