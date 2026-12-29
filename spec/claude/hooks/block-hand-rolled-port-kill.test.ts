// block-hand-rolled-port-kill: ss で listen を引いた同じ呼び出しで kill まで繋ぐ手組みを止める (port-kill を使わせる)。
// ss の読み取りだけ・`kill -0` (生存確認)・ss を経由しない kill は通す。読めない入力は exit 2。
// claude-config の tests/block-hand-rolled-port-kill.sh と tests/shell-c-hook-bypass.sh の分を移したもの。
// .sh の末尾の負のコントロール (script の `kill -0` の除外を書き換えて、通すべき 2 件が止まることを見る) は script の中を
// 書き換える形なので移していない。同じことは「通す: ss + kill -0 / kill -s 0」のテストが Bun 版を壊したときに落ちることで見る。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { bash, expectAllowed, expectBlocked, expectPyCrash, gate, PARSE_DENIAL } from "../../lib/py-gate.ts";
import { Sandbox } from "../../lib/sandbox.ts";

let sb: Sandbox;
beforeEach(() => {
  sb = new Sandbox();
});
afterEach(() => sb.dispose());

const NAME = "block-hand-rolled-port-kill";
const HEAD = "BLOCKED: ss の出力から PID を掘って kill しています。";
const hook = (stdin: string | object) => gate(sb, NAME, stdin);
const cmd = (command: unknown) => hook(bash(command));

const DENIAL = `BLOCKED: ss の出力から PID を掘って kill しています。

\`port-kill <port>...\` を使ってください。

  port-kill --dry-run 4399     何を止めるか (PID + cmdline) を先に出す
  port-kill 4399               止めて、解放されたことまで確認する

手で組むと毎回失うもの: 何を殺すか確認する段、kill 後の解放確認、そして
\`pkill -f\` / \`grep -f\` が自分のコマンドラインにマッチして自滅する事故の回避。

ss の読み取りだけ (\`ss -lntp | grep <port>\`) は拒否していません。禁止しているのは
同じ呼び出しの中で kill まで繋ぐことです。

ポートではなくプロセス名で止めたいなら port-kill の対象外なので、\`pgrep -x <name>\`
から PID を出す形にしてください (ss を経由しない)。

詳細は global CLAUDE.md の「Shell / cwd」節の port-kill の項を参照。
`;

describe("block-hand-rolled-port-kill: sh -c の中も見る (shell-c-hook-bypass.sh)", () => {
  const BAD = "ss -lntp | grep 4300 | kill 123";
  test("直書きは止める (文面は全文で見る)", async () => {
    const r = await cmd(BAD);
    expect({ exit: r.exitCode, stdout: r.stdout, stderr: r.stderr }).toEqual({ exit: 2, stdout: "", stderr: DENIAL });
  });
  test("bash -c '...' で包んでも止める", async () => expectBlocked(await cmd(`bash -c '${BAD}'`), HEAD));
  test('sh -c "..." で包んでも止める', async () => expectBlocked(await cmd(`sh -c "${BAD}"`), HEAD));
  test("無害な命令は通す", async () => expectAllowed(await cmd("ss -lnt | grep 4300")));
});

describe("block-hand-rolled-port-kill: 止める (ss で listen を引いて同じ呼び出しで kill)", () => {
  for (const [label, c] of [
    ["ss | awk | kill", 'ss -lntp | awk "/:4300/{print $7}" | grep -o "pid=[0-9]*" | cut -d= -f2 | xargs kill'],
    ["ss ; kill <pid>", 'PID=$(ss -lntp | grep 4300 | grep -o "pid=[0-9]*" | cut -d= -f2); kill $PID'],
    ["ss ; pkill", "ss -lnt | grep 4300 && pkill -f akapen"],
    ["単独の & でも区切る", "ss -lnt & kill 12345"],
    ["ss ; kill -9", "ss -lnt | grep -q :4300 && kill -9 12345"],
    ["$(kill ...) の形", "ss -lntp | grep 4300; $(kill 1)"],
    ["( の後ろの kill", "ss -lnt; (kill 1)"],
    ["kill -s 9 は生存確認ではない", "ss -lnt; kill -s 9 1"],
    ["ss の前が ; でも見る", "x;ss -plnt | xargs -r kill"],
  ] as const) {
    test(label, async () => expectBlocked(await cmd(c), HEAD));
  }
});

describe("block-hand-rolled-port-kill: 通す", () => {
  for (const [label, c] of [
    ["ss 読み取りのみ", "ss -lntp | grep 4300"],
    ["ss + kill -0", 'ss -lnt | grep -q ":4302 " && echo listening; kill -0 "$(cat /tmp/p.pid)" && echo alive'],
    ["ss + kill -s 0", 'ss -lnt | grep -q ":4302 "; kill -s 0 12345 && echo alive'],
    ["pgrep からの kill", "pgrep -x akapen | xargs -r kill"],
    ["引用符の中", 'echo "ss -lntp | kill は手で組まない"'],
    ["xargs だが kill でない", "ss -lnt | xargs echo"],
    ["ss が listen を引かない (-t だけ)", "ss -t | grep 4300 | xargs kill"],
    ["heredoc の中", "cat <<EOF\nss -lntp | xargs kill\nEOF"],
    ["killall は対象の名前ではない", "ss -lnt; killall akapen"],
    // flag は l → n → t の順にしか見ない (Python 版のまま。-tlnp は素通りする)
    ["ss の flag が -tlnp の順なら見ない (既知の取りこぼし)", "ss -tlnp | grep 4300 | xargs kill"],
  ] as const) {
    test(label, async () => expectAllowed(await cmd(c)));
  }
});

describe("block-hand-rolled-port-kill: 入力の形", () => {
  test("壊れた JSON は exit 2 (fail-closed)", async () => {
    const r = await hook("not json");
    expect({ exit: r.exitCode, stdout: r.stdout, stderr: r.stderr }).toEqual({ exit: 2, stdout: "", stderr: PARSE_DENIAL });
  });
  test("command が無い・偽の値なら通す", async () => {
    expectAllowed(await hook({ tool_input: {} }));
    expectAllowed(await cmd(""));
  });
  test("command が文字列でない真の値は TypeError で落ちる", async () => {
    expectPyCrash(await cmd({ c: "ss -lnt; kill 1" }), "TypeError: expected string or bytes-like object, got 'dict'");
  });
  test("payload が object でなければ AttributeError で落ちる", async () => {
    expectPyCrash(await hook("true"), "AttributeError: 'bool' object has no attribute 'get'");
  });
});
