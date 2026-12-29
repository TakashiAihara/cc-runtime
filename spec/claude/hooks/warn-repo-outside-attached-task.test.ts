// warn-repo-outside-attached-task: attach 中の kaneo タスクが名指ししていない repo への書き込み (gh repo / pr / release create) で
// 警告する (PreToolUse の Bash。止めずに additionalContext を返す)。
// claude-config の tests/warn-repo-outside-attached-task.sh を外から叩く形に移したもの。
//
// kaneo は箱の偽物 (attach の中身は FAKE_ATTACHED の JSON、FAKE_SHAPE があればそれをそのまま出す、FAKE_FAIL で exit 1)。
// cwd の repo は箱の中の git repo の origin で作る。既定の cwd はその repo で、origin を使わせたくないケースは
// 箱の root (git repo ではない) にする。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { run } from "../../lib/run.ts";
import { Sandbox } from "../../lib/sandbox.ts";
import { hookCommand } from "../../lib/targets.ts";

let sb: Sandbox;
let repoDir: string;
beforeEach(() => {
  sb = new Sandbox();
  repoDir = sb.path("repo");
  mkdirSync(repoDir, { recursive: true });
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-C", repoDir, ...args], { env: { PATH: sb.env.PATH!, HOME: sb.home } });
    if (!r.success) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  };
  git("init", "-q");
  git("remote", "add", "origin", "git@github.com:Owner/ollama-cloud-review.git");
  sb.stub(
    "kaneo",
    {
      body: [
        'printf "%s\\n" "$KANEO_SESSION_ID" > "$FAKE_SEEN"',
        'if [ -n "${FAKE_SHAPE:-}" ]; then printf "%s\\n" "$FAKE_SHAPE"; exit 0; fi',
        `printf '{"attached": %s}\\n' "\${FAKE_ATTACHED:-null}"`,
        '[ -n "${FAKE_FAIL:-}" ] && exit 1',
        "exit 0",
      ].join("\n"),
    },
  );
});
afterEach(() => sb.dispose());

const TASK = '{"number": 3, "title": "openrouter-review を作る", "projectName": "CodeRabbit 総合", "projectSlug": "coderabbit"}';

type Opts = { cwd?: string; attached?: string; shape?: string; fail?: boolean; env?: Record<string, string | undefined> };

async function hook(command: string, o: Opts = {}) {
  const payload = { tool_name: "Bash", session_id: "sess-xyz", cwd: o.cwd ?? repoDir, tool_input: { command } };
  return await run(sb, hookCommand(sb, "warn-repo-outside-attached-task"), {
    stdin: payload,
    env: {
      FAKE_SEEN: sb.path("seen"),
      FAKE_ATTACHED: o.attached ?? TASK,
      FAKE_SHAPE: o.shape,
      FAKE_FAIL: o.fail ? "1" : undefined,
      ...o.env,
    },
  });
}

/** Python の json.dumps(ensure_ascii=False) + print の形 */
function output(message: string): string {
  return `{"hookSpecificOutput": {"hookEventName": "PreToolUse", "additionalContext": ${JSON.stringify(message)}}}\n`;
}

function warning(ref: string, title: string, repos: string): string {
  return output(
    `WARNING: attach 中の kaneo タスク ${ref}「${title}」は repo ${repos} を名指ししていません。\n` +
      "global CLAUDE.md の kaneo 節: 題に無い repo への書き込み (repo の作成・PR・release) は、" +
      "同じ流れの続きでも主題の変更として扱い、書く前に新しいタスクとセッションを提案する。\n" +
      "この警告はコマンドを止めていません。この repo へ次に書き込む前に、" +
      "新しいタスクとセッションをユーザーに提案してください。",
  );
}

const UNREADABLE = output(
  "WARNING: `kaneo session status --json` の出力に attached がありません (kaneo の出力の形が" +
    "変わった)。hook-scripts/warn-repo-outside-attached-task.py は attach 中のタスクと repo を" +
    "照合できていません。ユーザーに報告してください。",
);

async function expectWarn(command: string, o: Opts = {}) {
  const r = await hook(command, o);
  expect({ command, exit: r.exitCode, stderr: r.stderr }).toEqual({ command, exit: 0, stderr: "" });
  expect(r.stdout).toContain('"additionalContext"');
  expect(r.stdout).toContain("名指ししていません");
  return r;
}

async function expectQuiet(command: string, o: Opts = {}) {
  const r = await hook(command, o);
  expect({ command, exit: r.exitCode, stdout: r.stdout, stderr: r.stderr }).toEqual({ command, exit: 0, stdout: "", stderr: "" });
}

async function expectUnreadable(command: string, o: Opts = {}) {
  const r = await hook(command, o);
  expect({ command, exit: r.exitCode, stdout: r.stdout, stderr: r.stderr }).toEqual({ command, exit: 0, stdout: UNREADABLE, stderr: "" });
}

describe("警告する", () => {
  test("pr create (cwd の origin が題に無い)。出力の形、session id を kaneo に渡すこと、参照は slug#番号", async () => {
    const r = await expectWarn("gh pr create --draft --title x --body y");
    expect(r.stdout).toBe(warning("coderabbit#3", "openrouter-review を作る", "Owner/ollama-cloud-review"));
    expect(readFileSync(sb.path("seen"), "utf8")).toBe("sess-xyz\n");
    expect(r.stdout).toContain("coderabbit#3");
    expect(sb.calls("kaneo").map((c) => c.argv)).toEqual([["session", "status", "--json"]]);
  });
  test("repo create の位置引数", async () => {
    await expectWarn("gh repo create octocat/ollama-cloud-review --public", { cwd: sb.root });
  });
  test("release create の -R", async () => {
    await expectWarn("gh release create v1 -R octocat/ollama-cloud-review", { cwd: sb.root });
  });
  test("cd した先の origin", async () => {
    await expectWarn(`cd ${repoDir} && gh pr create --fill`, { cwd: sb.root });
  });
  test("bash -c の中", async () => {
    await expectWarn("bash -c 'gh pr create --fill'");
  });
  test("前置きの代入を飛ばす", async () => {
    await expectWarn("FOO=1 gh pr create --repo x/other --fill", { cwd: sb.root });
  });
  test("前の行のコメントで後ろを落とさない", async () => {
    await expectWarn("# open the PR\ngh pr create -R x/other --fill", { cwd: sb.root });
  });
  test("コメント行の引用符で落ちない", async () => {
    await expectWarn("# don't merge yet\ngh pr create -R x/other --fill", { cwd: sb.root });
  });
  test("行末のコメントで後ろを落とさない", async () => {
    await expectWarn("gh pr view 1 # look\ngh pr create -R x/other --fill", { cwd: sb.root });
  });
  test("$( ) の中の create", async () => {
    await expectWarn("url=$(gh pr create -R x/other --fill)", { cwd: sb.root });
  });
  test("行頭の $( ) の create", async () => {
    await expectWarn("$(gh pr create -R x/other --fill)", { cwd: sb.root });
  });
  test("( ) の中の create", async () => {
    await expectWarn("(gh pr create -R x/other --fill)", { cwd: sb.root });
  });
  test("repo 名の重複は 1 つにまとめる", async () => {
    const r = await expectWarn("gh pr create -R x/foo --fill; gh pr create -R x/foo --fill");
    expect(r.stdout).not.toContain("x/foo, x/foo");
    expect(r.stdout).toBe(warning("coderabbit#3", "openrouter-review を作る", "x/foo"));
  });
  test("違う repo は出てきた順に並べる", async () => {
    const r = await expectWarn("gh pr create -R x/b --fill; gh pr create -R x/a --fill; gh pr create -R x/b --fill");
    expect(r.stdout).toBe(warning("coderabbit#3", "openrouter-review を作る", "x/b, x/a"));
  });
  test("前方一致だけの repo は名指しではない", async () => {
    await expectWarn("gh pr create --repo octocat/openrouter --fill");
  });
  test("後方一致だけの repo は名指しではない", async () => {
    await expectWarn("gh pr create --repo octocat/review --fill");
  });
  test("題でも project でもない repo", async () => {
    await expectWarn("gh repo create octocat/cr", { attached: '{"number":5,"title":"整理","projectName":"総合","projectSlug":"cr-hub"}' });
  });
  test("記号だけの repo 名を名指しに数えない", async () => {
    await expectWarn("gh pr create -R x/.. --fill", { attached: '{"number":6,"title":"整理","projectName":"総合"}' });
  });
});

describe("黙る", () => {
  test("release create の -R は cwd より優先", async () => {
    await expectQuiet("gh release create v1 -R octocat/openrouter-review");
  });
  test("cd しなければ origin は無い", async () => {
    await expectQuiet("gh pr create --fill", { cwd: sb.root });
  });
  test("--repo= の形も cwd より優先", async () => {
    await expectQuiet("gh pr create --repo=x/openrouter-review --fill");
  });
  test("行継続の先の --repo", async () => {
    await expectQuiet("gh pr create --fill \\\n  --repo x/openrouter-review");
  });
  test("空の引数の後ろの --repo", async () => {
    await expectQuiet('gh pr create --body "" --repo x/openrouter-review');
  });
  test("題が名指しする repo (表記ゆれ)", async () => {
    await expectQuiet("gh pr create --repo octocat/OpenRouter_Review --fill");
  });
  test("project 名だけが名指しする repo", async () => {
    await expectQuiet("gh repo create octocat/cr-hub", { attached: '{"number":5,"title":"整理","projectName":"CR_Hub","projectSlug":"p1"}' });
  });
  test("project slug だけが名指しする repo", async () => {
    await expectQuiet("gh repo create octocat/cr-hub", { attached: '{"number":5,"title":"整理","projectName":"総合","projectSlug":"cr-hub"}' });
  });
  test("対象外の gh (pr view)", async () => {
    await expectQuiet("gh pr view 3");
    expect(sb.calls("kaneo")).toEqual([]);
  });
  test("引用符の中の文言", async () => {
    await expectQuiet('echo "gh pr create を使う"');
  });
  test("heredoc の中の文言", async () => {
    await expectQuiet("cat <<EOF\ngh pr create --repo x/y\nEOF");
  });
  test("cwd の origin を名指しするタスク", async () => {
    await expectQuiet("gh pr create --fill", { attached: '{"number":4,"title":"ollama-cloud-review を作る","projectName":"CodeRabbit 総合"}' });
  });
  test("attach が無い", async () => {
    await expectQuiet("gh pr create --fill", { attached: "null" });
  });
  test("kaneo が失敗で返る", async () => {
    await expectQuiet("gh pr create --fill", { fail: true });
  });
});

describe("kaneo の出力の形が変わったら黙らずに言う", () => {
  test.each([
    ["attached が無い", '{"sessionId": "x", "task": null}'],
    ["JSON でない", "not json"],
    ["object でない", "null"],
    ["attached が object でない", '{"attached": "236"}'],
    ["attached が空の object", '{"attached": {}}'],
  ])("%s", async (_label, shape) => {
    await expectUnreadable("gh pr create --fill", { shape });
  });
});

describe("壊れた入力", () => {
  test("tool_input が null でも落ちない", async () => {
    const r = await run(sb, hookCommand(sb, "warn-repo-outside-attached-task"), { stdin: '{"tool_name":"Bash","tool_input":null}' });
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", ""]);
  });
  test.each(["not json", "", "\ufeff{}", "{"])("壊れた入力 %p は fail-closed (exit 2)", async (stdin) => {
    const r = await run(sb, hookCommand(sb, "warn-repo-outside-attached-task"), { stdin });
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([2, "", "BLOCKED: hook input could not be parsed; refusing to guess.\n"]);
  });
});

describe("移すときに足したもの", () => {
  test("kaneo が無い機械では黙る", async () => {
    Bun.spawnSync(["rm", "-f", `${sb.bin}/kaneo`]);
    await expectQuiet("gh pr create --fill");
  });
  test("session_id が無ければ KANEO_SESSION_ID を足さない (継いだ値のまま)", async () => {
    const r = await run(sb, hookCommand(sb, "warn-repo-outside-attached-task"), {
      stdin: { tool_name: "Bash", cwd: repoDir, tool_input: { command: "gh pr create --fill" } },
      env: { FAKE_SEEN: sb.path("seen"), FAKE_ATTACHED: TASK, KANEO_SESSION_ID: "from-env" },
    });
    expect(r.stdout).toContain("名指ししていません");
    expect(readFileSync(sb.path("seen"), "utf8")).toBe("from-env\n");
  });
  test("閉じない引用符 (shlex の ValueError) は黙って通す", async () => {
    await expectQuiet("gh pr create -R x/other --title 'oops");
    expect(sb.calls("kaneo")).toEqual([]);
  });
  test("題の非 ASCII・改行・引用符はそのまま JSON に書く (ensure_ascii=False)", async () => {
    const r = await expectWarn("gh pr create -R x/other --fill", { attached: '{"number": 7, "title": "\\"整理\\"\\n🙂 ☃", "projectName": "総合"}' });
    expect(r.stdout).toBe(warning("総合#7", '"整理"\n🙂 ☃', "x/other"));
  });
  test("題・番号が無い・数や list の題は Python の str() の形で書く", async () => {
    const r = await expectWarn("gh pr create -R x/other --fill", { attached: '{"title": [1, "a\'b", null, 1.0, true], "projectSlug": "", "projectName": "pn"}' });
    expect(r.stdout).toBe(warning("pn#None", `[1, "a'b", None, 1.0, True]`, "x/other"));
  });
  test("cd の ~ は HOME に開く", async () => {
    await expectQuiet("cd ~/nowhere && gh pr create --fill", { cwd: repoDir });
  });
  test("tool_input が真の非 dict なら Python では例外で落ちる (exit 1)", async () => {
    const r = await run(sb, hookCommand(sb, "warn-repo-outside-attached-task"), { stdin: '{"tool_input":"x"}' });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toEndWith("\nAttributeError: 'str' object has no attribute 'get'\n");
  });
  test("題に対になっていない surrogate があると UnicodeEncodeError で落ち、何も出さない (exit 1)", async () => {
    const r = await hook("gh pr create -R x/other --fill", { attached: '{"number": 3, "title": "a\\ud800"}' });
    expect([r.exitCode, r.stdout]).toEqual([1, ""]);
    expect(r.stderr).toContain("UnicodeEncodeError: ");
  });
  test("payload が dict でなければ Python では例外で落ちる (exit 1)", async () => {
    const r = await run(sb, hookCommand(sb, "warn-repo-outside-attached-task"), { stdin: "[]" });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toEndWith("\nAttributeError: 'list' object has no attribute 'get'\n");
  });
  test("cwd が文字列でないと cd で落ちる (exit 1)、cd しなければ origin が引けないだけ", async () => {
    const cd = await run(sb, hookCommand(sb, "warn-repo-outside-attached-task"), {
      stdin: { cwd: 5, tool_input: { command: "cd x && gh pr create --fill" } },
      env: { FAKE_SEEN: sb.path("seen"), FAKE_ATTACHED: TASK },
    });
    expect(cd.exitCode).toBe(1);
    expect(cd.stderr).toEndWith("\nTypeError: expected str, bytes or os.PathLike object, not int\n");
    const plain = await run(sb, hookCommand(sb, "warn-repo-outside-attached-task"), {
      stdin: { cwd: 5, tool_input: { command: "gh pr create --fill" } },
      env: { FAKE_SEEN: sb.path("seen"), FAKE_ATTACHED: TASK },
    });
    expect([plain.exitCode, plain.stdout, plain.stderr]).toEqual([0, "", ""]);
  });
});
