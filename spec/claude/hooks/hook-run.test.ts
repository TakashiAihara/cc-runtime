// hook-run: settings.json が hook を `exec ~/.claude/hook-scripts/hook-run '<元のコマンド>'` で包む。
// Claude Code から見える結果 (stdout / stderr / exit code / signal での終わり方) は包まない場合と同じにし、
// 結果の record (_kind: hook_result) を切り離して収集基盤に送る。
// record は送り手 (collect-send.sh) が curl で POST する本文で見る。curl は偽物で、外には出ない
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { payload, preToolUseBash } from "../../lib/payload.ts";
import { pathWithout, runBytes, runInOwnGroup, waitFor } from "../../lib/proc-helpers.ts";
import { nested } from "../../lib/py-gate.ts";
import { type RunOptions, run } from "../../lib/run.ts";
import { Sandbox, shq } from "../../lib/sandbox.ts";
import { bunOnly, hookCommand, shellOnly } from "../../lib/targets.ts";

let sb: Sandbox;
beforeEach(() => {
  sb = new Sandbox({ env: { CLAUDE_HOOKS_VECTOR_URL: "http://127.0.0.1:9", CLAUDE_HOOKS_VECTOR_TOKEN: "" } });
  sb.stub("curl");
});
afterEach(() => sb.dispose());

const IN = preToolUseBash("ls", { session_id: "s1", tool_use_id: "tu1" });

const hr = (cmd: string, opts: RunOptions = {}) => run(sb, hookCommand(sb, "hook-run", cmd), { stdin: IN, ...opts });
/** settings.json と同じ形: Claude Code の /bin/sh -c が hook-run を exec する */
const prod = (cmd: string) => `exec ${hookCommand(sb, "hook-run", cmd).map(shq).join(" ")}`;

type HookRecord = {
  _kind: string;
  session_id: string | null;
  hook_event_name: string | null;
  tool_name: string | null;
  tool_use_id: string | null;
  command: string;
  exit_code: number | null;
  signal: string | null;
  duration_ms: number | null;
  started_at: string;
  stdout: string;
  stderr: string;
  stdout_bytes: number;
  stderr_bytes: number;
};

// 送った本文。送り手を curl 以外に替えるときは、ここだけを変える
const postedBodies = (): string[] =>
  sb.calls("curl").map((c) => {
    const i = c.argv.indexOf("--data-raw");
    return i >= 0 ? (c.argv[i + 1] ?? "") : c.stdin;
  });
const records = (): HookRecord[] =>
  postedBodies()
    .map((b) => JSON.parse(b) as HookRecord & { _kind?: string })
    .filter((r) => r._kind === "hook_result");
/** n 件目の record が届くまで待つ (送信は hook が返った後に切り離されて走る) */
async function nthRecord(n = 1): Promise<HookRecord> {
  expect(await waitFor(() => records().length >= n, 3000)).toBe(true);
  const r = records()[n - 1];
  if (!r) throw new Error("no record");
  return r;
}
/** 切り離された送信の後始末 (TMPDIR の作業場所) が済むまで待つ */
const tmpEmpty = () => waitFor(() => readdirSync(sb.tmp).length === 0, 3000);
const bytes = (u: Uint8Array) => Buffer.from(u);

describe("Claude Code から見える結果は包まない場合と同じ", () => {
  test.each([0, 1, 2, 7])("exit %d をそのまま返す", async (code) => {
    const r = await hr(`exit ${code}`);
    expect(r.exitCode).toBe(code);
    expect(r.signal).toBeNull();
  });

  // 素の /bin/sh -c (Claude Code が hook を走らせる形) と byte 単位で比べる
  test.each([
    ["末尾の改行が無い", "printf 'a\\nb'; printf 'x' >&2"],
    ["空行を残す", "printf 'a\\n\\n\\n'; printf '\\n\\ne\\n' >&2"],
    ["複数行の JSON", "printf '{\\n  \"decision\": \"block\",\\n  \"updatedInput\": {\"command\": \"ls\"}\\n}\\n'"],
    ["NUL と上位の byte", "printf 'a\\0b\\377c'"],
    ["stderr と exit 2 (block)", "echo reason >&2; exit 2"],
    ["&& の連鎖", "true && echo yes"],
    ["|| の代わり", "false || echo fallback"],
    ["&& の短絡と exit code", "false && echo no; exit 3"],
    ["subshell", "(echo in; exit 4)"],
    ["$HOME の展開", 'echo "$HOME"'],
    ["~ の展開", "echo ~"],
  ])("%s", async (_label, cmd) => {
    const direct = await runBytes(sb, ["/bin/sh", "-c", cmd], { stdin: IN });
    const wrapped = await runBytes(sb, hookCommand(sb, "hook-run", cmd), { stdin: IN });
    expect(wrapped.exitCode).toBe(direct.exitCode);
    expect(bytes(wrapped.stdout).equals(bytes(direct.stdout))).toBe(true);
    expect(bytes(wrapped.stderr).equals(bytes(direct.stderr))).toBe(true);
  });

  test("NUL や不正な UTF-8 も byte のまま返す", async () => {
    const r = await runBytes(sb, hookCommand(sb, "hook-run", "printf 'a\\0b\\377c'"), { stdin: IN });
    expect([...r.stdout]).toEqual([0x61, 0x00, 0x62, 0xff, 0x63]);
  });

  // bash -c にすると dash で通らない構文が通り、手元だけで動く hook が混ざる
  test("command は sh で走る", async () => {
    const r = await hr('echo "$0"');
    expect(r.stdout.trim()).toMatch(/(^|\/)sh$/);
  });

  test("stdin を byte のままコマンドに渡す", async () => {
    const stdin = '{\n  "a": "あ",\n  "b": [1,2]\n}';
    const r = await runBytes(sb, hookCommand(sb, "hook-run", "cat"), { stdin });
    expect(bytes(r.stdout).equals(Buffer.from(stdin))).toBe(true);
  });

  test("大きな出力も全文返す (record に入れるのは先頭だけ)", async () => {
    const r = await hr("head -c 5000 /dev/zero | tr '\\0' a; head -c 3000 /dev/zero | tr '\\0' b >&2");
    expect(r.stdout).toBe("a".repeat(5000));
    expect(r.stderr).toBe("b".repeat(3000));
  });
});

describe("引数の数が違う", () => {
  test.each([[[]], [["a", "b"]]])("引数 %p は走らせず、usage を出して exit 2", async (args) => {
    const r = await run(sb, hookCommand(sb, "hook-run", ...args), { stdin: IN });
    expect(r.exitCode).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("usage");
  });
});

describe("record", () => {
  test("結果と入力の識別子を載せる", async () => {
    const r = await hr("echo out; echo err >&2; exit 3");
    expect(r.exitCode).toBe(3);
    const rec = await nthRecord();
    expect(rec).toMatchObject({
      _kind: "hook_result",
      exit_code: 3,
      command: "echo out; echo err >&2; exit 3",
      signal: null,
      stdout: "out\n",
      stderr: "err\n",
      stdout_bytes: 4,
      stderr_bytes: 4,
      session_id: "s1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_use_id: "tu1",
    });
    expect(rec.started_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(records()).toHaveLength(1);
  });

  test("入力に 4300 桁を越える整数があっても識別子を載せる (jq の fromjson は読む)", async () => {
    await hr("true", { stdin: `{"session_id":"s1","tool_use_id":"tu1","n":${"1".repeat(20_000)}}` });
    expect(await nthRecord()).toMatchObject({ session_id: "s1", tool_use_id: "tu1" });
  });

  // 外側の object が 1 段なので、nested(n) は payload 全体で n + 1 段
  bunOnly("今は、入力が 2000 段なら識別子を載せ、2001 段だと識別子を null にして record は送る", async () => {
    await hr("true", { stdin: `{"session_id":"s1","x":${nested(1999)}}` });
    expect((await nthRecord(1)).session_id).toBe("s1");
    await hr("true", { stdin: `{"session_id":"s1","x":${nested(2000)}}` });
    const rec = await nthRecord(2);
    expect([rec.session_id, rec.exit_code]).toEqual([null, 0]);
  });

  test("duration_ms はコマンドの所要時間", async () => {
    await hr("sleep 0.3");
    const rec = await nthRecord();
    expect(rec.duration_ms).toBeGreaterThanOrEqual(300);
    expect(rec.duration_ms).toBeLessThan(3000);
  });

  test("record の出力は先頭 2048 byte まで、*_bytes は本当の長さ", async () => {
    await hr("head -c 5000 /dev/zero | tr '\\0' a; head -c 3000 /dev/zero | tr '\\0' b >&2");
    const rec = await nthRecord();
    expect(rec.stdout).toBe("a".repeat(2048));
    expect(rec.stderr).toBe("b".repeat(2048));
    expect(rec.stdout_bytes).toBe(5000);
    expect(rec.stderr_bytes).toBe(3000);
  });

  test("とても大きな出力でも record は届き、stdout_bytes は本当の長さ", async () => {
    await hr("head -c 300000 /dev/zero | tr '\\0' x");
    const rec = await nthRecord();
    expect(rec.stdout_bytes).toBe(300000);
    expect(Buffer.byteLength(rec.stdout)).toBeLessThanOrEqual(2048);
  });

  test.each([
    ["3000 byte", 3000],
    ["30 万 byte (途中の切れ目が文字をまたぐ)", 300000],
  ])("多 byte の出力 (%s) は文字の境目で 2048 byte 以下に切る", async (_label, n) => {
    await hr(`head -c ${n} /dev/zero | tr '\\0' x | sed 's/xxx/あ/g'`);
    const rec = await nthRecord();
    expect(rec.stdout_bytes).toBe(n);
    expect(rec.stdout).toBe("あ".repeat(682));
    expect(Buffer.byteLength(rec.stdout)).toBe(2046);
  });

  test("stdin が JSON でなくても record は届く (識別子は null)", async () => {
    await hr("cat", { stdin: "not json at all" });
    const rec = await nthRecord();
    expect(rec.session_id).toBeNull();
    expect(rec.tool_name).toBeNull();
    expect(rec.stdout).toBe("not json at all");
  });

  test("stdin が空でも record は届く", async () => {
    await hr("true", { stdin: "" });
    const rec = await nthRecord();
    expect(rec.exit_code).toBe(0);
  });

  test("他の event の入力からも識別子を写す", async () => {
    await hr("true", { stdin: payload("Stop", { session_id: "s2" }) });
    const rec = await nthRecord();
    expect(rec.session_id).toBe("s2");
    expect(rec.hook_event_name).toBe("Stop");
    expect(rec.tool_name).toBeNull();
  });

  // 秘密は実行時に組み立てる (repo の PreToolUse hook がテストの書き込みごと止めないように)
  test("2048 byte の切れ目をまたぐ秘密も、切る前にマスクする", async () => {
    const key = ["AKIA", "IOSFODNN7EXAMPL", "X"].join("");
    const pad = "a".repeat(2030);
    await hr(`printf '%s' '${pad} ${key} tail'`);
    const rec = await nthRecord();
    const raw = postedBodies().join("\n");
    expect(raw).not.toContain("AKIA");
    for (let i = 0; i + 12 <= key.length; i++) expect(raw).not.toContain(key.slice(i, i + 12));
    expect(Buffer.byteLength(rec.stdout)).toBeLessThanOrEqual(2048);
    expect(rec.stdout.slice(pad.length + 1)).toStartWith("<REDACTED");
    expect(rec.stdout_bytes).toBeGreaterThan(2048);
  });

  // セッションの map はモデルに見せる側の masker と取り合う。map はマスクが実際に起きたときだけ書かれるので、秘密を出して見る
  test("送るときのマスクはセッションの redact map を書かない", async () => {
    const key = ["AKIA", "IOSFODNN7EXAMPL", "X"].join("");
    await hr(`printf '%s' 'k=${key}'`);
    const rec = await nthRecord();
    // マスクが起きたこと (起きなければ map は書かれようがなく、このテストは何も見ていない)
    expect(rec.stdout).toStartWith("k=<REDACTED");
    expect(postedBodies().join("\n")).not.toContain(key);
    expect(await tmpEmpty()).toBe(true);
    const maps = join(sb.home, ".claude", "redact-maps");
    expect(existsSync(maps) ? readdirSync(maps) : []).toEqual([]);
  });

  test("送り終えたら TMPDIR に作業場所を残さない", async () => {
    await hr("echo hi");
    await nthRecord();
    expect(await tmpEmpty()).toBe(true);
  });
});

describe("子が自分で signal を受けて死んだ (wrapper は受けていない)", () => {
  // shortcut: wrapper は signal 死を再現せず exit 128+N で終わる
  test("KILL: exit 137、stderr は子の出力だけ (Killed の通知を混ぜない)", async () => {
    const r = await hr('echo childerr >&2; kill -9 $$');
    expect(r.exitCode).toBe(137);
    expect(r.signal).toBeNull();
    expect(r.stderr).toBe("childerr\n");
    const rec = await nthRecord();
    expect(rec.exit_code).toBe(137);
    expect(rec.signal).toBeNull();
  });

  test("TERM: exit 143、stderr は空、record の signal は null", async () => {
    const r = await hr("kill -TERM $$; sleep 5");
    expect(r.exitCode).toBe(143);
    expect(r.stderr).toBe("");
    const rec = await nthRecord();
    expect(rec.exit_code).toBe(143);
    expect(rec.signal).toBeNull();
  });
});

describe("送り手が壊れていても hook の結果は変わらない", () => {
  const CMD = "printf 'out'; printf 'err' >&2; exit 5";
  const same = async (opts: RunOptions = {}) => {
    const r = await hr(CMD, opts);
    expect(r.exitCode).toBe(5);
    expect(r.stdout).toBe("out");
    expect(r.stderr).toBe("err");
    return r;
  };

  test("curl が失敗する", async () => {
    sb.stub("curl", { exit: 1 });
    await same();
    expect(await tmpEmpty()).toBe(true);
  });

  test("curl が無い", async () => {
    const bare = new Sandbox({ env: { CLAUDE_HOOKS_VECTOR_URL: "http://127.0.0.1:9" } });
    try {
      const r = await run(bare, hookCommand(bare, "hook-run", CMD), { stdin: IN });
      expect([r.exitCode, r.stdout, r.stderr]).toEqual([5, "out", "err"]);
      expect(await waitFor(() => readdirSync(bare.tmp).length === 0, 3000)).toBe(true);
    } finally {
      bare.dispose();
    }
  });

  // jq に頼るのは shell 実装の作り
  shellOnly("jq が無い (record を作れない) なら送らない", async () => {
    await same({ env: { PATH: pathWithout(sb, ["jq"]) } });
    expect(await tmpEmpty()).toBe(true);
    expect(sb.calls("curl")).toEqual([]);
  });

  test("TMPDIR に作業場所を作れなくても、コマンドはそのまま走る", async () => {
    await same({ env: { TMPDIR: sb.path("no-such-dir") } });
    await Bun.sleep(300);
    expect(sb.calls("curl")).toEqual([]);
  });

  // Claude Code は stdout / stderr の pipe が閉じるまで待つ
  test("送り手が遅くても pipe を握らず、すぐ返る", async () => {
    sb.stub("curl", { body: "sleep 1.5" });
    const r = await hr("echo hi");
    expect(r.stdout).toBe("hi\n");
    expect(r.durationMs).toBeLessThan(1000);
    expect(await waitFor(() => sb.calls("curl").length === 1, 3000)).toBe(true);
    expect(await tmpEmpty()).toBe(true);
  });

  // Claude Code は終わった hook の group を後から kill しうる。送信が同じ group に居ると record ごと消える
  test("hook の process group が kill されても、送信は生き残って届く", async () => {
    // 送り手 (curl) を途中で止めておき、止まっている間に group を kill してから離す。
    // 記録 (calls) は stub の先頭で取られるので、届いたかは離した後に書く delivered で見る
    const readyFile = sb.path("curl-ready");
    const releaseFile = sb.path("curl-release");
    const deliveredFile = sb.path("curl-delivered");
    sb.stub("curl", {
      body: [
        `: > ${shq(readyFile)}`,
        // 離されなければ 10 秒で諦める (テストが落ちても残らない)
        `i=0; while [ ! -e ${shq(releaseFile)} ] && [ "$i" -lt 200 ]; do sleep 0.05; i=$((i + 1)); done`,
        `[ -e ${shq(releaseFile)} ] && : > ${shq(deliveredFile)}`,
        "exit 0",
      ].join("\n"),
    });
    const proc = Bun.spawn(hookCommand(sb, "hook-run", "true"), {
      cwd: sb.home,
      env: sb.env,
      stdin: new Blob([JSON.stringify(IN)]),
      stdout: "ignore",
      stderr: "ignore",
      detached: true,
    });
    try {
      await proc.exited;
      expect(proc.exitCode).toBe(0);
      expect(await waitFor(() => existsSync(readyFile), 5000)).toBe(true);
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        // group に誰も残っていない (送信が別の group に居る)
      }
    } finally {
      writeFileSync(releaseFile, "");
    }
    expect(await waitFor(() => existsSync(deliveredFile), 5000)).toBe(true);
    const rec = await nthRecord();
    expect(rec.exit_code).toBe(0);
  });
});

describe("group への signal (Claude Code が hook を止める形)", () => {
  // [label, signal, 期待する終わり方, stdout, record の exit_code, record の signal, コマンド (ready を作ったら待つ)]
  type Case = [string, NodeJS.Signals, { exitCode: number | null; signal: string | null }, string, number, string, (ready: string) => string];
  const ready = (p: string) => `: > ${shq(p)}`;
  const cases: Case[] = [
    ["既定の TERM で死ぬ", "SIGTERM", { exitCode: null, signal: "SIGTERM" }, "", 143, "TERM", (p) => `${ready(p)}; sleep 30`],
    ["TERM を trap して exit 5", "SIGTERM", { exitCode: 5, signal: null }, "", 5, "TERM", (p) => `trap 'exit 5' TERM; ${ready(p)}; sleep 30 & wait`],
    ["TERM を無視して最後まで走る", "SIGTERM", { exitCode: 0, signal: null }, "done\n", 0, "TERM", (p) => `trap '' TERM; ${ready(p)}; sleep 1; echo done`],
    ["既定の INT で死ぬ", "SIGINT", { exitCode: null, signal: "SIGINT" }, "hi\n", 130, "INT", (p) => `echo hi; ${ready(p)}; sleep 5; echo after`],
  ];

  test.each(cases)("%s: 包んでも包まなくても同じ終わり方と出力", async (_label, sig, end, stdout, recExit, recSig, mk) => {
    const p1 = sb.path("ready-plain");
    const plain = await runInOwnGroup(sb, mk(p1), sig, p1, { stdin: IN });
    const p2 = sb.path("ready-wrapped");
    const wrapped = await runInOwnGroup(sb, prod(mk(p2)), sig, p2, { stdin: IN });
    expect({ exitCode: plain.exitCode, signal: plain.signal, stdout: plain.stdout }).toEqual({ ...end, stdout });
    expect({ exitCode: wrapped.exitCode, signal: wrapped.signal, stdout: wrapped.stdout }).toEqual({ ...end, stdout });
    expect(wrapped.stderr).toBe("");
    expect(wrapped.afterSignalMs).toBeLessThan(5000);
    const rec = await nthRecord();
    expect(rec.exit_code).toBe(recExit);
    expect(rec.signal).toBe(recSig);
  });

  test("HUP でも wrapper は同じ signal で死に、record に HUP を残す", async () => {
    const p = sb.path("ready");
    const r = await runInOwnGroup(sb, prod(`${ready(p)}; sleep 30`), "SIGHUP", p, { stdin: IN });
    expect(r.signal).toBe("SIGHUP");
    const rec = await nthRecord();
    expect(rec.exit_code).toBe(129);
    expect(rec.signal).toBe("HUP");
  });
});
