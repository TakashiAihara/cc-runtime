// 外の道具から取る値: claude auth / gh の PR と CI / rc-status / kaneo / MCP の channel / PSS。
// 道具は偽物で、居るときは値が出て、居ないときは黙って消える (または ? になる) ことを見る
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Sandbox } from "../../lib/sandbox.ts";
import { bunOnly, shellOnly } from "../../lib/targets.ts";
import { Box, C, git, gitRepo, stubGh } from "../../lib/statusline-helpers.ts";

let box: Box;
beforeEach(() => {
  box = new Box(new Sandbox());
});
afterEach(() => box.dispose());

describe("👤 claude auth の email", () => {
  test("claude auth status --json の email を 🤖 の行に出す", async () => {
    box.sb.stub("claude", { stdout: JSON.stringify({ email: "me@example.invalid", loggedIn: true }) });
    const r = await box.renderUntil(box.input(), (x) => x.plain.includes("👤"));
    expect(r.line("🤖")).toContain(" 👤 me@example.invalid ");
    expect(box.sb.calls("claude").map((c) => c.argv)).toEqual([["auth", "status", "--json"]]);
  });

  test("claude が無い機械では出さない", async () => {
    const i = box.input();
    await box.render(i);
    const r = await box.render(i);
    expect(r.plain).not.toContain("👤");
  });

  test("email が取れなければ出さない", async () => {
    box.sb.stub("claude", { stdout: "", exit: 1 });
    const i = box.input();
    await box.render(i);
    const r = await box.render(i);
    expect(r.plain).not.toContain("👤");
  });
});

describe("gh の PR と CI", () => {
  // /tmp のキャッシュ名は repo と branch から作られるので、repo 名をテストごとに変える
  const prRepo = (branch = "feat/x") => {
    const name = `r${crypto.randomUUID().slice(0, 12)}`;
    box.track(name);
    const dir = gitRepo(box.sb, "repo", "main");
    git(box.sb, dir, "checkout", "-q", "-b", branch);
    git(box.sb, dir, "remote", "add", "origin", `git@github.com:spec/${name}.git`);
    return { dir, slug: `spec/${name}`, input: box.input({ workspace: { current_dir: dir, project_dir: dir } }) };
  };
  const pr = (over: Record<string, unknown> = {}) => ({
    number: 7,
    state: "OPEN",
    isDraft: false,
    baseRefName: "main",
    milestone: { title: "v1" },
    title: "Add thing",
    latestReviews: [],
    ...over,
  });

  test("base ref と milestone を 🌿 の後ろに、題を 🔀 の行に出す", async () => {
    const { input, slug } = prRepo();
    stubGh(box.sb, { prs: [pr()] });
    const r = await box.renderUntil(input, (x) => x.line("🔀") !== undefined);
    expect(r.line("🐙")).toStartWith("🐙 repo 🌿 feat/x → main 🎯 v1");
    expect(r.line("🔀")).toBe("🔀 Add thing");
    const list = box.sb.calls("gh").find((c) => c.argv[1] === "list");
    expect(list?.argv).toEqual(expect.arrayContaining(["--repo", slug, "--head", "feat/x"]));
  });

  test("🔀 の行は 🐙 の直後", async () => {
    const { input } = prRepo();
    stubGh(box.sb, { prs: [pr()] });
    const r = await box.renderUntil(input, (x) => x.line("🔀") !== undefined);
    expect(r.lines.indexOf(r.line("🔀") ?? "")).toBe(r.lines.indexOf(r.line("🐙") ?? "") + 1);
  });

  test("題の \\ は文字どおり出す (\\c で行が途切れない)", async () => {
    const { input } = prRepo();
    stubGh(box.sb, { prs: [pr({ title: "a\\cb \\n c" })] });
    const r = await box.renderUntil(input, (x) => x.line("🔀") !== undefined);
    expect(r.line("🔀")).toBe("🔀 a\\cb \\n c");
    expect(r.line("🤖")).toBeDefined();
  });

  test.each([
    ["pass だけ", [{ bucket: "pass" }], "✅"],
    ["fail がある", [{ bucket: "pass" }, { bucket: "fail" }], "❌"],
    ["pending がある", [{ bucket: "pass" }, { bucket: "pending" }], "🟡"],
  ])("CI: %s → %s", async (_l, checks, mark) => {
    const { input } = prRepo();
    stubGh(box.sb, { prs: [pr()], checks });
    const r = await box.renderUntil(input, (x) => /[✅❌🟡]/u.test(x.line("🐙") ?? ""), { max: 5 });
    expect(r.line("🐙")).toEndWith(`🎯 v1 ${mark}`);
  });

  test("checks が 0 件なら CI の印を出さない", async () => {
    const { input } = prRepo();
    stubGh(box.sb, { prs: [pr()], checks: [] });
    const r = await box.renderUntil(input, (x) => x.line("🔀") !== undefined);
    const again = await box.render(input);
    expect(again.line("🐙")).toBe("🐙 repo 🌿 feat/x → main 🎯 v1");
    expect(r.exitCode).toBe(0);
  });

  test.each([
    ["merged", { state: "MERGED" }, "✅"],
    ["closed", { state: "CLOSED" }, "✅"],
    ["draft", { isDraft: true }, "📝"],
    ["人の approve", { latestReviews: [{ author: { login: "alice" }, state: "APPROVED", submittedAt: "2026-01-01T00:00:00Z" }] }, "🟢"],
    // bot のレビューは人のレビューに数えない
    ["bot だけの approve", { latestReviews: [{ author: { login: "coderabbitai" }, state: "APPROVED", submittedAt: "2026-01-01T00:00:00Z" }] }, "👀"],
    ["[bot] の approve", { latestReviews: [{ author: { login: "foo[bot]" }, state: "APPROVED", submittedAt: "2026-01-01T00:00:00Z" }] }, "👀"],
    ["レビュー無し", {}, "👀"],
  ])("L0 の進行状態: %s → %s", async (_l, over, mark) => {
    const { input } = prRepo();
    stubGh(box.sb, { prs: [pr(over)] });
    const r = await box.renderUntil(input, (x) => x.line("🔀") !== undefined);
    expect(r.lines[0]).toEndWith(` ${mark}`);
  });

  test("同じ head に複数の PR があれば open を採る", async () => {
    const { input } = prRepo();
    stubGh(box.sb, { prs: [pr({ number: 9, state: "CLOSED", title: "old" }), pr({ number: 3, title: "open one" })] });
    const r = await box.renderUntil(input, (x) => x.line("🔀") !== undefined);
    expect(r.line("🔀")).toBe("🔀 open one");
  });

  test("open が無ければ番号の大きいもの", async () => {
    const { input } = prRepo();
    stubGh(box.sb, { prs: [pr({ number: 9, state: "MERGED", title: "newer" }), pr({ number: 3, state: "CLOSED", title: "older" })] });
    const r = await box.renderUntil(input, (x) => x.line("🔀") !== undefined);
    expect(r.line("🔀")).toBe("🔀 newer");
  });

  test("レビュー依頼 (ball) の後に push もレビューも無ければ ⏳", async () => {
    const { input, slug } = prRepo();
    stubGh(box.sb, { prs: [pr()] });
    mkdirSync(join(box.sb.home, ".claude", "ball"), { recursive: true });
    // 依頼の時刻は最後の commit より後
    writeFileSync(join(box.sb.home, ".claude", "ball", `${slug.replace("/", "__")}__7`), `requested_at_epoch: ${Math.floor(Date.now() / 1000) + 60}\n`);
    const r = await box.renderUntil(input, (x) => x.line("🔀") !== undefined);
    expect(r.lines[0]).toEndWith(" ⏳");
  });

  test("依頼の後に人のレビューが来ていれば 👀 に戻る", async () => {
    const { input, slug } = prRepo();
    const later = new Date(Date.now() + 120_000).toISOString().replace(/\.\d+Z$/, "Z");
    stubGh(box.sb, { prs: [pr({ latestReviews: [{ author: { login: "bob" }, state: "COMMENTED", submittedAt: later }] })] });
    mkdirSync(join(box.sb.home, ".claude", "ball"), { recursive: true });
    writeFileSync(join(box.sb.home, ".claude", "ball", `${slug.replace("/", "__")}__7`), `requested_at_epoch: ${Math.floor(Date.now() / 1000) + 60}\n`);
    const r = await box.renderUntil(input, (x) => x.line("🔀") !== undefined);
    expect(r.lines[0]).toEndWith(" 👀");
  });

  test("gh が無い機械では PR の項目を出さず、描画は崩れない", async () => {
    const { input } = prRepo();
    await box.render(input);
    const r = await box.render(input);
    expect(r.exitCode).toBe(0);
    expect(r.line("🐙")).toBe("🐙 repo 🌿 feat/x");
    expect(r.line("🔀")).toBeUndefined();
    expect(r.lines[0]).toEndWith("🔨");
  });

  test("origin が無い repo では gh を呼ばない", async () => {
    const dir = gitRepo(box.sb, "repo", "topic");
    stubGh(box.sb, { prs: [pr()] });
    await box.render(box.input({ workspace: { current_dir: dir } }));
    expect(box.sb.calls("gh")).toEqual([]);
  });
});

describe("🔗 Remote Control (rc-status)", () => {
  test("つながっていれば session の行末に 🔗", async () => {
    box.sb.stub("rc-status", { stdout: "🔗" });
    const i = box.input();
    const r = await box.renderUntil(i, (x) => (x.line("🆔") ?? "").endsWith("🔗"));
    expect(r.line("🆔")).toEndWith(" 🔗");
    expect(box.sb.calls("rc-status")[0]?.argv).toEqual(["--session", i.session_id, "--format", "symbol"]);
  });

  test.each(["-", "off"])("%s (切れている / 使っていない) は何も出さない", async (v) => {
    box.sb.stub("rc-status", { stdout: v });
    const i = box.input();
    await box.render(i);
    const r = await box.render(i);
    expect(r.line("🆔")).not.toMatch(/🔗|🔌|off/u);
  });
});

// Bun 版は akapen の行を出さない (レビューの URL は、それを書いた所から開く)。shell 版 (statusline-command.sh) はまだ出すので、
// 同じ入口で振る舞いが分かれている。shell 版から行を外したら、shellOnly の 4 本を消し、bunOnly の 1 本を test にする
describe("📕 akapen", () => {
  bunOnly("akapen が立っていても行を出さず、akapen を呼ばない (裏の取得も含めて)", async () => {
    box.sb.stub("akapen", { stdout: JSON.stringify([{ url: "http://127.0.0.1:1/a", unresolved: 2, title: "Doc" }]) });
    const i = box.input();
    // 2 回描くのは、裏 (bgCached) に回した取得が 2 回目の描画から出るため
    await box.render(i);
    const r = await box.render(i);
    expect(r.exitCode).toBe(0);
    expect(r.line("🆔")).toBeDefined();
    expect(r.plain).not.toMatch(/📕 http/u);
    expect(box.sb.calls("akapen")).toEqual([]);
  });

  shellOnly("このセッションの akapen を 1 行 1 URL で最下段に出す (未解決数と見出し、無ければファイル名)", async () => {
    box.sb.stub("akapen", {
      stdout: JSON.stringify([
        { url: "http://127.0.0.1:1/a", unresolved: 2, title: "Doc" },
        { url: "http://127.0.0.1:1/b", unresolved: 0, title: "", file: "/x/y/z.md" },
      ]),
    });
    const i = box.input();
    const r = await box.render(i);
    expect(r.lines.slice(-2)).toEqual(["📕 http://127.0.0.1:1/a (2) : Doc", "📕 http://127.0.0.1:1/b : z.md"]);
    expect(box.sb.calls("akapen")[0]?.argv).toEqual(["list", "--session", i.session_id, "--json"]);
  });

  shellOnly("URL には色を付けない (端末の URL 検出を切らない)", async () => {
    box.sb.stub("akapen", { stdout: JSON.stringify([{ url: "http://127.0.0.1:1/a", title: "T" }]) });
    const r = await box.render(box.input());
    expect(r.stdout).toContain("\n📕 http://127.0.0.1:1/a : T");
  });

  shellOnly("見出しの制御文字は空白に、\\ は文字どおりに", async () => {
    box.sb.stub("akapen", { stdout: JSON.stringify([{ url: "http://h/a", title: "a\tb\u001b[31m\\c" }]) });
    const r = await box.render(box.input());
    expect(r.lines.at(-1)).toBe("📕 http://h/a : a b [31m\\c");
    expect(r.stdout).not.toContain("\u001b[31m\\c");
  });

  shellOnly("akapen が無い / 何も立っていなければ行を出さない", async () => {
    expect((await box.render(box.input())).plain).not.toContain("📕");
    box.sb.stub("akapen", { stdout: "[]" });
    expect((await box.render(box.input())).plain).not.toContain("📕");
  });
});

describe("📋 kaneo のタスク (~/.config/kaneo/sessions/<id>.json)", () => {
  const attach = (sid: string, store: object) => {
    const dir = join(box.sb.home, ".config", "kaneo", "sessions");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${sid}.json`), JSON.stringify(store));
  };

  test("board と番号と題を L0 の直後の行に出す", async () => {
    const i = box.input({ session_name: "nm" });
    attach(i.session_id, { number: 12, title: "Task \\c t", workspaceName: "Side Work", projectName: "kaneo-cli", projectSlug: "kc" });
    const r = await box.render(i);
    expect(r.lines[1]).toBe("🧩 Side Work/kaneo-cli 📋 #12 Task \\c t");
    expect(r.lines[2]).toStartWith("📝 ");
  });

  test("board の記録が無ければ 📋 だけ", async () => {
    const i = box.input();
    attach(i.session_id, { number: 3, title: "T" });
    const r = await box.render(i);
    expect(r.line("📋")).toBe("📋 #3 T");
  });

  test("番号が無ければ行を出さない", async () => {
    const i = box.input();
    attach(i.session_id, { title: "T" });
    const r = await box.render(i);
    expect(r.plain).not.toContain("📋");
  });
});

describe("📡 MCP の channel (Claude Code の接続ログ)", () => {
  const logs = (dir: string, sid: string, server: string, rows: object[]) => {
    const xdg = box.sb.path("xdg");
    const d = join(xdg, "claude-cli-nodejs", dir.replace(/[^A-Za-z0-9]/g, "-"), `mcp-logs-${server}`);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "2026-12-18T00-00-00-000Z.jsonl"), `${rows.map((r) => JSON.stringify({ ...r, sessionId: sid })).join("\n")}\n`);
    return xdg;
  };

  test("登録できた channel の名前を 🤖 の行に出す (最初の描画から)", async () => {
    const dir = box.sb.path("w");
    const i = box.input({ workspace: { current_dir: dir, project_dir: dir } });
    const xdg = logs(dir, i.session_id, "akapen", [{ debug: "Successfully connected" }, { debug: "Channel notifications registered" }]);
    const r = await box.render(i, { env: { XDG_CACHE_HOME: xdg } });
    expect(r.line("🤖")).toContain(" 📡 akapen ");
  });

  test("登録の後に落ちたら赤の ✗名前", async () => {
    const dir = box.sb.path("w");
    const i = box.input({ workspace: { current_dir: dir, project_dir: dir } });
    const xdg = logs(dir, i.session_id, "akapen", [
      { debug: "Channel notifications registered" },
      { error: "STDIO connection dropped after 10s uptime" },
    ]);
    const r = await box.render(i, { env: { XDG_CACHE_HOME: xdg } });
    expect(r.stdout).toContain(`📡 ${C.red}✗akapen${C.off}`);
  });

  test("ログの置き場が無ければ赤い ? (置き場が変わったのを「無し」に化けさせない)", async () => {
    const r = await box.render(box.input());
    expect(r.stdout).toContain(`📡 ${C.red}?${C.off}`);
  });

  test("置き場はあるがこの dir のログが無ければ出さない", async () => {
    const xdg = box.sb.path("xdg");
    mkdirSync(join(xdg, "claude-cli-nodejs"), { recursive: true });
    const r = await box.render(box.input(), { env: { XDG_CACHE_HOME: xdg } });
    expect(r.plain).not.toContain("📡");
  });

  test("他のセッションの行は数えない", async () => {
    const dir = box.sb.path("w");
    const i = box.input({ workspace: { current_dir: dir, project_dir: dir } });
    const xdg = logs(dir, "other-session", "akapen", [{ debug: "Channel notifications registered" }]);
    const r = await box.render(i, { env: { XDG_CACHE_HOME: xdg } });
    expect(r.plain).not.toContain("📡");
  });
});

describe("🐘 この claude プロセスの PSS", () => {
  test("claude の pid が分かれば 💾 の後ろに MB で出す (4 桁に右寄せ)", async () => {
    const child = Bun.spawn(["sleep", "30"]);
    try {
      const i = box.input();
      const env = { STATUSLINE_CLAUDE_PID: String(child.pid) };
      const r = await box.renderUntil(i, (x) => x.plain.includes("🐘"), { env });
      expect(r.line("🖥")).toMatch(/ 💾 \d+% 🐘 [ \d.]{3}[MG] 💿 /);
    } finally {
      child.kill();
    }
  });

  test("取れない間も同じ幅を空けて 💿 から後ろをずらさない", async () => {
    const r = await box.render(box.input());
    expect(r.line("🖥")).toMatch(/ 💾 \d+% {9}💿 /);
  });
});
