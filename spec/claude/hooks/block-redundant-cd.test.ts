// block-redundant-cd: 既定 cwd と同じ場所への cd・`git -C <cwd>`・用の無い `cd /tmp` を exit 2 で止める。
// claude-config の tests/block-redundant-cd.sh (cd /tmp の規則) を移し、cd / -C の判定と、Python と JS で食い違いうる入力を足したもの。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { run } from "../../lib/run.ts";
import { Sandbox } from "../../lib/sandbox.ts";
import { hookCommand } from "../../lib/targets.ts";

let sb: Sandbox;
beforeEach(() => {
  sb = new Sandbox();
});
afterEach(() => sb.dispose());

/** tests/block-redundant-cd.sh の CWD と同じく、無い場所 */
const CWD = "/root/some/project";

const hook = (stdin: string | object, env: Record<string, string | undefined> = {}) =>
  run(sb, hookCommand(sb, "block-redundant-cd"), { stdin, env });
const cmd = (command: string, cwd: string = CWD) => hook({ tool_input: { command }, cwd });

const CD_TMP_HEAD = "BLOCKED: 用の無い `cd /tmp` です。\n";

describe("block-redundant-cd: cd /tmp (tests/block-redundant-cd.sh)", () => {
  const blocked: Array<[string, string]> = [
    ["gh", "cd /tmp && gh api repos/o/r"],
    ["akapen", "cd /tmp && akapen comments X.md"],
    ["inf-run", "cd /tmp && inf-run --only KANEO_API_KEY -- kaneo board"],
    ["末尾スラッシュ", "cd /tmp/ && curl -s http://x"],
    ["クォート", 'cd "/tmp" && python3 -c "print(1)"'],
    // CD_SEGMENT は行末までを引数に取るので、剥がさないと "/tmp 2>/dev/null" がパスとして比較され素通りする (2026-09-09)
    ["2>/dev/null", "cd /tmp 2>/dev/null; gh pr view 1"],
    [">out 2>&1", "cd /tmp >out 2>&1; gh api x"],
  ];
  for (const [label, command] of blocked) {
    test(`塞ぐ: ${label}`, async () => {
      const r = await cmd(command);
      expect(r.exitCode).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.stderr.startsWith(CD_TMP_HEAD)).toBe(true);
    });
  }

  const passed: Array<[string, string]> = [
    ["agy", "cd /tmp && agy -p 'x' --output-format json"],
    ["claude -p", "cd /tmp && claude -p 'x'"],
    ["agy が後段", 'cd /tmp && echo start && agy -p "x"'],
    ["agy + リダイレクト", 'cd /tmp 2>/dev/null && agy -p "x"'],
    ["/tmp のサブ dir", "cd /tmp/work && ls"],
    ["空白入りパス", 'cd "/tmp dir" && ls'],
    ["cd 無し", "gh api repos/o/r"],
    ["文字列の中", 'echo "cd /tmp && gh api x"'],
    ["heredoc の中", "cat <<EOS\ncd /tmp && gh api x\nEOS"],
  ];
  for (const [label, command] of passed) {
    test(`通す: ${label}`, async () => {
      const r = await cmd(command);
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe("");
    });
  }

  test("文面は全部 (cd /tmp)", async () => {
    const r = await cmd("cd /tmp && gh api x");
    expect(r.stderr).toBe(`BLOCKED: 用の無い \`cd /tmp\` です。

cwd を外部に渡すのは agy (workspace として登録する) と claude (その repo の
CLAUDE.md を読む) だけです。それ以外の CLI は cwd を送らないので、\`cd /tmp\` を
付けても打鍵が増えるだけです。

  cd /tmp && agy -p '...'      # OK (workspace 汚染を避ける)
  cd /tmp && claude -p '...'   # OK (repo の CLAUDE.md を読ませない)
  cd /tmp && gh api ...        # NG -> gh api ...
  cd /tmp && akapen comments X # NG -> akapen comments X

一時ファイルが要るなら \`/tmp\` ではなく \`$(scratchpad)\` を使います
(並列セッションと名前が衝突しません)。

実測: 2026-09-07 の 1 セッションで 33 回中 29 回が不要でした。過去 1 か月では
全体 668 回。CLAUDE.md は「cd /tmp が要るのは agy だけ」と明記していますが、
/tmp は cwd の外なので冗長 cd の判定に掛からず、気づく契機がありませんでした。

詳細は global CLAUDE.md の「よく使う外部 CLI」節 (agy) を参照。
`);
  });
});

describe("block-redundant-cd: 既定 cwd への cd", () => {
  const proj = () => {
    const p = sb.path("proj");
    mkdirSync(p, { recursive: true });
    return p;
  };

  test("cwd と同じ絶対パスへの cd を塞ぎ、引数を文面に出す", async () => {
    const p = proj();
    const r = await cmd(`cd ${p} && git status`, p);
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toBe(`BLOCKED: 既定 cwd と同じ場所へ cd しています (${p})。

Bash ツールの cwd はセッションのプロジェクトルートに固定されており、harness が毎回
そこへ戻します。この cd は何も変えていません。

先頭の \`cd ... &&\` を外してコマンドだけ書いてください。
別ディレクトリを触るなら cd ではなく -C / 絶対パスを使います:

  git -C <path> status
  cat <path>/file

cd が要るのは repodir・notes・他 repo など既定 cwd の外に出るときだけです。

詳細は global CLAUDE.md の「Shell / cwd」節を参照。
`);
  });

  test("引用符・末尾の / ・. ・リダイレクト・-- ・サブシェルの括弧も同じ場所として塞ぐ", async () => {
    const p = proj();
    for (const c of [`cd "${p}" && ls`, `cd ${p}/ && ls`, "cd . && ls", `cd ${p} 2>/dev/null; ls`, `cd -- ${p} && ls`, `(cd ${p} && ls)`, `{ cd ${p}; ls; }`]) {
      const r = await cmd(c, p);
      expect([c, r.exitCode]).toEqual([c, 2]);
    }
  });

  test("symlink 越しでも同じ場所なら塞ぐ (realpath で比べる)", async () => {
    const p = proj();
    symlinkSync(p, sb.path("link"));
    expect((await cmd(`cd ${sb.path("link")} && ls`, p)).exitCode).toBe(2);
    expect((await cmd(`cd ${p} && ls`, sb.path("link"))).exitCode).toBe(2);
  });

  test("~ は HOME に展開する", async () => {
    expect((await cmd("cd ~ && ls", sb.home)).exitCode).toBe(2);
    expect((await cmd("cd ~/ && ls", sb.home)).exitCode).toBe(2);
  });

  test("別の場所・変数・cd - ・glob・cd だけは通す", async () => {
    const p = proj();
    for (const c of ["cd /etc && ls", 'cd "$RD" && ls', "cd - && ls", "cd pro* && ls", "cd", "echo cd ."]) {
      const r = await cmd(c, p);
      expect([c, r.exitCode, r.stderr]).toEqual([c, 0, ""]);
    }
  });

  test("bash -c の中の cd も見る", async () => {
    const p = proj();
    expect((await cmd(`bash -c 'cd ${p} && ls'`, p)).exitCode).toBe(2);
  });

  test("cwd が payload に無ければ CLAUDE_PROJECT_DIR を使い、どちらも無ければ通す", async () => {
    const p = proj();
    expect((await hook({ tool_input: { command: `cd ${p} && ls` } }, { CLAUDE_PROJECT_DIR: p })).exitCode).toBe(2);
    expect((await hook({ tool_input: { command: `cd ${p} && ls` }, cwd: "" }, { CLAUDE_PROJECT_DIR: p })).exitCode).toBe(2);
    expect((await hook({ tool_input: { command: `cd ${p} && ls` } })).exitCode).toBe(0);
  });

  test("引数の非 ASCII はそのまま文面に出す", async () => {
    const p = sb.path("日本語 dir");
    mkdirSync(p, { recursive: true });
    const r = await cmd(`cd "${p}" && ls`, p);
    expect(r.exitCode).toBe(2);
    expect(r.stderr.split("\n")[0]).toBe(`BLOCKED: 既定 cwd と同じ場所へ cd しています (${p})。`);
  });
});

describe("block-redundant-cd: git -C <既定 cwd>", () => {
  test("同一コマンド内の代入まで遡って -C を解決し、生の引数を文面に出す", async () => {
    const p = sb.path("proj");
    mkdirSync(p, { recursive: true });
    const r = await cmd(`V=${p}; git -C "$V" status`, p);
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toBe(`BLOCKED: 既定 cwd を \`-C\` に渡しています ("$V")。

-C の先が cwd なら、そのコマンドをそのまま打つのと等価です。同じパス文字列を
打ち直しているだけで、repodir の ULID を焼き込むぶん次のセッションで壊れます。

  git -C "$V" status   ->   git status
  git -C "$V" add X     ->   git add X

-C / 絶対パスが要るのは repodir・notes・他 repo など既定 cwd の外を触るときだけです。

詳細は global CLAUDE.md の「Shell / cwd」節を参照。
`);
  });

  test("直書き・前置きの代入・相対の . も塞ぐ", async () => {
    const p = sb.path("proj");
    mkdirSync(p, { recursive: true });
    for (const c of [`git -C ${p} log`, `V=${p} git -C "$V" add x`, "git -C . status", `X=1 Y=2 git -C ${p} diff`]) {
      expect([c, (await cmd(c, p)).exitCode]).toEqual([c, 2]);
    }
  });

  test("別の場所・解決できない変数・git 以外は通す", async () => {
    const p = sb.path("proj");
    mkdirSync(p, { recursive: true });
    for (const c of ["git -C /etc status", 'git -C "$RD" status', `make -C ${p}`, `V=$(pwd); git -C "$V" status`]) {
      expect([c, (await cmd(c, p)).exitCode]).toEqual([c, 0]);
    }
  });
});

describe("block-redundant-cd: 読めない入力", () => {
  test("壊れた JSON は止める (tests/block-redundant-cd.sh の fail-closed)", async () => {
    const r = await hook("not json");
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toBe("BLOCKED: hook input could not be parsed; refusing to guess.\n");
  });

  test("空の stdin・BOM 付きも読めないとして止める", async () => {
    for (const s of ["", "\ufeff{}"]) {
      const r = await hook(s);
      expect(r.exitCode).toBe(2);
      expect(r.stderr).toBe("BLOCKED: hook input could not be parsed; refusing to guess.\n");
    }
  });

  test("object でない JSON は止める", async () => {
    for (const s of ["[]", "1", '"x"', "null"]) {
      const r = await hook(s);
      expect(r.exitCode).toBe(2);
      expect(r.stderr).toBe("BLOCKED: hook input is not a JSON object; refusing to guess.\n");
    }
  });

  test("Python の json が読む NaN / Infinity は読める", async () => {
    const r = await hook(`{"x": NaN, "y": -Infinity, "tool_input": {"command": "cd /tmp && gh api x"}, "cwd": "${CWD}"}`);
    expect(r.exitCode).toBe(2);
    expect(r.stderr.startsWith(CD_TMP_HEAD)).toBe(true);
  });

  test("command が無い・空・偽の値なら通す", async () => {
    for (const p of [{}, { tool_input: {} }, { tool_input: { command: "" } }, { tool_input: { command: 0 }, cwd: CWD }, { tool_input: { command: [] }, cwd: CWD }]) {
      const r = await hook(p);
      expect([JSON.stringify(p), r.exitCode, r.stderr]).toEqual([JSON.stringify(p), 0, ""]);
    }
  });

  test("tool_input が dict でない・command が文字列でない真の値は、Python と同じく受けていない例外で exit 1", async () => {
    const cases: Array<[object, string]> = [
      [{ tool_input: [] }, "AttributeError: 'list' object has no attribute 'get'"],
      [{ tool_input: null }, "AttributeError: 'NoneType' object has no attribute 'get'"],
      [{ tool_input: { command: 5 }, cwd: CWD }, "TypeError: expected string or bytes-like object, got 'int'"],
      [{ tool_input: { command: ["ls"] }, cwd: CWD }, "TypeError: expected string or bytes-like object, got 'list'"],
    ];
    for (const [p, last] of cases) {
      const r = await hook(p);
      expect(r.exitCode).toBe(1);
      expect(r.stderr.startsWith("Traceback (most recent call last):\n")).toBe(true);
      expect(r.stderr.trimEnd().split("\n").at(-1)).toBe(last);
    }
  });

  test("NaN の command は真なので TypeError (float)", async () => {
    const r = await hook(`{"tool_input": {"command": NaN}, "cwd": "/x"}`);
    expect(r.exitCode).toBe(1);
    expect(r.stderr.trimEnd().split("\n").at(-1)).toBe("TypeError: expected string or bytes-like object, got 'float'");
  });

  test("cwd が文字列でない真の値は、cd を解決するときに TypeError", async () => {
    const r = await hook({ tool_input: { command: "cd /etc && ls" }, cwd: 5 });
    expect(r.exitCode).toBe(1);
    expect(r.stderr.trimEnd().split("\n").at(-1)).toBe("TypeError: expected str, bytes or os.PathLike object, not int");
    // cd が無ければ cwd は使われない
    expect((await hook({ tool_input: { command: "ls" }, cwd: 5 })).exitCode).toBe(0);
  });

  test("壊れた UTF-8 は C.UTF-8 では surrogateescape で読み、文面の中の壊れたバイトは \\udcff の字で書く", () => {
    const bytes = Buffer.concat([
      Buffer.from('{"tool_input":{"command":"cd /nonexistent/x'),
      Buffer.from([0xff]),
      Buffer.from(' && ls"},"cwd":"/nonexistent/x'),
      Buffer.from([0xff]),
      Buffer.from('"}'),
    ]);
    const r = Bun.spawnSync(hookCommand(sb, "block-redundant-cd"), { cwd: sb.home, env: sb.env, stdin: bytes, stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode).toBe(2);
    expect(r.stderr.toString().split("\n")[0]).toBe("BLOCKED: 既定 cwd と同じ場所へ cd しています (/nonexistent/x\\udcff)。");
  });
});

// 末尾の / を `/+$` で落とすと、/ の並びの後ろに別の字がある引数で 2 乗の時間になる (20 万個で約 20 秒)
test("cd の先に / が 20 万個並んでも 5 秒未満で、末尾の / だけを落として /tmp と比べる", async () => {
  const slashes = "/".repeat(200_000);
  const other = await cmd(`cd /tmp${slashes}x && gh api x`);
  const tmp = await cmd(`cd /tmp${slashes} && gh api x`);
  expect([other.exitCode, tmp.exitCode]).toEqual([0, 2]);
  expect(other.durationMs).toBeLessThan(5000);
}, 60_000);
