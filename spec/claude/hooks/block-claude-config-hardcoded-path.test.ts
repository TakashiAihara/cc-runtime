// block-claude-config-hardcoded-path: claude-config の clone の絶対パス (~/.ghq/github.com/TakashiAihara/claude-config) を
// 直書きした Bash の命令を止める。引用符と heredoc の中身は見ないが、`bash -c '...'` の中は見る。
// claude-config の tests/shell-c-hook-bypass.sh の block-claude-config-hardcoded-path の分を移したもの。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { bash, expectAllowed, expectBlocked, expectPyCrash, gate, PARSE_DENIAL } from "../../lib/py-gate.ts";
import { Sandbox } from "../../lib/sandbox.ts";

let sb: Sandbox;
beforeEach(() => {
  sb = new Sandbox();
});
afterEach(() => sb.dispose());

const NAME = "block-claude-config-hardcoded-path";
const HEAD = "BLOCKED: claude-config の絶対パスをハードコードしています。";
const hook = (stdin: string | object) => gate(sb, NAME, stdin);
const cmd = (command: unknown) => hook(bash(command));

const DENIAL = `BLOCKED: claude-config の絶対パスをハードコードしています。

clone 位置はホスト依存です (~/.ghq のホストと ~/.ghq_src のホストがある)。
このホストでは通っても、同じコマンドが別ホストで壊れます。

cc-path で解決してください:

  CC=$(cc-path)
  git -C "$CC" status --short
  cc-path skills/<name>/SKILL.md

cd は不要です。git なら -C、他のコマンドでも "$CC/..." で組み立てます。
$(dirname "$(readlink -f ~/.claude/CLAUDE.md)") も同じ結果になりますが書かないでください。
この形が残っていると、読んだ人が写して手書きに戻ります。

詳細は global CLAUDE.md の「claude-config / .bootup 配下の変更は…」節を参照。
`;

describe("block-claude-config-hardcoded-path: sh -c の中も見る (shell-c-hook-bypass.sh)", () => {
  const BAD = "ls /root/.ghq/github.com/TakashiAihara/claude-config/bin";
  test("直書きは止める (文面は全文で見る)", async () => {
    const r = await cmd(BAD);
    expect({ exit: r.exitCode, stdout: r.stdout, stderr: r.stderr }).toEqual({ exit: 2, stdout: "", stderr: DENIAL });
  });
  test("bash -c '...' で包んでも止める", async () => expectBlocked(await cmd(`bash -c '${BAD}'`), HEAD));
  test('sh -c "..." で包んでも止める', async () => expectBlocked(await cmd(`sh -c "${BAD}"`), HEAD));
  test("無害な命令は通す", async () => expectAllowed(await cmd('ls "$(cc-path)/bin"')));
});

describe("block-claude-config-hardcoded-path: home の書き方と ghq の置き方", () => {
  for (const c of [
    "cat /home/alice/.ghq/github.com/TakashiAihara/claude-config/README.md",
    "cd /Users/bob/.ghq_src/github.com/TakashiAihara/claude-config && git status",
    "ls ~/.ghq/github.com/TakashiAihara/claude-config",
    "ls $HOME/.ghq/github.com/TakashiAihara/claude-config",
    "ls ${HOME}/.ghq/github.com/TakashiAihara/claude-config",
    "git -C ~/.GHQ/GitHub.com/takashiaihara/Claude-Config log",
    // Python の re.IGNORECASE は i を ı (U+0131) / İ (U+0130) にも当てる
    "ls ~/.ghq/gıthub.com/TakashİAihara/claude-confıg",
    "ls ~/.ghq/github.com/TakashiAihara/claude-config-old",
  ]) {
    test(`止める: ${JSON.stringify(c)}`, async () => expectBlocked(await cmd(c), HEAD));
  }
  for (const c of [
    "echo '~/.ghq/github.com/TakashiAihara/claude-config'",
    'git commit -m "do not write ~/.ghq/github.com/TakashiAihara/claude-config"',
    "cat > note.md <<EOF\n~/.ghq/github.com/TakashiAihara/claude-config\nEOF",
    "ls /home/alice/.ghq/github.com/TakashiAihara/other-repo",
    "ls /srv/.ghq/github.com/TakashiAihara/claude-config",
    "ls ~/src/github.com/TakashiAihara/claude-config",
  ]) {
    test(`通す: ${JSON.stringify(c)}`, async () => expectAllowed(await cmd(c)));
  }
});

describe("block-claude-config-hardcoded-path: 入力の形", () => {
  test("JSON でなければ exit 2 で止める", async () => {
    const r = await hook("not json");
    expect({ exit: r.exitCode, stdout: r.stdout, stderr: r.stderr }).toEqual({ exit: 2, stdout: "", stderr: PARSE_DENIAL });
  });
  test("command が無い・偽の値なら通す", async () => {
    expectAllowed(await hook({ tool_input: {} }));
    expectAllowed(await cmd(null));
    expectAllowed(await cmd([]));
  });
  test("command が文字列でない真の値は TypeError で落ちる", async () => {
    expectPyCrash(await cmd(["ls"]), "TypeError: expected string or bytes-like object, got 'list'");
  });
  test("payload が object でなければ AttributeError で落ちる", async () => {
    expectPyCrash(await hook("[]"), "AttributeError: 'list' object has no attribute 'get'");
  });
});
