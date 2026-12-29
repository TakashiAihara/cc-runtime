// devin-memory-inject: SessionStart で memory の index (現在の repo の Claude Code memory と Devin 自身の memories) だけを
// hookSpecificOutput.additionalContext に出す。repo は cwd から .git を遡り、origin の URL の最後の要素で決める。
// Claude 側の場所を引く cc-path が失敗しても Devin の index は巻き込まず、省いたことを context と stderr に 1 行で出す。
// 他の event では何も出さない。壊れた入力でも exit 0 で、失敗を additionalContext と stderr に出す (hook は Devin を止めない)
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type RunOptions, run, runRaw } from "../lib/run.ts";
import { Sandbox, shq } from "../lib/sandbox.ts";
import { bunOnly, devinHookCommand, IMPL, shellOnly } from "../lib/targets.ts";
import { waitFor } from "../lib/wait.ts";
import { claudeIndexFor, type Layout, layout, lines, parseOutput, put, setOrigin } from "./lib/memory-inject-helpers.ts";

let sb: Sandbox;
let L: Layout;
beforeEach(() => {
  sb = new Sandbox();
  L = layout(sb);
});
afterEach(() => sb.dispose());

const PREAMBLE =
  "These are memory indexes. Each line links to a note in the same directory; " +
  "open a note with the file-read tool when the task touches it.";
const START = { hook_event_name: "SessionStart", source: "startup", session_id: "thunder-sprint" };
const SKIPPED = "devin-memory-inject: Claude Code memory index skipped: ";

/** hook を叩く。既定は cwd=repo のサブディレクトリ、memory の置き場は箱の中 */
const inject = (stdin: string | object, opts: RunOptions = {}) =>
  run(sb, devinHookCommand("memory-inject"), {
    stdin,
    cwd: L.sub,
    ...opts,
    env: {
      DEVIN_MEMORY_INJECT_CLAUDE_ROOT: L.claudeRoot,
      DEVIN_MEMORY_INJECT_DEVIN_ROOT: L.devinRoot,
      ...opts.env,
    },
  });
/** SessionStart で叩き、exit 0 と出力の形を確かめて additionalContext を返す */
const startCtx = async (opts: RunOptions = {}) => {
  const r = await inject(START, opts);
  expect(r.exitCode).toBe(0);
  const h = parseOutput(r.stdout);
  expect(h.hookEventName).toBe("SessionStart");
  return { ctx: h.additionalContext, stderr: r.stderr, durationMs: r.durationMs };
};
const claudeHeader = (repo: string, path: string) => `## Memory index: Claude Code memory for ${repo} (${path})`;
const devinHeader = () => `## Memory index: Devin memories (${L.devinIndex})`;

describe("SessionStart: index を入れる", () => {
  test("2 つの index を header 付きで、preamble の後に Claude → Devin の順で入れる", async () => {
    put(L.claudeIndex, "# claude index\n- [Widget thing](widget-note.md) — marker-claude-line\n");
    put(L.devinIndex, "# devin index\n- [Devin thing](devin-note.md) — marker-devin-line\n");
    const { ctx, stderr } = await startCtx();
    expect(ctx).toBe(
      [
        PREAMBLE,
        `${claudeHeader("widget-one", L.claudeIndex)}\n# claude index\n- [Widget thing](widget-note.md) — marker-claude-line`,
        `${devinHeader()}\n# devin index\n- [Devin thing](devin-note.md) — marker-devin-line`,
      ].join("\n\n"),
    );
    expect(stderr).toBe("");
  });

  test("note の本文は入れない (index の行から Devin が自分で開く)", async () => {
    put(L.claudeIndex, "- [Hit](hit.md) — quokka\n");
    put(join(L.claudeRoot, "memory", "widget-one", "hit.md"), "BODY-hit\n");
    const { ctx } = await startCtx();
    expect(ctx).toContain("quokka");
    expect(ctx).not.toContain("BODY-hit");
  });

  // サブディレクトリから起動しても .git を遡って repo を決める。名前は origin URL の最後の要素
  test.each([
    ["https://github.com/acme/gadget-two.git", "gadget-two"],
    ["git@github.com:acme/gizmo-three.git", "gizmo-three"],
    ["https://github.com/acme/doohickey-four", "doohickey-four"],
    ["https://github.com/acme/thing-five.git/", "thing-five"],
    ["https://github.com/acme/thing-six/.git", "thing-six"],
  ])("origin %s → repo 名 %s", async (url, want) => {
    const idx = claudeIndexFor(L.claudeRoot, want);
    put(idx, "- [N](n.md) — x\n");
    setOrigin(L, url);
    const { ctx } = await startCtx();
    expect(ctx).toContain(`${claudeHeader(want, idx)}\n- [N](n.md) — x`);
  });
});

describe("Claude 側の index を引けないとき", () => {
  beforeEach(() => {
    put(L.claudeIndex, "- [Claude N](c.md) — cl\n");
    put(L.devinIndex, "- [Devin N](d.md) — dv\n");
  });

  // repo が分からないのは失敗ではない。dir 名から推測して別 repo の index を入れるより、入れない方がまし
  test("origin が無ければ Devin index だけを入れ、skipped 行も出さない", async () => {
    setOrigin(L, null);
    const { ctx, stderr } = await startCtx();
    expect(ctx).toBe(`${PREAMBLE}\n\n${devinHeader()}\n- [Devin N](d.md) — dv`);
    expect(stderr).toBe("");
  });

  const devinOnly = () => `${PREAMBLE}\n\n${devinHeader()}\n- [Devin N](d.md) — dv`;
  const config = (text: string) => writeFileSync(join(L.repo, ".git", "config"), text);
  const ORIGIN_URL = "\turl = https://github.com/acme/widget-one.git\n";
  const OTHER_URL = "\turl = https://github.com/acme/other-repo.git\n";

  test(".git が file (worktree / submodule) なら Devin index だけを入れ、skipped 行も出さない", async () => {
    rmSync(join(L.repo, ".git"), { recursive: true });
    writeFileSync(join(L.repo, ".git"), "gitdir: /nowhere\n");
    const { ctx, stderr } = await startCtx();
    expect(ctx).toBe(devinOnly());
    expect(stderr).toBe("");
  });

  test.each(['[ remote "origin" ]', '[remote   "origin"]', '[remote\t"origin"]'])("節の見出しが %j でも origin として読む", async (header) => {
    config(`${header}\n${ORIGIN_URL}`);
    const { ctx } = await startCtx();
    expect(ctx).toContain(`${claudeHeader("widget-one", L.claudeIndex)}\n- [Claude N](c.md) — cl`);
  });

  test.each(['[remote"origin"]', '[remote "Origin"]', '[remote " origin "]', '[remote "origin"] # c'])(
    "節の見出しが %j なら origin と見なさず、Devin index だけを入れる",
    async (header) => {
      config(`${header}\n${ORIGIN_URL}`);
      const { ctx, stderr } = await startCtx();
      expect(ctx).toBe(devinOnly());
      expect(stderr).toBe("");
    },
  );

  test("origin でない remote が先にあっても、origin の url を使う", async () => {
    put(claudeIndexFor(L.claudeRoot, "other-repo"), "- [Other N](o.md) — marker-other\n");
    config(`[remote "upstream"]\n${OTHER_URL}[remote "origin"]\n${ORIGIN_URL}`);
    const { ctx } = await startCtx();
    expect(ctx).toContain(claudeHeader("widget-one", L.claudeIndex));
    expect(ctx).not.toContain("marker-other");
  });

  test("origin に url が無ければ、後ろの別の remote の url を借りない", async () => {
    config(`[remote "origin"]\n\tfetch = x\n[remote "fork"]\n${ORIGIN_URL}`);
    const { ctx, stderr } = await startCtx();
    expect(ctx).toBe(devinOnly());
    expect(stderr).toBe("");
  });

  test("origin に url が 2 行あれば先の行を使う", async () => {
    put(claudeIndexFor(L.claudeRoot, "other-repo"), "- [Other N](o.md) — marker-other\n");
    config(`[remote "origin"]\n${ORIGIN_URL}${OTHER_URL}`);
    const { ctx } = await startCtx();
    expect(ctx).toContain(claudeHeader("widget-one", L.claudeIndex));
    expect(ctx).not.toContain("marker-other");
  });

  // "." と "" は memory/ の直下の、".." はその親の MEMORY.md を指してしまう
  test.each(["https://github.com/acme/.", "https://github.com/acme/..", "example.invalid:"])(
    "origin %s の最後の要素は repo 名にしない",
    async (url) => {
      put(join(L.claudeRoot, "memory", "MEMORY.md"), "- [Top](t.md) — marker-outside\n");
      put(join(L.claudeRoot, "MEMORY.md"), "- [Up](u.md) — marker-outside\n");
      setOrigin(L, url);
      const { ctx, stderr } = await startCtx();
      expect(ctx).toBe(devinOnly());
      expect(stderr).toBe("");
    },
  );

  test(".git が見つからなければ Devin index だけを入れる", async () => {
    const { ctx } = await startCtx({ cwd: sb.path("work") });
    expect(ctx).toContain(devinHeader());
    expect(ctx).not.toContain("Claude Code memory for");
  });

  test(".git/config が読めなくても Devin index は入れ、skipped 行を context と stderr に出す", async () => {
    renameSync(join(L.repo, ".git", "config"), join(L.repo, ".git", "config.bak"));
    mkdirSync(join(L.repo, ".git", "config"));
    const { ctx, stderr } = await startCtx();
    expect(ctx).toContain(devinHeader());
    expect(ctx).not.toContain("Claude Code memory for");
    // skipped 行は index の後ろ、最後の段落
    expect(ctx.split("\n\n").at(-1)).toStartWith(SKIPPED);
    expect(stderr).toStartWith(SKIPPED);
  });

  // 理由の文面 (例外の型名) は Python の作り。Bun 版では EISDIR などになる
  shellOnly(".git/config が dir のときの skipped 行は IsADirectoryError を名指す", async () => {
    renameSync(join(L.repo, ".git", "config"), join(L.repo, ".git", "config.bak"));
    mkdirSync(join(L.repo, ".git", "config"));
    const { ctx } = await startCtx();
    expect(ctx).toContain(`${SKIPPED}IsADirectoryError`);
  });
});

test("index が 1 つも無ければ何も出さず exit 0", async () => {
  const r = await inject(START);
  expect(r.exitCode).toBe(0);
  expect(r.stdout).toBe("");
  expect(r.stderr).toBe("");
});

describe("index の切り詰め (200 行 / 25,600 byte)", () => {
  test("200 行を超えた分は落とし、行数を注記する", async () => {
    put(L.devinIndex, lines(250, (i) => `line ${i}`));
    const { ctx } = await startCtx();
    expect(ctx).toContain("\nline 200\n");
    expect(ctx).not.toContain("line 201");
    expect(ctx.endsWith("\nline 200\n(truncated: 200 of 250 lines)")).toBe(true);
  });

  test("ちょうど 200 行なら注記しない", async () => {
    put(L.devinIndex, lines(200, (i) => `line ${i}`));
    const { ctx } = await startCtx();
    expect(ctx.endsWith("\nline 200")).toBe(true);
    expect(ctx).not.toContain("truncated");
  });

  // 1 行 200 byte + 改行。127 行で 25,526 byte、128 行目で 25,600 を超える
  test("byte 上限で切れたら、そこまでの行数を注記する", async () => {
    put(L.devinIndex, lines(180, (i) => `L${String(i).padStart(3, "0")}${"x".repeat(196)}`));
    const { ctx } = await startCtx();
    expect(ctx).toContain(`L127${"x".repeat(196)}\n(truncated: 127 of 180 lines)`);
    expect(ctx).not.toContain("L128");
  });

  // 1 行 150 byte + 改行。169 行で 25,519 byte、170 行で 25,670 byte
  test("25,600 byte の境目で切れた行数", async () => {
    put(L.devinIndex, lines(180, (i) => `M${String(i).padStart(3, "0")}${"y".repeat(146)}`));
    const { ctx } = await startCtx();
    expect(ctx).toContain("(truncated: 169 of 180 lines)");
    expect(ctx).not.toContain("M170");
  });

  // 区切りの改行は数え、末尾の改行は数えない。2 行目は 3 byte の文字が 8,000 字 (24,000 byte)
  test.each([
    [25599, false],
    [25600, false],
    [25601, true],
  ])("改行でつないで %d byte の index は、切り詰めるかどうか = %p", async (bytes, truncated) => {
    const first = "a".repeat(bytes - 24001);
    const second = "あ".repeat(8000);
    put(L.devinIndex, `${first}\n${second}\n`);
    const { ctx } = await startCtx();
    const want = truncated ? `${first}\n(truncated: 1 of 2 lines)` : `${first}\n${second}`;
    expect(ctx).toBe(`${PREAMBLE}\n\n${devinHeader()}\n${want}`);
  });

  // 1 行 あ×100 = 300 byte + 改行。85 行で 25,584 byte
  test("多 byte 文字は行の途中で切れず、壊れた文字を含まない", async () => {
    put(L.devinIndex, lines(150, () => "あ".repeat(100)));
    const { ctx } = await startCtx();
    expect(ctx).toContain(`${"あ".repeat(100)}\n(truncated: 85 of 150 lines)`);
    expect(ctx).not.toContain("\uFFFD");
  });
});

test("ASCII 以外は stdout に \\uXXXX で出し、生の byte は ASCII だけ", async () => {
  put(L.devinIndex, "- [N](n.md) — あ😀\n");
  const r = await runRaw(sb, devinHookCommand("memory-inject"), {
    stdin: START,
    cwd: L.sub,
    env: { DEVIN_MEMORY_INJECT_CLAUDE_ROOT: L.claudeRoot, DEVIN_MEMORY_INJECT_DEVIN_ROOT: L.devinRoot },
  });
  expect(r.exitCode).toBe(0);
  expect(new TextDecoder().decode(r.stdout)).toContain("- [N](n.md) \\u2014 \\u3042\\ud83d\\ude00");
  expect(r.stdout.filter((b) => b > 0x7e)).toHaveLength(0);
});

describe("cc-path (DEVIN_MEMORY_INJECT_CLAUDE_ROOT が無いとき Claude 側の root を引く)", () => {
  const ccPath = () => join(sb.bin, "cc-path");
  /** CLAUDE_ROOT を外し、cc-path を箱の偽物に向けて SessionStart で叩く */
  const startWithCcPath = () =>
    startCtx({ env: { DEVIN_MEMORY_INJECT_CLAUDE_ROOT: undefined, DEVIN_MEMORY_INJECT_CC_PATH: ccPath() } });
  beforeEach(() => {
    put(L.claudeIndex, "- [Claude N](c.md) — cl\n");
    put(L.devinIndex, "# devin index\n- [Devin N](d.md) — marker-devin-line\n");
  });

  test("cc-path --memory が返した root の Claude index を入れ、skipped 行も stderr も出さない", async () => {
    sb.stub("cc-path", { stdout: `${L.claudeRoot}\n` });
    const { ctx, stderr } = await startWithCcPath();
    expect(ctx).toContain(`${claudeHeader("widget-one", L.claudeIndex)}\n- [Claude N](c.md) — cl`);
    expect(ctx).toContain("marker-devin-line");
    expect(ctx).not.toContain("skipped");
    expect(stderr).toBe("");
    expect(sb.calls("cc-path").map((c) => c.argv)).toEqual([["--memory"]]);
  });

  test("cc-path が exit 1 でも exit 0 で Devin の index を入れ、skipped 行を context と stderr に出す", async () => {
    sb.stub("cc-path", { exit: 1 });
    const { ctx, stderr } = await startWithCcPath();
    expect(ctx).toBe(
      `${PREAMBLE}\n\n${devinHeader()}\n# devin index\n- [Devin N](d.md) — marker-devin-line\n\n${SKIPPED}cc-path exited 1`,
    );
    expect(stderr).toBe(`${SKIPPED}cc-path exited 1\n`);
  });

  test("cc-path が何も出さなくても Devin の index は入る", async () => {
    sb.stub("cc-path", { stdout: "  \n" });
    const { ctx } = await startWithCcPath();
    expect(ctx).toContain("marker-devin-line");
    expect(ctx).toContain(`${SKIPPED}cc-path printed nothing`);
    expect(ctx).not.toContain("Claude Code memory for");
  });

  test("cc-path が無くても Devin の index は入る", async () => {
    const { ctx, stderr } = await startWithCcPath();
    expect(ctx).toContain("marker-devin-line");
    expect(ctx).toContain(`${SKIPPED}cc-path not runnable: `);
    expect(stderr).toStartWith(`${SKIPPED}cc-path not runnable: `);
  });

  test(
    "cc-path が固まっても 3 秒で見切り、10 秒未満で Devin の index を入れる",
    async () => {
      // 孫 (sleep) が pipe を握ったままでも戻ることも見る
      sb.stub("cc-path", { body: "sleep 30" });
      const { ctx, durationMs } = await startWithCcPath();
      expect(durationMs).toBeLessThan(10_000);
      expect(ctx).toContain("marker-devin-line");
      expect(ctx).toContain(`${SKIPPED}cc-path timed out after 3s`);
    },
    15_000,
  );

  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  test(
    "cc-path が固まったら、cc-path が起こした孫も止める",
    async () => {
      const pidFile = sb.path("grandchild-pid");
      // 孫の出力は pipe から外す。握らせると、止め損ねは hook が戻らない形でしか現れない
      sb.stub("cc-path", { body: `sleep 30 >/dev/null 2>&1 &\necho $! > ${shq(pidFile)}\nwait` });
      const { ctx } = await startWithCcPath();
      expect(ctx).toContain(`${SKIPPED}cc-path timed out after 3s`);
      const pid = Number(readFileSync(pidFile, "utf8"));
      expect(pid).toBeGreaterThan(1);
      expect(await waitFor(() => !alive(pid), 5000)).toBe(true);
    },
    20_000,
  );
});

// Python 版は cc-path と devin/memories を script 自身の位置から引くので、この経路は Bun 版だけ
bunOnly("DEVIN_MEMORY_INJECT_* が無ければ、~/.claude/CLAUDE.md の張り先の bin/cc-path と devin/memories を引く", async () => {
  const clone = sb.path("clone");
  const args = sb.path("cc-path-args");
  put(join(clone, "CLAUDE.global.md"), "");
  symlinkSync(join(clone, "CLAUDE.global.md"), join(sb.home, ".claude", "CLAUDE.md"));
  put(
    join(clone, "bin", "cc-path"),
    `#!/bin/sh\nfor a in "$@"; do printf '\\t%s' "$a"; done >> ${shq(args)}\nprintf '\\t\\n' >> ${shq(args)}\necho ${shq(L.claudeRoot)}\n`,
  );
  chmodSync(join(clone, "bin", "cc-path"), 0o755);
  put(join(clone, "devin", "memories", "MEMORY.md"), "- [Clone](c.md) — marker-clone-devin\n");
  put(L.claudeIndex, "- [Claude N](c.md) — cl\n");
  const { ctx, stderr } = await startCtx({ env: { DEVIN_MEMORY_INJECT_CLAUDE_ROOT: undefined, DEVIN_MEMORY_INJECT_DEVIN_ROOT: undefined } });
  const index = join(realpathSync(clone), "devin", "memories", "MEMORY.md");
  expect(ctx).toBe(
    [
      PREAMBLE,
      `${claudeHeader("widget-one", L.claudeIndex)}\n- [Claude N](c.md) — cl`,
      `## Memory index: Devin memories (${index})\n- [Clone](c.md) — marker-clone-devin`,
    ].join("\n\n"),
  );
  expect(stderr).toBe("");
  expect(readFileSync(args, "utf8")).toBe("\t--memory\t\n");
});

describe("live clone を引けないとき", () => {
  // Bun 版は live clone を ~/.claude/CLAUDE.md から引く。引けないとき cwd (どこかの repo) の bin/ や devin/ を live clone として読まない
  bunOnly("cwd の bin/cc-path を走らせず、cwd の devin/memories も入れない (cc-path が無いときと同じ扱い)", async () => {
    sb.dispose();
    sb = new Sandbox({ linkClaude: false });
    L = layout(sb);
    const marker = sb.path("cwd-cc-path-ran");
    mkdirSync(join(L.sub, "bin"), { recursive: true });
    writeFileSync(join(L.sub, "bin", "cc-path"), `#!/bin/sh\necho ran > ${JSON.stringify(marker)}\necho ${JSON.stringify(L.claudeRoot)}\n`);
    chmodSync(join(L.sub, "bin", "cc-path"), 0o755);
    put(join(L.sub, "devin", "memories", "MEMORY.md"), "- [Cwd](c.md) — marker-cwd-devin\n");
    put(L.claudeIndex, "- [Claude N](c.md) — marker-claude-line\n");
    // DEVIN_MEMORY_INJECT_* は外す。ここで見るのは live clone を引く経路そのもの
    const { ctx, stderr } = await startCtx({ env: { DEVIN_MEMORY_INJECT_CLAUDE_ROOT: undefined, DEVIN_MEMORY_INJECT_DEVIN_ROOT: undefined } });
    expect(existsSync(marker)).toBe(false);
    expect(ctx).toBe(`${SKIPPED}cc-path not runnable: no live clone`);
    expect(stderr).toBe(`${SKIPPED}cc-path not runnable: no live clone\n`);
  });

  bunOnly("HOME が相対パスなら、cwd の .claude/CLAUDE.md を辿らない", async () => {
    const marker = sb.path("rel-home-cc-path-ran");
    const fakeClone = join(L.sub, "fake-clone");
    mkdirSync(join(fakeClone, "bin"), { recursive: true });
    writeFileSync(join(fakeClone, "CLAUDE.global.md"), "");
    writeFileSync(join(fakeClone, "bin", "cc-path"), `#!/bin/sh\necho ran > ${JSON.stringify(marker)}\necho ${JSON.stringify(L.claudeRoot)}\n`);
    chmodSync(join(fakeClone, "bin", "cc-path"), 0o755);
    mkdirSync(join(L.sub, ".claude"), { recursive: true });
    symlinkSync(join(fakeClone, "CLAUDE.global.md"), join(L.sub, ".claude", "CLAUDE.md"));
    const { ctx } = await startCtx({ env: { HOME: ".", DEVIN_MEMORY_INJECT_CLAUDE_ROOT: undefined, DEVIN_MEMORY_INJECT_DEVIN_ROOT: undefined } });
    expect(existsSync(marker)).toBe(false);
    expect(ctx).toBe(`${SKIPPED}cc-path not runnable: no live clone`);
  });
});

describe("SessionStart 以外", () => {
  test("UserPromptSubmit は、発言が index の語に当たっても何も出さず exit 0", async () => {
    put(L.claudeIndex, "- [Hit](hit.md) — quokka\n");
    put(join(L.claudeRoot, "memory", "widget-one", "hit.md"), "BODY-hit\n");
    const r = await inject({ hook_event_name: "UserPromptSubmit", prompt: "tell me about quokka", source: "user", session_id: "sess-one" });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
  });

  test("知らない event は何も出さず exit 0", async () => {
    put(L.devinIndex, "- [Devin N](d.md) — dv\n");
    const r = await inject({ hook_event_name: "Stop", session_id: "x" });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
  });

  test.each([
    ["壊れた JSON", "not json{{{"],
    ["object でない JSON", "[1]"],
  ])("%s でも exit 0 で、失敗を SessionStart の additionalContext と stderr に同じ文面で出す", async (_name, stdin) => {
    put(L.devinIndex, "- [Devin N](d.md) — dv\n");
    const r = await inject(stdin);
    expect(r.exitCode).toBe(0);
    const h = parseOutput(r.stdout);
    // event が分からないので SessionStart として出す
    expect(h.hookEventName).toBe("SessionStart");
    expect(h.additionalContext).toStartWith("devin-memory-inject failed:");
    expect(r.stderr).toBe(`${h.additionalContext}\n`);
  });
});

describe("Python 版と同じ読み方", () => {
  beforeEach(() => {
    put(L.claudeIndex, "- [Claude N](c.md) — cl\n");
    put(L.devinIndex, "- [Devin N](d.md) — dv\n");
  });

  test("index の先頭の BOM は残す", async () => {
    put(L.devinIndex, "\ufeff- [Devin N](d.md) — dv\n");
    const { ctx } = await startCtx();
    expect(ctx).toContain(`${devinHeader()}\n\ufeff- [Devin N](d.md) — dv`);
  });

  test(".git/config の先頭の BOM の付いた行は section と読まない (Devin index だけを入れる)", async () => {
    put(join(L.repo, ".git", "config"), '\ufeff[remote "origin"]\n\turl = https://github.com/acme/widget-one.git\n');
    const { ctx } = await startCtx();
    expect(ctx).toContain(devinHeader());
    expect(ctx).not.toContain("Claude Code memory for");
  });

  test(".git/config の url の末尾の BOM は repo 名に残す (widget-one の index は入れない)", async () => {
    put(join(L.repo, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/acme/widget-one\ufeff\n');
    const { ctx } = await startCtx();
    expect(ctx).toContain(devinHeader());
    expect(ctx).not.toContain("Claude Code memory for");
  });

  test("payload の NaN は受ける", async () => {
    const r = await inject('{"hook_event_name":"SessionStart","x":NaN}');
    expect(r.exitCode).toBe(0);
    expect(parseOutput(r.stdout).additionalContext).toContain("- [Devin N](d.md) — dv");
  });

  test("payload に 4301 桁の整数があれば読めないとする", async () => {
    const r = await inject(`{"hook_event_name":"SessionStart","x":${"1".repeat(4301)}}`);
    expect(r.exitCode).toBe(0);
    expect(parseOutput(r.stdout).additionalContext).toStartWith("devin-memory-inject failed:");
  });

  bunOnly("読めないファイルの理由は code を 1 回だけ書き、パスを含める", async () => {
    const config = join(L.repo, ".git", "config");
    rmSync(config);
    mkdirSync(config);
    const { stderr } = await startCtx();
    expect(stderr).toBe(`${SKIPPED}EISDIR: illegal operation on a directory, read '${config}'\n`);
  });

  bunOnly("message にパスがある失敗は、パスを重ねない", async () => {
    const config = join(L.repo, ".git", "config");
    rmSync(config);
    const { stderr } = await startCtx();
    expect(stderr).toBe(`${SKIPPED}ENOENT: no such file or directory, open '${config}'\n`);
  });

  test.each([
    ["無い", "ENOENT", "FileNotFoundError", undefined],
    ["実行できない", "EACCES", "PermissionError", 0o644],
  ])("cc-path が%sときの理由を分けて書く", async (_name, bun, python, mode) => {
    const ccPath = sb.path("cc-path-x");
    if (mode !== undefined) {
      writeFileSync(ccPath, "#!/bin/sh\n");
      chmodSync(ccPath, mode);
    }
    const { stderr } = await startCtx({ env: { DEVIN_MEMORY_INJECT_CLAUDE_ROOT: undefined, DEVIN_MEMORY_INJECT_CC_PATH: ccPath } });
    expect(stderr).toBe(`${SKIPPED}cc-path not runnable: ${IMPL === "bun" ? bun : python}\n`);
  });
});

// 末尾の / を `/+$` で落とすと、/ の並びの後ろに別の字がある url で 2 乗の時間になる
test("origin の url に / が 20 万個並んでも 5 秒未満で、repo 名の index を入れる", async () => {
  setOrigin(L, `https://github.com/acme${"/".repeat(200_000)}widget-one.git${"/".repeat(3)}`);
  put(L.claudeIndex, "- claude の行\n");
  const { ctx, durationMs } = await startCtx();
  expect(durationMs).toBeLessThan(5000);
  expect(ctx).toContain("- claude の行");
}, 60_000);
