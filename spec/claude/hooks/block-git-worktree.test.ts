// block-git-worktree: Bash の命令で git worktree を「作る」ものを止める (list / remove / prune は通す)。
// 引用符と heredoc の中身は見ないが、`bash -c '...'` / `sh -c "..."` の中は走る命令なので見る。
// 読めない入力は通さずに exit 2。claude-config の tests/shell-c-hook-bypass.sh の block-git-worktree の分を移したもの。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { bash, expectAllowed, expectBlocked, expectPyCrash, gate, gateBytes, nested, PARSE_DENIAL } from "../../lib/py-gate.ts";
import { Sandbox } from "../../lib/sandbox.ts";

let sb: Sandbox;
beforeEach(() => {
  sb = new Sandbox();
});
afterEach(() => sb.dispose());

const NAME = "block-git-worktree";
const HEAD = "BLOCKED: worktree の作成は禁止されています。";
const hook = (stdin: string | object) => gate(sb, NAME, stdin);
const cmd = (command: unknown) => hook(bash(command));

const DENIAL = `BLOCKED: worktree の作成は禁止されています。

理由 (どれも並列セッション運用を壊す):
  1. 同一ブランチを 2 箇所で checkout できない (fatal: already used by worktree)
  2. 親 repo の .git/worktrees/ に書き込むため、親を汚し dangling エントリを残す
  3. submodule との相性が悪い

代わりに独立した clone を使ってください:

  cd "$(ccx rd new <owner>/<repo> --task '<何をするか>')"

ccx が無い環境なら git clone --local で代替できます (同一 fs なら hardlink)。

詳細は global CLAUDE.md の該当節を参照。
`;

describe("block-git-worktree: sh -c の中も見る (shell-c-hook-bypass.sh)", () => {
  const BAD = "git worktree add ../wt main";
  test("直書きは止める (文面は全文で見る)", async () => {
    const r = await cmd(BAD);
    expect({ exit: r.exitCode, stdout: r.stdout, stderr: r.stderr }).toEqual({ exit: 2, stdout: "", stderr: DENIAL });
  });
  test("bash -c '...' で包んでも止める", async () => expectBlocked(await cmd(`bash -c '${BAD}'`), HEAD));
  test('sh -c "..." で包んでも止める', async () => expectBlocked(await cmd(`sh -c "${BAD}"`), HEAD));
  test("無害な命令は通す", async () => expectAllowed(await cmd("git status --short")));
  test("heredoc の中の sh -c は開かない (規約を書き留める本文)", async () => {
    const c = "cat > /tmp/note.md <<'EOF'\nsetsid nohup bash -c 'git worktree add ../wt main' &\nEOF\n";
    expectAllowed(await cmd(c));
  });
});

describe("block-git-worktree: 命令の位置の git worktree add だけを止める", () => {
  for (const c of [
    "git -C /repo worktree add ../wt",
    "git -c core.x=1 --no-pager worktree add -b feat ../wt",
    "cd /repo && git worktree add ../wt",
    "ls; git worktree add ../wt",
    "echo $(git worktree add ../wt)",
    "true | git worktree add ../wt",
    "ls\n  git worktree add ../wt",
    "GIT WORKTREE ADD ../wt",
    // Python の re.IGNORECASE は i を İ (U+0130) と ı (U+0131) にも当てる (JS の i flag は当てない)
    "gıt worktree add ../wt",
    "gİt worktree add ../wt",
    // K (U+212A) は k に当たる
    "git wor\u212Atree add ../wt",
    "zsh -c 'git worktree add x'",
    "bash -lc \"git worktree add x\"",
  ]) {
    test(`止める: ${JSON.stringify(c)}`, async () => expectBlocked(await cmd(c), HEAD));
  }
  for (const c of [
    "git worktree list",
    "git worktree remove ../wt",
    "git worktree prune",
    "echo 'git worktree add ../wt'",
    'git commit -m "never run git worktree add"',
    "mygit worktree add ../wt",
    "git worktree addx ../wt",
    "cat <<EOF\ngit worktree add ../wt\nEOF",
    // 閉じない heredoc は後ろを全部落とす
    "cat <<EOF\ngit worktree add ../wt",
    "",
  ]) {
    test(`通す: ${JSON.stringify(c)}`, async () => expectAllowed(await cmd(c)));
  }
});

describe("block-git-worktree: 入力の形 (Python の json.load と dict.get と同じ)", () => {
  test("JSON でなければ exit 2 で止める", async () => {
    const r = await hook("not json");
    expect({ exit: r.exitCode, stdout: r.stdout, stderr: r.stderr }).toEqual({ exit: 2, stdout: "", stderr: PARSE_DENIAL });
  });
  for (const [label, input] of [
    ["空の stdin", ""],
    ["BOM で始まる", `\ufeff${JSON.stringify(bash("ls"))}`],
    ["後ろにごみ", `${JSON.stringify(bash("ls"))} x`],
    ["末尾の ,", '{"tool_input":{"command":"ls",}}'],
    ["生の制御文字", '{"tool_input":{"command":"a\tb"}}'],
    ["4301 桁の整数 (Python の int の上限を超える)", `{"n":-${"1".repeat(4301)}}`],
    ["入れ子が 9999 段 (Python は RecursionError)", `{"z":${nested(9998)}}`],
  ] as const) {
    test(`${label} は読めないので止める`, async () => {
      const r = await hook(input);
      expect({ exit: r.exitCode, stderr: r.stderr }).toEqual({ exit: 2, stderr: PARSE_DENIAL });
    });
  }
  test("4300 桁の整数と 9998 段の入れ子は読む", async () => {
    expectBlocked(await hook(`{"n":${"9".repeat(4300)},"z":${nested(9997)},"tool_input":{"command":"git worktree add x"}}`), HEAD);
  });
  test("NaN / Infinity は読む", async () => {
    expectBlocked(await hook('{"a":NaN,"b":-Infinity,"tool_input":{"command":"git worktree add x"}}'), HEAD);
  });
  test("同じ key が 2 度あれば後の値", async () => {
    expectBlocked(await hook('{"tool_input":{"command":"ls","command":"git worktree add x"}}'), HEAD);
  });
  test("壊れた UTF-8 があっても読む (surrogateescape)", async () => {
    const bytes = Buffer.concat([Buffer.from('{"tool_input":{"command":"git worktree add '), Buffer.from([0xff, 0xfe]), Buffer.from('"}}')]);
    expectBlocked(await gateBytes(sb, NAME, bytes), HEAD);
  });
  test("tool_input / command が無ければ通す", async () => {
    expectAllowed(await hook({}));
    expectAllowed(await hook({ tool_input: {} }));
  });
  for (const v of [null, "", [], {}, 0, false, 0.0]) {
    test(`command が偽の値 (${JSON.stringify(v)}) なら通す`, async () => expectAllowed(await cmd(v)));
  }
  for (const [v, type] of [
    [1, "int"],
    [1.5, "float"],
    [true, "bool"],
    [["git worktree add x"], "list"],
    [{ a: 1 }, "dict"],
  ] as const) {
    test(`command が文字列でない真の値 (${type}) は Python と同じく TypeError で落ちる`, async () => {
      expectPyCrash(await cmd(v), `TypeError: expected string or bytes-like object, got '${type}'`);
    });
  }
  for (const [input, type] of [
    ["[1]", "list"],
    ['"x"', "str"],
    ["3", "int"],
    ["null", "NoneType"],
  ] as const) {
    test(`payload が object でない (${type}) なら AttributeError で落ちる`, async () => {
      expectPyCrash(await hook(input), `AttributeError: '${type}' object has no attribute 'get'`);
    });
  }
  test("tool_input が object でなければ AttributeError で落ちる", async () => {
    expectPyCrash(await hook({ tool_input: "git worktree add x" }), "AttributeError: 'str' object has no attribute 'get'");
    expectPyCrash(await hook({ tool_input: null }), "AttributeError: 'NoneType' object has no attribute 'get'");
  });
});
