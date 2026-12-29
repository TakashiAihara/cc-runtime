// block-scratchpad-hardcoded-path: scratchpad の絶対パス (/tmp/claude-<uid>/<cwd>/<session uuid>/...) を直書きした Bash の
// 命令を止める。tasks/<id> (background task の出力) は同じく止めるが、案内の先が違う (Read の道具と完了の通知)。
// CLI 経由・uuid の無いパス・規約を説明する文章 (引用符・heredoc の中) は通す。読めない入力は exit 2。
// claude-config の tests/block-scratchpad-hardcoded-path.sh を移したもの。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { bash, expectAllowed, expectBlocked, expectPyCrash, gate, PARSE_DENIAL } from "../../lib/py-gate.ts";
import { Sandbox } from "../../lib/sandbox.ts";

let sb: Sandbox;
beforeEach(() => {
  sb = new Sandbox();
});
afterEach(() => sb.dispose());

const NAME = "block-scratchpad-hardcoded-path";
const HEAD = "BLOCKED: scratchpad の絶対パスを直書きしています。";
const TASK_HEAD = "BLOCKED: background task の出力を Bash から絶対パスで読んでいます。";
const hook = (stdin: string | object) => gate(sb, NAME, stdin);
const cmd = (command: unknown) => hook(bash(command));

const U = "0d090472-1a2b-4c3d-8e4f-5a6b7c8d9e0f";
const SESS = `/tmp/claude-0/-root--ccx-github-com-x-y-01ABC/${U}`;

const DENIAL = `BLOCKED: scratchpad の絶対パスを直書きしています。

このパスはセッション固有です。写して使うと次の 3 つが起きます:

  - 古いノートや memory から写すと、別セッションの scratchpad に黙って書き込む
  - session uuid を含むので、同じコマンドが次のセッションで壊れる
  - /tmp や /tmp/claude-<uid>/ に縮めると、並列セッションと名前が衝突する

CLI で解決してください:

  SP=$(scratchpad)          # このセッションの scratchpad
  scratchpad shots/01.png   # 中のパスも作れる

env が無ければ空文字ではなく exit 2 で落ちるので、$SP が空のまま進みません。

harness の環境説明にこのパスが出ていますが、それは「どこにあるかの説明」であって
コマンドに書き写すためのものではありません。

詳細は global CLAUDE.md の CLI tools 節 (scratchpad) を参照。
`;

const taskDenial = (id: string) => `BLOCKED: background task の出力を Bash から絶対パスで読んでいます。

Read ツールでそのパスを読んでください。Agent の出力は subagent の transcript なので読まず、
完了通知を待ちます。output が空なのは死亡の証拠にならず、\`ps\` にも出ません。終了は harness の
通知で受けます (即死も failed の通知で届く)。止めるなら TaskStop の task_id=${id} です。

このパスは harness が task 通知に出しますが、写して使うと scratchpad の直書きと
同じ事故が起きます (古い記録から写して別セッションのファイルを読む / session uuid
を含むので次のセッションで壊れる)。

詳細は global CLAUDE.md の「仕掛けた ≠ 動いている」節を参照。
`;

describe("block-scratchpad-hardcoded-path: 1. 直書きの scratchpad のパスは止める", () => {
  test("止めて、scratchpad の CLI を案内する (文面は全文で見る)", async () => {
    const r = await cmd(`cat ${SESS}/scratchpad/notes.md`);
    expect({ exit: r.exitCode, stdout: r.stdout, stderr: r.stderr }).toEqual({ exit: 2, stdout: "", stderr: DENIAL });
    expect(r.stderr).toContain("SP=$(scratchpad)");
  });
  for (const c of [
    `ls ${SESS}`,
    `cat /tmp/claude-1000/x/${U.toUpperCase()}/scratchpad/a`,
    `bash -c 'cat ${SESS}/scratchpad/a'`,
    `sh -c "cat ${SESS}/scratchpad/a"`,
  ]) {
    test(`止める: ${JSON.stringify(c)}`, async () => expectBlocked(await cmd(c), HEAD));
  }
});

describe("block-scratchpad-hardcoded-path: 2. task の出力のパスも止めるが、案内が違う", () => {
  test("Read の道具と完了の通知を案内し、TaskStop の task id を出す (文面は全文で見る)", async () => {
    const r = await cmd(`cat ${SESS}/tasks/bup9q8gyl.output`);
    expect({ exit: r.exitCode, stdout: r.stdout, stderr: r.stderr }).toEqual({ exit: 2, stdout: "", stderr: taskDenial("bup9q8gyl") });
    expect(r.stderr).toContain("Read ツール");
    expect(r.stderr).toContain("failed の通知");
    expect(r.stderr).toContain("Agent の出力は subagent の transcript");
    // 消えた TaskOutput の道具は名指ししない
    expect(r.stderr).not.toContain("TaskOutput");
    expect(r.stderr).toContain("TaskStop の task_id=bup9q8gyl");
    // scratchpad 側の案内が混ざらない (混ざるなら分岐していない)
    expect(r.stderr).not.toContain("SP=$(scratchpad)");
  });
  test("task id は \\w と - の並び (Unicode の文字も含む)", async () => {
    const r = await cmd(`tail ${SESS}/tasks/ab-c_9é.output`);
    expect({ exit: r.exitCode, stderr: r.stderr }).toEqual({ exit: 2, stderr: taskDenial("ab-c_9é") });
  });
  test("TASKS の大文字も task として扱う (IGNORECASE)", async () => expectBlocked(await cmd(`cat ${SESS}/TASKS/x1`), TASK_HEAD));
});

describe("block-scratchpad-hardcoded-path: 3. ふつうの作業は止めない", () => {
  for (const [label, c] of [
    ["CLI 経由", 'SP=$(scratchpad); cat "$SP/notes.md"'],
    ["session uuid の無い /tmp のパス", "cat /tmp/claude-0/some-dir/notes.md"],
    ["引用符の中に書いた規約", `echo 'never write ${SESS}/scratchpad by hand'`],
    ["heredoc の中", `bash <<'EOS'\ncat ${SESS}/scratchpad/x\nEOS\n`],
    ["uuid の桁が足りない", `cat /tmp/claude-0/x/0d090472-1a2b-4c3d-8e4f-5a6b7c8d9e0/a`],
  ] as const) {
    test(label, async () => expectAllowed(await cmd(c)));
  }
});

describe("block-scratchpad-hardcoded-path: 4. 読めない入力は通さない", () => {
  test("JSON でなければ exit 2", async () => {
    const r = await hook("not json");
    expect({ exit: r.exitCode, stdout: r.stdout, stderr: r.stderr }).toEqual({ exit: 2, stdout: "", stderr: PARSE_DENIAL });
  });
  test("command が無い・偽の値なら通す", async () => {
    expectAllowed(await hook({ tool_input: {} }));
    expectAllowed(await cmd(0));
  });
  test("command が文字列でない真の値は TypeError で落ちる", async () => {
    expectPyCrash(await cmd([`cat ${SESS}/a`]), "TypeError: expected string or bytes-like object, got 'list'");
  });
  test("payload が object でなければ AttributeError で落ちる", async () => {
    expectPyCrash(await hook('"x"'), "AttributeError: 'str' object has no attribute 'get'");
  });
});
