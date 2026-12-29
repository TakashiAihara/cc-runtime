// block-pipe-exit-misread: パイプの直後に `$?` を読む Bash の命令を止める (その `$?` は末尾の tail などの値で、前の命令のものではない)。
// 末尾が出力を切る・整える道具のときだけ止め、pipefail / pipestatus を使っていれば通す。大文字の PIPESTATUS は bash -c / bash << の中でだけ通す。
// 読めない入力は exit 2。claude-config の tests/block-pipe-exit-misread.sh を移したもの。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { bash, expectAllowed, expectBlocked, expectPyCrash, gate, NOT_OBJECT_DENIAL, PARSE_DENIAL } from "../../lib/py-gate.ts";
import { Sandbox } from "../../lib/sandbox.ts";

let sb: Sandbox;
beforeEach(() => {
  sb = new Sandbox();
});
afterEach(() => sb.dispose());

const NAME = "block-pipe-exit-misread";
const head = (word: string) => `BLOCKED: パイプの直後に \`$?\` を読んでいます (末尾が \`${word}\`)。`;
const hook = (stdin: string | object) => gate(sb, NAME, stdin);
const cmd = (command: unknown) => hook(bash(command));

const denial = (word: string) => `BLOCKED: パイプの直後に \`$?\` を読んでいます (末尾が \`${word}\`)。

その \`$?\` は **\`${word}\` の終了コード**で、パイプの前のコマンドのものではありません。
\`${word}\` はほぼ 0 を返すので、前のコマンドが失敗していても成功に見えます。

  NG: bun run build 2>&1 | tail -15; echo "exit=$?"
  OK: set -o pipefail; bun run build 2>&1 | tail -15; echo "exit=$?"
  OK: bun run build 2>&1 | tail -15; echo "exit=$pipestatus[1]"
  OK: bun run build > "$(scratchpad build.log)" 2>&1; echo "exit=$?"; tail -15 "$(scratchpad build.log)"

\`pipefail\` / zsh の \`$pipestatus[1]\` を使っていれば通ります。bash の \`\${PIPESTATUS[0]}\` はこの shell (zsh) では空なので、\`bash -c '...'\` の中でだけ通します。パイプの末尾が tail / head のような出力を切る道具でなければ (\`| grep\`、stdin を渡した本体) 通ります。

詳細は global CLAUDE.md の「成否を判定するコマンドをパイプに繋がない」を参照。
`;

describe("block-pipe-exit-misread: 止めるもの (過去 1 か月の実データの形)", () => {
  test('| tail の直後に echo "exit=$?" (文面は全文で見る)', async () => {
    const r = await cmd('bun run build:web 2>&1 | tail -15; echo "--- exit=$? ---"');
    expect({ exit: r.exitCode, stdout: r.stdout, stderr: r.stderr }).toEqual({ exit: 2, stdout: "", stderr: denial("tail") });
  });
  for (const [label, c, word] of [
    ['| head の直後に echo "rc=$?"', 'inf-run --only KANEO_API_KEY -- kaneo project list 2>&1 | head -30; echo "rc=$?"', "head"],
    ["改行で区切った次の行で $? を読む", 'git rebase origin/main 2>&1 | tail -15\necho "rebase exit=$?"', "tail"],
    ["$? を変数に受ける", "bun run typecheck | tail -3; rc=$?", "tail"],
    ["sh -c の中", `sh -c 'bun run lint | tail -5; echo "exit=$?"'`, "tail"],
    ["|& (stderr も流すパイプ)", 'bun run build |& tail -5; echo "exit=$?"', "tail"],
    ["末尾が sed", 'bun run build 2>&1 | sed -n 1,5p; echo "exit=$?"', "sed"],
    ["zsh で bash の PIPESTATUS を読む (空になるので塞ぐ)", 'bun run build | tail -3; echo "tail=$? build=${PIPESTATUS[0]}"', "tail"],
    ["&& で繋いだ次の文", "make | wc -l && echo $?", "wc"],
    ["|| で繋いだ次の文", "make | sort || echo $?", "sort"],
    ["末尾がパスで書いた道具 (basename で見る)", "make | /usr/bin/tee log; echo $?", "tee"],
    ["double quote の中の $? も読む", 'make | cat; echo "$?"', "cat"],
  ] as const) {
    test(label, async () => {
      const r = await cmd(c);
      expect({ exit: r.exitCode, stderr: r.stderr }).toEqual({ exit: 2, stderr: denial(word) });
    });
  }
});

describe("block-pipe-exit-misread: 通すもの", () => {
  for (const [label, c] of [
    ["pipefail を先に立てている", 'set -o pipefail; bun run build | tail -3; echo "exit=$?"'],
    ["bash -c の中の PIPESTATUS は通す", `bash -c 'bun run build | tail -3; echo "exit=$? \${PIPESTATUS[0]}"'`],
    ["bash << の PIPESTATUS も通す", "bash <<EOF\nbun run build | tail -3; echo $? ${PIPESTATUS[0]}\nEOF"],
    ["zsh の pipestatus で読む", 'bun run build | tail -3; echo "tail=$? build=$pipestatus[1]"'],
    ["grep の一致を見る", 'ls bin/ | grep -i coolify; echo "rc=$?"'],
    ["stdin を渡して本体の終了コードを見る (hook を手で叩く形)", `echo '{"a":1}' | ~/.claude/hook-scripts/x.py >/dev/null 2>&1; echo "exit=$?"`],
    ["jq の終了コードを見る", 'curl -s x | jq -e .ok; echo "rc=$?"'],
    ["パイプの無いコマンドの $?", 'bun run build > /tmp/b.log 2>&1; echo "exit=$?"; tail -3 /tmp/b.log'],
    ['引用符の中の | (grep -E "a|b" の後の $?)', 'grep -E "a|b" file; echo "rc=$?"'],
    ["|| (OR) はパイプではない", 'cmd || true; echo "exit=$?"'],
    ["single quote の中の $? (規約を説明する文字列)", "bun run build | tail -3; echo 'exit=$? は tail の値'"],
    ["ヒアドキュメントの中身", `cat <<'X'\nbun run build | tail -3; echo "exit=$?"\nX`],
    ["$? を読まない", "bun run build | tail -3; echo done"],
    ["$? を読むのが 2 つ後の文", "make | tail; echo a; echo $?"],
    ["パイプの後ろが空", "make |; echo $?"],
  ] as const) {
    test(label, async () => expectAllowed(await cmd(c)));
  }
});

describe("block-pipe-exit-misread: 入力の形", () => {
  test("壊れた JSON は exit 2 (fail-closed)", async () => {
    const r = await hook("not json");
    expect({ exit: r.exitCode, stdout: r.stdout, stderr: r.stderr }).toEqual({ exit: 2, stdout: "", stderr: PARSE_DENIAL });
  });
  test("payload が object でなければ exit 2", async () => {
    const r = await hook("[]");
    expect({ exit: r.exitCode, stderr: r.stderr }).toEqual({ exit: 2, stderr: NOT_OBJECT_DENIAL });
  });
  test("tool_input が object でなければ AttributeError で落ちる", async () => {
    expectPyCrash(await hook({ tool_input: 1 }), "AttributeError: 'int' object has no attribute 'get'");
  });
  test("command が無い・空・空の list なら通す", async () => {
    expectAllowed(await hook({ tool_input: {} }));
    expectAllowed(await cmd(""));
    expectAllowed(await cmd([]));
  });
  // `"PIPESTATUS" in command` を先に見るので、None や数は Python と同じく「回せない」TypeError で落ちる
  for (const [v, type] of [
    [null, "NoneType"],
    [0, "int"],
    [1.5, "float"],
    [false, "bool"],
  ] as const) {
    test(`command が ${type} なら TypeError (not iterable) で落ちる`, async () => {
      expectPyCrash(await cmd(v), `TypeError: argument of type '${type}' is not iterable`);
    });
  }
  test("command が list / dict なら TypeError (re に渡せない) で落ちる", async () => {
    expectPyCrash(await cmd(["make | tail; echo $?"]), "TypeError: expected string or bytes-like object, got 'list'");
    expectPyCrash(await cmd(["PIPESTATUS"]), "TypeError: expected string or bytes-like object, got 'list'");
    expectPyCrash(await cmd({ PIPESTATUS: 1 }), "TypeError: expected string or bytes-like object, got 'dict'");
  });
});
