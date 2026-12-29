// block-background-output-truncation: run_in_background の Bash で、出力を `| tail` / `| head` で切り捨てる形を止める。
// stdout をファイルに落としていれば通し、foreground は見ない。読めない入力は exit 2。
// claude-config の tests/block-background-output-truncation.sh を移したもの。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { bash, expectAllowed, expectBlocked, expectPyCrash, gate, NOT_OBJECT_DENIAL, PARSE_DENIAL } from "../../lib/py-gate.ts";
import { Sandbox } from "../../lib/sandbox.ts";

let sb: Sandbox;
beforeEach(() => {
  sb = new Sandbox();
});
afterEach(() => sb.dispose());

const NAME = "block-background-output-truncation";
const head = (word: string) => `BLOCKED: run_in_background の出力を \`| ${word}\` で切り捨てています。`;
const hook = (stdin: string | object) => gate(sb, NAME, stdin);
const bg = (command: unknown, run_in_background: unknown = true) => hook(bash(command, { run_in_background }));

const denial = (word: string) => `BLOCKED: run_in_background の出力を \`| ${word}\` で切り捨てています。

background タスクの出力は完了通知まで手元に来ないので、パイプで切ると
**切り落とした分は二度と手に入りません**。長い調査を走らせて結果を自分で捨て、
同じものをもう一度回すことになります。

  NG: <cmd> | ${word} -c 100
  OK: <cmd> > "$(scratchpad)/out.json"        # 全部ファイルに落としてから
      # 完了通知が来たら好きなだけ切って読む

stdout をファイルにリダイレクトしていれば通ります。foreground の \`| ${word}\` も対象外です。

詳細は global CLAUDE.md の「Shell / cwd」節を参照。
`;

describe("block-background-output-truncation: 止めるもの", () => {
  test("background + | tail (文面は全文で見る)", async () => {
    const r = await bg("agy -p abc --output-format json | tail -c 100");
    expect({ exit: r.exitCode, stdout: r.stdout, stderr: r.stderr }).toEqual({ exit: 2, stdout: "", stderr: denial("tail") });
  });
  test("background + | head", async () => {
    const r = await bg("codex exec foo | head -120");
    expect({ exit: r.exitCode, stderr: r.stderr }).toEqual({ exit: 2, stderr: denial("head") });
  });
  test("background + 2>/dev/null | tail (stdout は捨てている)", async () => expectBlocked(await bg("agy -p abc 2>/dev/null | tail -5"), head("tail")));
  test("&> と >& はリダイレクトに数えない", async () => {
    expectBlocked(await bg("agy &>/dev/null; x | tail"), head("tail"));
    expectBlocked(await bg("agy >&2 | head"), head("head"));
  });
  test("bash -c '...' の中の | tail も見る", async () => expectBlocked(await bg("bash -c 'agy -p abc | tail -5'"), head("tail")));
  test("run_in_background は Python の真偽で見る (文字列 \"false\" や NaN も真)", async () => {
    expectBlocked(await bg("x | tail", "false"), head("tail"));
    expectBlocked(await bg("x | tail", 1), head("tail"));
    expectBlocked(await hook('{"tool_input":{"command":"x | tail","run_in_background":NaN}}'), head("tail"));
  });
});

describe("block-background-output-truncation: 通すもの", () => {
  for (const [label, c] of [
    ["ファイルに落としてから読む", "agy -p abc > /tmp/o.json 2>/tmp/o.err; head -c 6000 /tmp/o.json"],
    ["リダイレクトで保存しつつ後段の表示だけパイプで切る (実データにある形)", "agy -p abc > /tmp/o.json 2>/tmp/o.err; cat /tmp/o.json | head -120"],
    ["append リダイレクト", "agy -p abc >> /tmp/o.json; tail -5 /tmp/o.json"],
    ["引用符の中の | tail", 'echo "NG: cmd | tail -c 100"'],
    ["ヒアドキュメントの中の | tail", "cat <<EOF > /tmp/doc\ncmd | tail -c 100\nEOF"],
    ["background だが tail/head なし", "memory-scan --repo vault"],
    ["tail がパイプでなく引数", "tail -f /var/log/syslog"],
    ["| tailx は別の名前", "x | tailx"],
  ] as const) {
    test(label, async () => expectAllowed(await bg(c)));
  }
  test("foreground の | tail", async () => expectAllowed(await hook(bash("agy -p abc | tail -c 100"))));
  test("run_in_background: false / 0 / \"\" / null", async () => {
    for (const v of [false, 0, "", null]) expectAllowed(await bg("agy -p abc | tail -c 100", v));
  });
});

describe("block-background-output-truncation: 入力の形", () => {
  test("不正な JSON は exit 2 (fail-closed)", async () => {
    const r = await hook("not json at all");
    expect({ exit: r.exitCode, stdout: r.stdout, stderr: r.stderr }).toEqual({ exit: 2, stdout: "", stderr: PARSE_DENIAL });
  });
  test("payload が object でなければ exit 2", async () => {
    for (const input of ["[1]", '"x"', "null", "1"]) {
      const r = await hook(input);
      expect({ exit: r.exitCode, stderr: r.stderr }).toEqual({ exit: 2, stderr: NOT_OBJECT_DENIAL });
    }
  });
  test("tool_input が object でなければ AttributeError で落ちる", async () => {
    expectPyCrash(await hook({ tool_input: [1] }), "AttributeError: 'list' object has no attribute 'get'");
  });
  test("command が無い・偽の値なら通す", async () => {
    expectAllowed(await hook({ tool_input: { run_in_background: true } }));
    expectAllowed(await bg([]));
  });
  test("command が文字列でない真の値は TypeError で落ちる", async () => {
    expectPyCrash(await bg(5), "TypeError: expected string or bytes-like object, got 'int'");
  });
});
