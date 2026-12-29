// block-pr-ready-without-milestone: milestone の付いていない PR を ready に上げるのを止める (PreToolUse の Bash)。
// claude-config の tests/block-pr-ready-without-milestone.sh と、tests/hook-scripts-old-python.sh の fail-closed を外から叩く形に移したもの。
//
// gh は箱の偽物。`pr view` は GH_MILESTONE (空なら milestone 無し)、`api .../milestones` は GH_COUNT (件数) を返す。
// 本物の gh は数字でも URL でもブランチでもない引数 ($p など) を引けず exit 1 になるので、偽物も同じにする。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { run } from "../../lib/run.ts";
import { Sandbox } from "../../lib/sandbox.ts";
import { hookCommand } from "../../lib/targets.ts";

let sb: Sandbox;
beforeEach(() => {
  sb = new Sandbox();
});
afterEach(() => sb.dispose());

const FAKE_GH = `case "$1 $2" in
  "pr view")
    case "\${3:-}" in *'$'*|*'\`'*) exit 1 ;; esac
    if [ -n "\${GH_MILESTONE:-}" ]; then echo '{"milestone":{"title":"v1"}}'; else echo '{"milestone":null}'; fi ;;
  "api repos/octocat/x/milestones"|"api repos/{owner}/{repo}/milestones") echo "\${GH_COUNT:-0}" ;;
  *) exit 1 ;;
esac`;

const DENIAL = `BLOCKED: milestone の付いていない PR を ready に上げようとしています。

\`ta.pr.ready-check\` を使ってください。rebase behind 0 / draft 解除 / milestone /
CI green / 未解決スレッド 0 の 5 点を見て、不足があれば解消まで実行します。

  /ta.pr.ready-check <PR_NUMBER>

milestone だけ付けて進めるなら:

  gh pr edit <PR_NUMBER> --milestone '<title>'

この hook は実行前の PR 状態を gh に問い合わせるので、同じ Bash 呼び出しに
\`gh pr edit --milestone\` を並べても拒否されます。edit は別の呼び出しで先に打ってください。

この repo が milestone を使っていなければ、このゲートは何も言いません。止まったのは
milestone が定義されている repo で、その PR にだけ付いていないからです。

詳細は global CLAUDE.md の「PR を draft → ready に上げる前は必ず ta.pr.ready-check」を参照。
`;

const PARSE = "BLOCKED: hook input could not be parsed; refusing to guess.\n";
const NOT_OBJECT = "BLOCKED: hook input is not a JSON object; refusing to guess.\n";

const hook = (stdin: string | object, env: Record<string, string | undefined> = {}) =>
  run(sb, hookCommand(sb, "block-pr-ready-without-milestone"), { stdin, env });

/** 偽の gh を置き、command を流す */
async function gate(command: string, env: Record<string, string | undefined> = {}) {
  sb.stub("gh", { body: FAKE_GH });
  return await hook({ tool_input: { command } }, { GH_COUNT: "2", ...env });
}

async function expectBlocked(command: string, env: Record<string, string | undefined> = {}) {
  const r = await gate(command, env);
  expect({ command, exit: r.exitCode }).toEqual({ command, exit: 2 });
  expect(r.stderr).toBe(DENIAL);
  expect(r.stdout).toBe("");
}

async function expectPassed(command: string, env: Record<string, string | undefined> = {}) {
  const r = await gate(command, env);
  expect({ command, exit: r.exitCode, stderr: r.stderr }).toEqual({ command, exit: 0, stderr: "" });
  expect(r.stdout).toBe("");
}

describe("塞ぐ: 先頭が gh でも、キーワードの後ろなら gh", () => {
  test.each([
    ["plain", "gh pr ready 10 --repo octocat/x"],
    ["do", "for p in 9 7 8; do gh pr ready 9 --repo octocat/x; done"],
    ["then", "if true; then gh pr ready 9 --repo octocat/x; fi"],
    ["else", "if false; then :; else gh pr ready 9 --repo octocat/x; fi"],
    ["否定 !", "! gh pr ready 9 --repo octocat/x"],
    ["do が二重", "while true; do then gh pr ready 9 --repo octocat/x; done"],
  ])("%s", async (_label, command) => {
    await expectBlocked(command);
  });

  test("ready の前に引く: pr view <番号> --repo <repo> --json milestone、次に api repos/<repo>/milestones --jq length", async () => {
    await expectBlocked("gh pr ready 10 --repo octocat/x");
    expect(sb.calls("gh").map((c) => c.argv)).toEqual([
      ["pr", "view", "10", "--repo", "octocat/x", "--json", "milestone"],
      ["api", "repos/octocat/x/milestones", "--jq", "length"],
    ]);
  });
});

describe("塞ぐ: ループ変数の番号は引けないので milestone のある repo では止める", () => {
  // GH_MILESTONE=v1 は「引数が消えて現在のブランチの PR を引いた」読み違いを拾うため
  test.each([
    ["$p", "for p in 9 7 8; do gh pr ready $p --repo octocat/x; done"],
    ['"$p"', 'for p in 9 7 8; do gh pr ready "$p" --repo octocat/x; done'],
    ["${p}", "for p in 9; do gh pr ready ${p} --repo octocat/x; done"],
    ["$(...)", 'gh pr ready $(gh pr list --json number -q ".[0].number") --repo octocat/x'],
    ["バッククォート", "gh pr ready `echo 9` --repo octocat/x"],
    ['"バッククォート"', 'gh pr ready "`echo 9`" --repo octocat/x'],
  ])("%s", async (_label, command) => {
    await expectBlocked(command, { GH_MILESTONE: "v1" });
  });

  test("変数の番号は pr view を引かずに repo の milestone の数だけを見る", async () => {
    await expectBlocked("for p in 9; do gh pr ready $p --repo octocat/x; done", { GH_MILESTONE: "v1" });
    expect(sb.calls("gh").map((c) => c.argv)).toEqual([["api", "repos/octocat/x/milestones", "--jq", "length"]]);
  });
});

describe("通す", () => {
  test("milestone が付いている (リテラルの番号は引ける)", async () => {
    await expectPassed("for p in 9; do gh pr ready 9 --repo octocat/x; done", { GH_MILESTONE: "v1" });
  });
  test("変数でも、repo が milestone を定義していない", async () => {
    await expectPassed("for p in 9 7; do gh pr ready $p --repo octocat/x; done", { GH_COUNT: "0" });
  });
  test("do の後ろでも、repo が milestone を定義していない", async () => {
    await expectPassed("for p in 9; do gh pr ready 9 --repo octocat/x; done", { GH_COUNT: "0" });
  });
  test("引数なし (現在のブランチの PR) は変数ではない", async () => {
    await expectPassed("gh pr ready --repo octocat/x", { GH_MILESTONE: "v1" });
    expect(sb.calls("gh")[0]!.argv).toEqual(["pr", "view", "--repo", "octocat/x", "--json", "milestone"]);
  });
  test("単一引用符の中の $ は展開されないので変数ではない", async () => {
    await expectPassed("gh pr ready '$x' --repo octocat/x", { GH_MILESTONE: "v1" });
  });
  test.each([
    ["別コマンド", "for p in 9; do gh pr view $p; done"],
    ["文字列の中", 'echo "do gh pr ready $p"'],
    ["単一引用符の中", "echo 'do gh pr ready $p'"],
    ["do が語の一部", "echo todo gh pr ready"],
  ])("gh pr ready を含まない / 文字列の中: %s", async (_label, command) => {
    await expectPassed(command);
    expect(sb.calls("gh")).toEqual([]);
  });
});

describe("移すときに足したもの", () => {
  test("bash -c '...' の中の ready も見る (_shell_c の surface)", async () => {
    await expectBlocked("bash -c 'gh pr ready 9 --repo octocat/x'");
  });
  test("heredoc の本文は見ない", async () => {
    await expectPassed("cat <<EOF\ngh pr ready 9 --repo octocat/x\nEOF");
  });
  test("--repo= の形", async () => {
    await expectBlocked("gh pr ready 9 --repo=octocat/x");
  });
  test("--repo の無い ready は {owner}/{repo} の milestone を数える", async () => {
    await expectBlocked("gh pr ready 9");
    expect(sb.calls("gh").map((c) => c.argv)).toEqual([
      ["pr", "view", "9", "--json", "milestone"],
      ["api", "repos/{owner}/{repo}/milestones", "--jq", "length"],
    ]);
  });
  test("gh が無い機械では見ない", async () => {
    const r = await hook({ tool_input: { command: "gh pr ready 9 --repo octocat/x" } });
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", ""]);
  });
  test("gh が答えない (失敗) なら通す", async () => {
    sb.stub("gh", { exit: 1 });
    const r = await hook({ tool_input: { command: "gh pr ready 9 --repo octocat/x" } });
    expect([r.exitCode, r.stderr]).toEqual([0, ""]);
  });
  test.each([
    ["数でない", "many"],
    ["空", ""],
    ["空白つきの 3", "  3  "],
    ["0", "0"],
    ["全角の数字 (Unicode の 10 進)", "３"],
    ["全角の 0", "０"],
  ])("milestone の数の読み方: %s", async (_label, count) => {
    sb.stub("gh", { body: `case "$1" in pr) echo '{"milestone":null}';; api) printf '%s\\n' ${JSON.stringify(count)};; esac` });
    const r = await hook({ tool_input: { command: "gh pr ready 9 --repo a/b" } });
    const want = /^\s*[3３]\s*$/.test(count) ? 2 : 0;
    expect({ count, exit: r.exitCode }).toEqual({ count, exit: want });
  });
  test.each([
    ["JSON でない", "not json"],
    ["object でない", "[1]"],
    ["milestone が空の object", '{"milestone":{}}'],
  ])("pr view の答えが %s", async (_label, view) => {
    sb.stub("gh", { body: `case "$1" in pr) printf '%s\\n' ${JSON.stringify(view)};; api) echo 2;; esac` });
    const r = await hook({ tool_input: { command: "gh pr ready 9 --repo a/b" } });
    // 読めない・dict でないものは通す。空の dict は milestone 無しとして数える
    expect(r.exitCode).toBe(view === '{"milestone":{}}' ? 2 : 0);
  });
  test("command の非 ASCII と NaN を含む payload", async () => {
    sb.stub("gh", { body: FAKE_GH });
    const r = await hook('{"x": NaN, "tool_input": {"command": "echo 日本語 && gh pr ready 9 --repo octocat/x"}}', { GH_COUNT: "2" });
    expect(r.exitCode).toBe(2);
  });
  test("command が無い・空・tool_input が無いなら通す", async () => {
    sb.stub("gh", { body: FAKE_GH });
    for (const p of [{}, { tool_input: {} }, { tool_input: { command: "" } }, { tool_input: { command: null } }, { tool_input: { command: 0 } }]) {
      const r = await hook(p);
      expect({ p, exit: r.exitCode, stderr: r.stderr }).toEqual({ p, exit: 0, stderr: "" });
    }
  });
  test("tool_input が dict でないと Python では例外で落ちる (exit 1。止めない)", async () => {
    const r = await hook({ tool_input: null });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toStartWith("Traceback (most recent call last):\n");
    expect(r.stderr).toEndWith("\nAttributeError: 'NoneType' object has no attribute 'get'\n");
  });
  test("command が文字列でない真の値でも例外で落ちる (exit 1)", async () => {
    const r = await hook({ tool_input: { command: 42 } });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toEndWith("\nTypeError: expected string or bytes-like object, got 'int'\n");
  });
});

describe("fail-closed: 壊れた入力", () => {
  test.each([
    ["not json", PARSE],
    ["garbage", PARSE],
    ["", PARSE],
    ["\ufeff{}", PARSE],
    ["[]", NOT_OBJECT],
    ["null", NOT_OBJECT],
    ['"x"', NOT_OBJECT],
  ])("%p は exit 2", async (stdin, msg) => {
    sb.stub("gh", { body: FAKE_GH });
    const r = await hook(stdin);
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([2, "", msg]);
  });
  // Python の sys.stdin は locale で読み方が変わる。C.UTF-8 (箱の LANG) では読めない byte を surrogate にして読み進め、
  // strict の locale では UnicodeDecodeError で読めない入力になる
  const badUtf8 = async (env: Record<string, string | undefined>) => {
    sb.stub("gh", { body: FAKE_GH });
    const p = sb.path("bad.json");
    await Bun.write(p, new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]));
    return await run(sb, ["sh", "-c", '"$@" < "$0"', p, ...hookCommand(sb, "block-pr-ready-without-milestone")], { env });
  };
  test("UTF-8 でない入力: C.UTF-8 では読めない byte を surrogate にして読む (command が無いので通す)", async () => {
    const r = await badUtf8({});
    expect([r.exitCode, r.stderr]).toEqual([0, ""]);
  });
  test("UTF-8 でない入力: strict で読む設定では exit 2", async () => {
    const r = await badUtf8({ PYTHONIOENCODING: "utf-8:strict" });
    expect([r.exitCode, r.stderr]).toEqual([2, PARSE]);
  });
});
