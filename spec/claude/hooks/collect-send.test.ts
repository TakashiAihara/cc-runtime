// collect-send: hook payload をマスクしてから収集基盤 (Vector) に送る。
// 送り先は偽の curl で受け、届いた argv / stdin だけを見る。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fakeAwsKeyId, fakeGithubPat, sentPayloads } from "../../lib/collect-helpers.ts";
import { payload, preToolUseBash, userPromptSubmit } from "../../lib/payload.ts";
import { REPO, ROOT } from "../../lib/repo.ts";
import { run } from "../../lib/run.ts";
import { Sandbox } from "../../lib/sandbox.ts";
import { nested } from "../../lib/py-gate.ts";
import { bunOnly, hookCommand } from "../../lib/targets.ts";

// 実在しない宛先。curl は偽物なので、どこにも出ない
const URL_OF_VECTOR = "http://vector.invalid:1";

let sb: Sandbox;
beforeEach(() => {
  sb = new Sandbox({ env: { CLAUDE_HOOKS_VECTOR_URL: URL_OF_VECTOR } });
  sb.stub("curl");
});
afterEach(() => sb.dispose());

const send = (stdin: string | object, env: Record<string, string | undefined> = {}) =>
  run(sb, hookCommand(sb, "collect-send"), { stdin, env });

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

describe("collect-send: 送り方", () => {
  test("CLAUDE_HOOKS_VECTOR_URL に JSON を POST し、payload に _collected_at と _host を足す", async () => {
    const p = userPromptSubmit("hello", { cwd: "/x" });
    const r = await send(p);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    const calls = sb.calls("curl");
    expect(calls).toHaveLength(1);
    const argv = calls[0]!.argv;
    expect(argv).toContain("http://vector.invalid:1");
    expect(argv.join(" ")).toContain("-X POST");
    expect(argv.join(" ")).toContain("-H Content-Type: application/json");
    const [sent] = sentPayloads(sb);
    // 元の項目はそのまま残る (収集側が読めなくなると意味が無い)
    expect(sent).toMatchObject(p);
    expect(Object.keys(sent!).sort()).toEqual([...Object.keys(p), "_collected_at", "_host"].sort());
    expect(sent!._collected_at).toMatch(ISO_UTC);
    expect(typeof sent!._host).toBe("string");
    expect(sent!._host).not.toBe("");
  });

  bunOnly("CLAUDE_HOOKS_VECTOR_URL が未設定でも空でも curl を起動せず、exit 0 で何も出さない", async () => {
    for (const url of [undefined, ""]) {
      const r = await send(payload("Stop"), { CLAUDE_HOOKS_VECTOR_URL: url });
      expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", ""]);
    }
    expect(sb.calls("curl")).toHaveLength(0);
  });

  test("送るときの timeout は短い (届かなければ捨てる前提)", async () => {
    await send(payload("Stop"));
    const argv = sb.calls("curl")[0]!.argv.join(" ");
    expect(argv).toContain("--connect-timeout 1");
    expect(argv).toContain("--max-time 5");
  });
});

describe("collect-send: 数の書き方", () => {
  // shell 版の 2 段 (python が読んで書く → jq 1.7 が読み直して書く) と同じ字面。NaN は null、inf は最大の double になる
  test("小数・指数・NaN / Infinity・桁の多い整数", async () => {
    await send('{"n":[1.0,1e-05,1e16,-0.0,NaN,Infinity,-Infinity,12345678901234567890]}');
    const argv = sb.calls("curl")[0]!.argv;
    const body = argv[argv.indexOf("--data-raw") + 1]!;
    const want = '{"n":[1.0,0.00001,1E+16,-0.0,null,1.7976931348623157e+308,-1.7976931348623157e+308,12345678901234567890],';
    expect(body.slice(0, want.length)).toBe(want);
  });
});

describe("collect-send: 桁の多い整数", () => {
  test("4300 桁を越える整数があれば送らず、exit 0 で何も出さない (4300 桁は送る)", async () => {
    const r = await send(`{"n":${"1".repeat(4301)}}`);
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", ""]);
    expect(sb.calls("curl")).toHaveLength(0);
    await send(`{"n":${"1".repeat(4300)}}`);
    expect(sb.calls("curl")).toHaveLength(1);
  });
});

describe("collect-send: 片割れの surrogate", () => {
  test("あれば送らず exit 0 (対になっていれば送る)", async () => {
    const r = await send('{"x":{"y":["a\\ud800"]}}');
    expect([r.exitCode, r.stdout]).toEqual([0, ""]);
    expect(sb.calls("curl")).toHaveLength(0);
    await send('{"x":{"y":["a\\ud83d\\ude00"]}}');
    expect(sb.calls("curl")).toHaveLength(1);
  });
});

describe("collect-send: 入れ子の深さ", () => {
  // 外側の object が 1 段なので、nested(n) は payload 全体で n + 1 段
  bunOnly("2000 段の payload は送り、2001 段は送らない", async () => {
    const r = await send(`{"x":${nested(2000)}}`);
    expect([r.exitCode, r.stdout]).toEqual([0, ""]);
    expect(sb.calls("curl")).toHaveLength(0);
    await send(`{"x":${nested(1999)}}`);
    expect(sb.calls("curl")).toHaveLength(1);
  });
});

describe("collect-send: token", () => {
  test("env の token は stdin の Authorization ヘッダで渡し、argv には出さない (ps から見える)", async () => {
    const token = `tok-${crypto.randomUUID()}`;
    await send(payload("Stop"), { CLAUDE_HOOKS_VECTOR_TOKEN: token });
    const [c] = sb.calls("curl");
    expect(c!.stdin).toBe(`Authorization: Bearer ${token}`);
    expect(c!.argv.join("\n")).not.toContain(token);
    expect(c!.argv.join(" ")).toContain("-H @-");
  });

  test("env が空なら secrets.env の値を使う (shlex の引用を外して読む)", async () => {
    sb.write(
      "home/.config/claude-mcp/secrets.env",
      [`export CLAUDE_HOOKS_VECTOR_TOKEN_X='wrong one'`, `export CLAUDE_HOOKS_VECTOR_TOKEN='file tok'"'"'q'`, ""].join("\n"),
    );
    await send(payload("Stop"), { CLAUDE_HOOKS_VECTOR_TOKEN: "" });
    const [c] = sb.calls("curl");
    expect(c!.stdin).toBe("Authorization: Bearer file tok'q");
    expect(c!.argv.join("\n")).not.toContain("file tok");
  });

  test("env に値があれば secrets.env より env を使う", async () => {
    sb.write("home/.config/claude-mcp/secrets.env", "export CLAUDE_HOOKS_VECTOR_TOKEN=from-file\n");
    await send(payload("Stop"), { CLAUDE_HOOKS_VECTOR_TOKEN: "from-env" });
    expect(sb.calls("curl")[0]!.stdin).toBe("Authorization: Bearer from-env");
  });

  test("token がどこにも無ければヘッダを付けずに送る", async () => {
    const r = await send(payload("Stop"));
    expect(r.exitCode).toBe(0);
    const [c] = sb.calls("curl");
    expect(c!.stdin).toBe("");
    expect(c!.argv.join(" ")).not.toContain("Authorization");
  });
});

describe("collect-send: マスク", () => {
  test.each([
    ["tool_input.command", (s: string) => preToolUseBash(`aws s3 ls --profile ${s}`)],
    ["prompt", (s: string) => userPromptSubmit(`use ${s} here`)],
    ["tool_response.stderr", (s: string) => payload("PostToolUseFailure", { tool_response: { stderr: `auth failed for ${s}` } })],
    ["入れ子の配列", (s: string) => payload("Stop", { messages: [{ content: [s] }] })],
  ])("%s にある秘密は伏せてから送る", async (_where, make) => {
    const secret = fakeAwsKeyId();
    const p = make(secret);
    await send(p);
    expect(sb.calls("curl")).toHaveLength(1);
    const sent = sentPayloads(sb)[0]!;
    const raw = JSON.stringify(sent);
    expect(raw).not.toContain(secret);
    expect(raw).toContain("<REDACTED:secret#");
    // 伏せた以外の項目は残る
    expect(sent).toMatchObject({ session_id: p.session_id, hook_event_name: p.hook_event_name });
  });

  test("同じ秘密は同じ番号、別の秘密は別の番号で伏せる", async () => {
    const a = fakeGithubPat();
    const b = fakeGithubPat();
    await send(userPromptSubmit(`${a} ${b} ${a}`));
    const sent = sentPayloads(sb)[0]!;
    expect(sent.prompt).toMatch(/^<REDACTED:secret#(\d+)> <REDACTED:secret#(?!\1)\d+> <REDACTED:secret#\1>$/);
  });

  test.each([
    ["空の stdin", ""],
    ["JSON でない", "not json"],
    ["HTML のエラーページ", "<html>502</html>"],
  ])("%s はマスクできないので送らず exit 0", async (_label, stdin) => {
    const r = await send(stdin);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(sb.calls("curl")).toHaveLength(0);
  });

  test("マスクの規則が読めなければ、秘密を含む payload を生で送らずに捨てる", async () => {
    const rules = sb.write("rules-broken.json", "{ not json");
    const r = await send(userPromptSubmit(`use ${fakeAwsKeyId()}`), { CLAUDE_REDACT_RULES: rules });
    expect(r.exitCode).toBe(0);
    expect(sb.calls("curl")).toHaveLength(0);
  });

  // 送信のマスクがセッションの redact map を書くと、モデル向けの redact と map を取り合う。
  // hook-run 経由では別の map に逃がしているが、event の入口から直に呼ぶと ~/.claude/redact-maps/<sid>.json に書く
  test.todo("event の入口から直に呼んでもセッションの redact map を書かない (今は書く)");
});

describe("collect-send: hook_result の切り詰め", () => {
  const hookResult = (fields: Record<string, unknown>) => payload("PreToolUse", { _kind: "hook_result", ...fields });
  const bytes = (s: unknown) => Buffer.byteLength(String(s));

  test("stdout / stderr を 2048 byte に切る", async () => {
    await send(hookResult({ stdout: "a".repeat(3000), stderr: "b".repeat(5000), stdout_bytes: 3000 }));
    const sent = sentPayloads(sb)[0]!;
    expect(sent.stdout).toBe("a".repeat(2048));
    expect(sent.stderr).toBe("b".repeat(2048));
    // 切った以外の項目は触らない
    expect(sent.stdout_bytes).toBe(3000);
  });

  test("多バイト文字は文字の境目で切る (2048 を超えない最後の文字まで)", async () => {
    await send(hookResult({ stdout: "あ".repeat(1000) }));
    const out = sentPayloads(sb)[0]!.stdout as string;
    expect(bytes(out)).toBe(2046);
    expect(out).toBe("あ".repeat(682));
  });

  test("4 byte 文字も割らない", async () => {
    await send(hookResult({ stderr: `a${"😀".repeat(600)}` }));
    const err = sentPayloads(sb)[0]!.stderr as string;
    expect(bytes(err)).toBe(2045);
    expect(err).toBe(`a${"😀".repeat(511)}`);
  });

  test("2048 byte 以下はそのまま", async () => {
    await send(hookResult({ stdout: "x".repeat(2048), stderr: "" }));
    const sent = sentPayloads(sb)[0]!;
    expect(sent.stdout).toBe("x".repeat(2048));
    expect(sent.stderr).toBe("");
  });

  test("切るのはマスクの後: 境目をまたぐ秘密も断片を残さない", async () => {
    const secret = fakeGithubPat();
    const pad = "a".repeat(2030);
    await send(hookResult({ stdout: `${pad} ${secret} tail` }));
    const sent = sentPayloads(sb)[0]!;
    const raw = JSON.stringify(sent);
    // 先に切ると token が半端な断片になり、規則に当たらずそのまま出る
    for (let i = 0; i + 8 <= secret.length; i++) expect(raw).not.toContain(secret.slice(i, i + 8));
    const out = sent.stdout as string;
    expect(bytes(out)).toBeLessThanOrEqual(2048);
    expect(out.startsWith(`${pad} <REDACTED`)).toBe(true);
  });

  test("_kind が hook_result でなければ長くても切らない", async () => {
    await send(payload("PostToolUse", { stdout: "a".repeat(3000) }));
    expect(sentPayloads(sb)[0]!.stdout).toBe("a".repeat(3000));
  });

  // 今の shell は body を curl の argv (--data-raw) に載せる。Linux は 1 引数 128KiB (MAX_ARG_STRLEN) までなので、
  // hook_result 以外の長い payload (大きな tool 出力など) は exec が E2BIG で失敗し、curl が呼ばれないまま exit 0 で黙って落ちる
  // (2026-12-18 に 140000 byte の stdout で確認)。マスク済みでも body が /proc/<pid>/cmdline から読める。
  // 置き換えでは body を stdin などで渡し、argv に載せない
  test.todo("128KiB を超える payload も送る (今は argv が E2BIG になり、送らずに落ちる)");
  test.todo("送る body を curl の argv に置かない (今は --data-raw で /proc/<pid>/cmdline から読める)");

  test("stdout / stderr が文字列でなければ触らない", async () => {
    await send(hookResult({ stdout: null, stderr: 12345 }));
    const sent = sentPayloads(sb)[0]!;
    expect(sent.stdout).toBeNull();
    expect(sent.stderr).toBe(12345);
  });
});

describe("collect-send: 失敗してもセッションを止めない", () => {
  test("curl が失敗しても exit 0 で何も出さない", async () => {
    sb.stub("curl", { exit: 7, stderr: "curl: (7) Failed to connect" });
    const r = await send(payload("PreToolUse"));
    expect(sb.calls("curl")).toHaveLength(1);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
  });

  test("curl が入っていない機械でも exit 0", async () => {
    const bare = new Sandbox({ env: { CLAUDE_HOOKS_VECTOR_URL: URL_OF_VECTOR } });
    try {
      // 前提: この箱の PATH には curl が無い (偽物も置いていない)。あれば「入っていない機械」を試せていない
      expect(Bun.which("curl", { PATH: bare.env.PATH ?? "" })).toBeNull();
      const r = await run(bare, hookCommand(bare, "collect-send"), { stdin: payload("PreToolUse") });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toBe("");
    } finally {
      bare.dispose();
    }
  });
});

describe("collect-send: 規則の写し", () => {
  // バイナリに埋めた写し (src/agents/claude/hooks/redact-rules.json) は ~/.claude/hook-scripts が claude-config に張られていない機械で使う。
  // claude-config 側だけ規則を直すと、そうした機械では古い規則でマスクし続けるので、写しとの食い違いをここで止める。
  // CC_IMPL=bun では spec/fixtures/claude-config の写し、shell では CLAUDE_CONFIG_REPO の本物と比べる
  test("埋めた規則は claude-config の redact/rules.json と同じバイト列", () => {
    const embedded = readFileSync(join(ROOT, "src", "agents", "claude", "hooks", "redact-rules.json"));
    const canonical = readFileSync(join(REPO, "redact", "rules.json"));
    if (!embedded.equals(canonical)) {
      throw new Error(
        "src/agents/claude/hooks/redact-rules.json と claude-config の redact/rules.json が食い違っている。" +
          "規則を変えたら、両方 (と spec/fixtures/claude-config/redact/rules.json) を一緒に更新すること",
      );
    }
  });
});

describe("長い空白と相対パスの HOME", () => {
  test.each([
    ["空白", " "],
    ["改行", "\n"],
  ])("入力の途中に%sが 20 万個あっても 5 秒未満で送る", async (_name, c) => {
    const r = await send(`{"a":1,${c.repeat(200_000)}"b":2}\n`);
    expect(r.exitCode).toBe(0);
    expect(sentPayloads(sb)[0]).toMatchObject({ a: 1, b: 2 });
    expect(r.durationMs).toBeLessThan(5000);
  }, 60_000);

  bunOnly("HOME が相対パスなら、cwd の secrets.env の token を付けない (対照: 絶対パスなら付ける)", async () => {
    const value = `tok-${"q".repeat(8)}`;
    const env = `export CLAUDE_HOOKS_VECTOR_TOKEN=${value}\n`;
    sb.stub("curl");
    sb.write("work/rel/.config/claude-mcp/secrets.env", env);
    const opts = { stdin: `{"a":1}`, cwd: sb.path("work") };
    await run(sb, hookCommand(sb, "collect-send"), { ...opts, env: { HOME: "rel" } });
    await run(sb, hookCommand(sb, "collect-send"), { ...opts, env: { HOME: sb.path("work", "rel") } });
    expect(sb.calls("curl").map((c) => c.stdin)).toEqual(["", `Authorization: Bearer ${value}`]);
  });
});

describe("宛先の host と対応表の置き場", () => {
  test("_host に hostname の末尾の改行は入れない", async () => {
    // shell 版は jq の入力の pipe の中で hostname を呼ぶので、偽物に stdin を読ませない
    sb.stub("hostname", { stdout: "box-7\n\n", captureStdin: false });
    sb.stub("curl");
    await send({ a: 1 });
    expect(sentPayloads(sb)[0]!._host).toBe("box-7");
  });

  test("CLAUDE_REDACT_MAP が無ければ対応表は ~/.claude/redact-maps/<session_id>.json", async () => {
    sb.stub("curl");
    await send({ session_id: "s-map", note: fakeAwsKeyId() }, { CLAUDE_REDACT_MAP: undefined });
    expect(readFileSync(join(sb.home, ".claude", "redact-maps", "s-map.json"), "utf8")).toContain("<REDACTED:secret#1>");
  });
});
