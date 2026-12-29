// PreCompact: compact が要約に畳む直前の区間を複製し、それを resume した子 (claude -p) を detach して retro を全量やらせる。
// hook 自身は子を待たずに exit 0 で返る (非 0、とくに 2 は compact を止める)。
// 子の成否は ledger の節で決め、ccx の metadata (retro-fork / retro-fork-hist / retro-fork-end / retro-fork-tokens) に残す。
// claude と ccx は偽物。ccx の偽物は statusline と hook が読む実ファイル (~/.claude/sessions/<id>/meta/<key>) に書く
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { newSessionId } from "../../lib/payload.ts";
import {
  cmdline, meta, plantBins, put, read, reap, sandboxPids, sessionOf, sidOf, sleep, stubCcx, waitFor, writeSettings,
} from "../../lib/repo-helpers.ts";
import { type RunResult, run } from "../../lib/run.ts";
import { Sandbox } from "../../lib/sandbox.ts";
import { bunOnly, hookCommand, shellOnly } from "../../lib/targets.ts";

let sb: Sandbox;
beforeEach(() => {
  sb = new Sandbox();
  stubCcx(sb);
  stubClaude("claude");
  writeSettings(sb, SETTINGS);
});
afterEach(async () => {
  // detach された runner と子が消した箱に書き続けないよう、先に止める
  await reap(sb);
  sb.dispose();
});

// 子に渡す hooks の元。herdr-state は外れ、redaction は残るはず
const SETTINGS = {
  hooks: {
    PreToolUse: [{ matcher: "*", hooks: [
      { type: "command", command: "redact-pre.py" },
      { type: "command", command: "herdr-state working" },
      { type: "prompt", prompt: "no command field" },
    ] }],
    PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "redact-post.py" }] }],
    SessionEnd: [{ hooks: [{ type: "command", command: "akapen-gc" }] }],
  },
};

// 偽 claude: env を残し、FAKE_MODE で ledger の末尾 (= 今回の見出しの下) に書く量を変える。
//   full = 4 節 + 本文中の `## ` 引用 + retro: 行 / ledger = 4 節だけ / half = 判断だけ / last = 未完の作業だけ / none = 何も書かない
// ledger の場所はプロンプトから取る (子に ledger の場所を伝えるのはプロンプトだけ)
function stubClaude(name: string): void {
  sb.stub(name, {
    captureStdin: false,
    body: [
      `env > "$SPEC_CALLS/${name}.env"`,
      'for a; do last=$a; done',
      `ledger=$(printf '%s' "$last" | grep -o '/[^ ]*retro-ledger\\.md' | head -1)`,
      '[ "${FAKE_SLEEP:-0}" != 0 ] && sleep "$FAKE_SLEEP"',
      `four='### 判断\\n- なし\\n### 訂正\\n- なし\\n### 学び\\n- なし\\n### 未完の作業\\n- なし\\n'`,
      'case "${FAKE_MODE:-full}" in',
      `  full) printf "\${four}## 本文に引用された見出し\\nretro: https://example.invalid/pull/1\\n" >> "$ledger" ;;`,
      '  ledger) printf "$four" >> "$ledger" ;;',
      `  half) printf '### 判断\\n- なし\\n' >> "$ledger" ;;`,
      `  last) printf '### 未完の作業\\n- なし\\n' >> "$ledger" ;;`,
      "esac",
      `echo '{"num_turns":3,"is_error":false}'`,
    ].join("\n"),
  });
}

type Parent = {
  sid: string;
  proj: string;
  transcript: string;
  /** hook 入力の cwd (親が後で cd した先) */
  cwd: string;
  ledger: string;
  marker: string;
};

/** 親セッション 1 つ分。transcript は lines (@P@ を親 id に置き換える) */
function parent(lines: string[] = [], opts: { proj?: string; ctx?: string | null } = {}): Parent {
  const sid = newSessionId();
  const proj = opts.proj ?? sb.path("proj");
  mkdirSync(proj, { recursive: true });
  const transcript = join(proj, `${sid}.jsonl`);
  writeFileSync(transcript, lines.map((l) => `${l.replaceAll("@P@", sid)}\n`).join(""));
  const cwd = sb.path("work", "repo-01ABCDEFGHJKMNPQRSTVWXYZ01");
  mkdirSync(cwd, { recursive: true });
  // statusline が書く使用率 (hook 入力には無い)
  const ctx = `/tmp/claude-session-${sid}-ctx`;
  sb.cleanupLater(ctx);
  if (opts.ctx !== null) writeFileSync(ctx, opts.ctx ?? "74.8 1000000");
  const S = join(sb.home, ".claude", "sessions", sid);
  return { sid, proj, transcript, cwd, ledger: join(S, "retro-ledger.md"), marker: join(S, "meta", "retro-fork") };
}

const usage = (tokens: number) => `"usage":{"input_tokens":2,"cache_read_input_tokens":${tokens - 73002},"cache_creation_input_tokens":73000}`;
const asst = (uuid: string, tokens = 373002) => `{"type":"assistant","uuid":"${uuid}","sessionId":"@P@","message":{${usage(tokens)}}}`;
const addLines = (p: Parent, ...lines: string[]) => appendFileSync(p.transcript, lines.map((l) => `${l.replaceAll("@P@", p.sid)}\n`).join(""));
let bumps = 0;
/** 本物の compact と同じく、区間ごとに会話が進んでから hook が呼ばれる形にする (応答が増え、tokens も変わる) */
const bump = (p: Parent) => {
  bumps += 1;
  addLines(p, `{"type":"user","uuid":"bump-u${bumps}","sessionId":"@P@","message":{"content":"next"}}`, asst(`bump-a${bumps}`, 400000 + bumps));
};

function fire(p: Parent, opts: { trigger?: string; env?: Record<string, string | undefined>; extra?: object; transcript?: string } = {}): Promise<RunResult> {
  return run(sb, hookCommand(sb, "precompact-retro-fork"), {
    stdin: {
      session_id: p.sid,
      cwd: p.cwd,
      transcript_path: opts.transcript ?? p.transcript,
      hook_event_name: "PreCompact",
      trigger: opts.trigger ?? "auto",
      custom_instructions: null,
      ...opts.extra,
    },
    env: opts.env ?? {},
  });
}

const LOG = () => join(sb.home, ".claude", "retro-fork.log");
const log = () => read(LOG());
const childOf = (r: RunResult): string => /子セッション (\S+) が回している/.exec(r.stdout)?.[1] ?? "";
const claudeCalls = (name = "claude") => sb.calls(name);
const argvOf = (child: string) => claudeCalls().find((c) => c.argv[2] === child);
const promptOf = (child: string) => argvOf(child)?.argv.at(-1) ?? "";
/** runner が compact#n を閉じた (最後の log 行を書いた) まで待つ */
const waitClosed = (n: number, ms = 5000) => waitFor(() => new RegExp(`\\t(done|partial|failed) compact#${n}( |$)`, "m").test(log()), ms);
const TS = "\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z";
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const startedLine = (p: Parent, n: number, child: string) => new RegExp(`^started ${TS} compact#${n} ${child} ${esc(p.ledger)}\\n?$`);
/**
 * marker が started のうちに読むための env。fire() は detach した runner を待たずに返るので、子がすぐ終わると
 * 読む前に runner が done / failed で marker を上書きしうる。子を寝かせておき、afterEach の reap で止める
 */
const HOLD = { FAKE_SLEEP: "30" };
/** 立てば marker を started のまま読めるよう、子を寝かせて立てる */
const fireHeld = (p: Parent, opts: Parameters<typeof fire>[1] = {}) => fire(p, { ...opts, env: { ...HOLD, ...opts.env } });

describe("precompact-retro-fork: 子を立てる", () => {
  test("子を待たずに exit 0 で返り、残って走る側 (runner と子) は呼び手と別の session にいる", async () => {
    const p = parent([asst("a0")]);
    const r = await fire(p, { env: HOLD });
    expect(r.exitCode).toBe(0);
    expect(r.durationMs).toBeLessThan(3000);
    expect(read(p.marker)).toMatch(startedLine(p, 1, childOf(r)));
    // 子 (偽 claude) が起動するまで待つ。起動していれば runner もまだいる
    expect(await waitFor(() => claudeCalls().length === 1)).toBe(true);
    const left = sandboxPids(sb);
    expect(left.length).toBeGreaterThan(0);
    // 親 claude の終了 (session の後始末) に巻き込まれないよう、呼び手の session から抜けている
    const own = sessionOf(process.pid);
    expect(own).toBeDefined();
    expect(left.map(sessionOf).filter((s) => s === own)).toEqual([]);
  });

  // runner を「自分を --run で呼び直した shell」として cmdline で見つけるのは今の shell の作り
  shellOnly("runner (precompact-retro-fork.sh --run) は別の session (setsid) で走る", async () => {
    const p = parent([asst("a0")]);
    await fire(p, { env: HOLD });
    let runner: number | undefined;
    await waitFor(() => {
      runner = sandboxPids(sb).find((pid) => cmdline(pid).includes("precompact-retro-fork.sh --run"));
      return runner !== undefined;
    });
    expect(runner).toBeDefined();
    expect(sessionOf(runner!)).not.toBe(sessionOf(process.pid));
  });

  test("成功経路: 区間の複製を resume した子に retro を渡し、ledger の retro: 行で done に閉じる", async () => {
    const scwd = sb.path("work", "start dir");
    mkdirSync(scwd, { recursive: true });
    const p = parent([
      `{"type":"user","sessionId":"@P@","cwd":"${scwd}","message":{"content":"OLD-SECTION"}}`,
      `{"type":"system","subtype":"compact_boundary","sessionId":"@P@","parentUuid":null}`,
      `{"type":"user","sessionId":"@P@","message":{"content":"see /tmp/x/@P@/out"}}`,
      asst("a0"),
      // API エラーの合成応答は usage が 0。これが最後でも区間は空ではない
      `{"type":"assistant","uuid":"a1","sessionId":"@P@","message":{"model":"<synthetic>","usage":{"input_tokens":0}}}`,
    ]);
    const before = readFileSync(p.transcript, "utf8");
    const r = await fire(p, { env: { CLAUDE_CODE_CHILD_SESSION: "1", CLAUDE_CODE_SESSION_ID: p.sid } });
    expect(r.exitCode).toBe(0);
    const child = childOf(r);
    expect(child).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(r.stdout).toBe(`compact 前の区間の retro を子セッション ${child} が回している (記録は ${p.ledger})。要約にこのパスを残すこと。\n`);
    expect(await waitClosed(1)).toBe(true);

    // marker / ledger / 履歴 / 終端
    expect(read(p.marker)).toMatch(new RegExp(`^done ${TS} compact#1 ${child} ${esc(p.ledger)}\\n?$`));
    const ledger = read(p.ledger);
    expect(ledger).toStartWith(`---\ntitle: "retro ledger: compact 前の記録"\nsession: ${p.sid}\n---\n\n# retro ledger\n\n`);
    expect(ledger).toMatch(new RegExp(`^## \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} JST compact#1 auto parent ${p.sid} 74\\.8% \\(373002 tokens / 1000000\\)$`, "m"));
    expect(ledger).toMatch(new RegExp(`^child: compact#1 ${child} \\(done, rc=0, \\d+s\\)$`, "m"));
    expect(meta(sb, p.sid, "retro-fork-hist")).toBe("1:done");
    expect(meta(sb, p.sid, "retro-fork-end")).toBe("a1");
    expect(meta(sb, p.sid, "retro-fork-tokens")).toBe("373002");
    // ledger は session の dir に置く (notes dir も meta/ も使わない)
    expect(existsSync(join(sb.home, "notes"))).toBe(false);
    expect(existsSync(join(dirname(p.marker), "retro-ledger.md"))).toBe(false);
    // 区間を閉じたら子に archived を立て、親には立てない
    expect(await waitFor(() => existsSync(join(sb.home, ".claude", "sessions", child, "archived")))).toBe(true);
    expect(existsSync(join(sb.home, ".claude", "sessions", p.sid, "archived"))).toBe(false);
    expect(log()).toMatch(new RegExp(`\\tdone compact#1 child=${child} rc=0 dur=\\d+s .*"num_turns":3`));

    // 複製: 直近の compact 境界以降だけ。置き換えるのは sessionId のキーだけ。親の JSONL は書き換えない
    const copy = readFileSync(join(p.proj, `${child}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(copy.map((d) => d.uuid ?? d.subtype ?? d.type)).toEqual(["compact_boundary", "user", "a0", "a1"]);
    expect(copy.every((d) => d.sessionId === child)).toBe(true);
    expect(copy[1].message.content).toBe(`see /tmp/x/${p.sid}/out`);
    expect(readFileSync(p.transcript, "utf8")).toBe(before);

    // 子の起動: --resume <複製> (--fork-session 無し)、全ツール、user settings と MCP を外す
    const call = argvOf(child)!;
    expect(call.argv.slice(0, 5)).toEqual(["-p", "--resume", child, "--setting-sources", "local"]);
    expect(call.argv[5]).toBe("--settings");
    expect(call.argv.slice(7, 11)).toEqual(["--strict-mcp-config", "--dangerously-skip-permissions", "--output-format", "json"]);
    expect(call.argv).toHaveLength(12);
    // --settings は user settings の PreToolUse / PostToolUse だけで、herdr-state を外す
    expect(JSON.parse(call.argv[6]!)).toEqual({
      hooks: {
        PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "redact-pre.py" }, { type: "prompt", prompt: "no command field" }] }],
        PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "redact-post.py" }] }],
      },
    });
    // 子はセッション開始時の cwd (transcript の最初の cwd) で resume する
    expect(call.cwd).toBe(scwd);
    // 子の env: 再帰止めと compact 止めを足し、子セッションの印と親の id は外す。hook と runner の受け渡しは漏らさない
    const env = read(join(sb.callsDir, "claude.env")).split("\n");
    expect(env).toContain("RETRO_FORK=1");
    expect(env).toContain("DISABLE_COMPACT=1");
    expect(env.filter((l) => /^(CLAUDE_CODE_CHILD_SESSION|CLAUDE_CODE_SESSION_ID)=/.test(l))).toEqual([]);
    expect(env.filter((l) => /^(RF_[A-Z_]+|N|CWD|LEDGER|PROMPT|CHILD)=/.test(l))).toEqual([]);
  });

  test("プロンプトは親 id・区間・ledger の見出し・fork-retro の手順と gate の literal を渡す", async () => {
    const p = parent([asst("a0")]);
    const r = await fire(p);
    const child = childOf(r);
    expect(await waitFor(() => argvOf(child) !== undefined)).toBe(true);
    const prompt = promptOf(child);
    expect(prompt).toStartWith(
      `あなたは PreCompact hook が作った子セッションです (RETRO_FORK)。親は ${p.sid} (sid ${sidOf(p.sid)}) で、あなたの transcript は親の compact#1 直前の区間の複製です。この区間の retro を全量やってください。`,
    );
    const heading = read(p.ledger).split("\n").find((l) => l.startsWith("## "))!;
    expect(prompt).toContain(`最初に retro ledger ${p.ledger} の見出し「${heading}」の直後へ`);
    expect(prompt).toContain("持ち時間は起動から 3600 秒");
    for (const lit of [
      "fork-retro", "親の JSONL や前区間の記録を読みに行かない", "--no-merge", "親の sid ", "### 判断待ち", "review gate",
      "gh-pr-wait-check", "--until", "--match-head-commit", "gh pr ready", "cc-pull", "repodir", "--name CodeRabbit",
      "^Review completed$|^No files to review$", "PR #N: review gate 中", "documents/", "documents/templates/", "origin/main",
      "@coderabbitai review", "@coderabbitai full review", "commits/<head SHA>/status", "check-runs", "--force-with-lease",
      "merge-base --is-ancestor", "gh-pr-threads", "技術ブロッカー", `compact#1`,
    ]) expect(prompt).toContain(lit);
    expect(prompt).not.toContain("user merge 待ち");
  });

  test.each([
    ["4 節まで (retro は途中) なら partial", "ledger", "partial"],
    ["判断だけ (4 節が揃っていない) なら failed", "half", "failed"],
    ["最後の見出しだけでも failed", "last", "failed"],
    ["何も書けなければ failed (exit 0 のまま)", "none", "failed"],
  ])("%s", async (_l, mode, st) => {
    const p = parent([asst("a0")]);
    const r = await fire(p, { env: { FAKE_MODE: mode } });
    expect(r.exitCode).toBe(0);
    const child = childOf(r);
    expect(await waitClosed(1)).toBe(true);
    expect(read(p.marker)).toMatch(new RegExp(`^${st} ${TS} compact#1 ${child} ${esc(p.ledger)}\\n?$`));
    expect(read(p.ledger)).toMatch(new RegExp(`^child: compact#1 ${child} \\(${st}, rc=0, \\d+s\\)$`, "m"));
    expect(meta(sb, p.sid, "retro-fork-hist")).toBe(`1:${st}`);
    // 成否に関わらず子は archived (区間は親の retro が拾う)
    expect(await waitFor(() => existsSync(join(sb.home, ".claude", "sessions", child, "archived")))).toBe(true);
    expect(existsSync(join(sb.home, ".claude", "sessions", p.sid, "archived"))).toBe(false);
  });

  test("compact ごとに見出しが増え N が進む (子の本文中の ## は区間に数えない)", async () => {
    const p = parent([asst("a0")]);
    await fire(p);
    expect(await waitClosed(1)).toBe(true);
    bump(p);
    const r = await fire(p);
    expect(await waitClosed(2)).toBe(true);
    expect(read(p.ledger).match(/^## .* compact#\d+ /gm)).toHaveLength(2);
    expect(read(p.marker)).toMatch(new RegExp(`^done ${TS} compact#2 ${childOf(r)} `));
    expect(meta(sb, p.sid, "retro-fork-hist")).toBe("1:done 2:done");
  });

  test("statusline の使用率が無ければ (-p のセッション) 見出しの % と窓は ?", async () => {
    const p = parent([asst("a0")], { ctx: null });
    await fire(p);
    expect(read(p.ledger)).toMatch(new RegExp(`^## .* compact#1 auto parent ${p.sid} \\?% \\(373002 tokens / \\?\\)$`, "m"));
  });

  test("RETRO_FORK_CLAUDE があれば claude の代わりにそれを子として起動する", async () => {
    stubClaude("other-claude");
    const p = parent([asst("a0")]);
    await fire(p, { env: { RETRO_FORK_CLAUDE: "other-claude", RETRO_FORK_LOG: sb.path("rf.log") } });
    expect(await waitFor(() => /\tdone compact#1 /.test(read(sb.path("rf.log"))))).toBe(true);
    expect(claudeCalls("other-claude")).toHaveLength(1);
    expect(claudeCalls()).toEqual([]);
    // log は RETRO_FORK_LOG に書き、既定の場所には書かない
    expect(existsSync(LOG())).toBe(false);
  });

  test("CLAUDE_CONFIG_DIR があればその settings.json から子の hooks を取る", async () => {
    writeSettings(sb, "{broken");
    put(sb.path("cfg", "settings.json"), JSON.stringify(SETTINGS));
    const p = parent([asst("a0")]);
    const r = await fire(p, { env: { CLAUDE_CONFIG_DIR: sb.path("cfg") } });
    expect(await waitClosed(1)).toBe(true);
    expect(read(p.marker)).toMatch(/^done /);
    expect(argvOf(childOf(r))).toBeDefined();
  });
});

describe("precompact-retro-fork: 子を止める / 閉じる", () => {
  test("上限 (RETRO_FORK_TIMEOUT) を過ぎた子は timeout で止めて failed (rc=124) に閉じる", async () => {
    const p = parent([asst("a0")]);
    const r = await fire(p, { env: { FAKE_SLEEP: "30", RETRO_FORK_TIMEOUT: "1", FAKE_MODE: "full" } });
    expect(await waitClosed(1)).toBe(true);
    expect(read(p.marker)).toMatch(/^failed .* compact#1 /);
    expect(read(p.ledger)).toMatch(new RegExp(`^child: compact#1 ${childOf(r)} \\(failed, rc=124, \\d+s\\)$`, "m"));
  });

  // runner を cmdline (precompact-retro-fork.sh --run) で見つけて撃つので、今の shell の作りに pin する
  shellOnly("runner が TERM で殺されても marker を failed (killed) で閉じ、子も止める", async () => {
    const p = parent([asst("a0")]);
    const r = await fire(p, { env: { FAKE_SLEEP: "30" } });
    const child = childOf(r);
    // 撃つのは子が起動した後 (runner が trap を張る前に撃つと既定動作で死ぬだけ)
    expect(await waitFor(() => claudeCalls().length === 1)).toBe(true);
    const runner = sandboxPids(sb).find((pid) => cmdline(pid).includes("precompact-retro-fork.sh --run"));
    expect(runner).toBeDefined();
    process.kill(runner!, "SIGTERM");
    expect(await waitClosed(1)).toBe(true);
    expect(read(p.marker)).toMatch(new RegExp(`^failed ${TS} compact#1 ${child} ${esc(p.ledger)}\\n?$`));
    expect(read(p.ledger)).toMatch(new RegExp(`^child: compact#1 ${child} \\(failed: killed\\)$`, "m"));
    const stubPath = join(sb.bin, "claude");
    expect(await waitFor(() => !sandboxPids(sb).some((pid) => cmdline(pid).includes(stubPath)))).toBe(true);
  });

  test("区間が重なっても判定は自分の節に閉じ、古い区間の子は新しい区間の marker を上書きしない", async () => {
    const p = parent([asst("a0")]);
    await fire(p, { env: { FAKE_MODE: "none", FAKE_SLEEP: "2" } });
    await sleep(300);
    bump(p);
    const r2 = await fire(p, { env: { FAKE_MODE: "full" } });
    expect(await waitClosed(2)).toBe(true);
    expect(await waitClosed(1)).toBe(true);
    const ledger = read(p.ledger);
    expect(ledger).toMatch(/^child: compact#1 .* \(failed, /m);
    expect(ledger).toMatch(/^child: compact#2 .* \(done, /m);
    expect(read(p.marker)).toMatch(new RegExp(`^done ${TS} compact#2 ${childOf(r2)} `));
    expect(meta(sb, p.sid, "retro-fork-hist")).toBe("1:failed 2:done");
  });

  test.each([
    ["settings.json が壊れている", "{broken"],
    ["PreToolUse が 1 本も無い", JSON.stringify({ hooks: { PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "x" }] }] } })],
    ["PreToolUse が herdr-state だけ", JSON.stringify({ hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "herdr-state working" }] }] } })],
    ["settings.json が無い", null],
  ])("%s なら子を立てず failed (ゲート無しの全ツールで走らせない)", async (_l, settings) => {
    if (settings === null) Bun.spawnSync(["rm", join(sb.home, ".claude", "settings.json")]);
    else writeSettings(sb, settings);
    const p = parent([asst("a0")]);
    const r = await fire(p);
    expect(r.exitCode).toBe(0);
    expect(await waitClosed(1)).toBe(true);
    expect(read(p.marker)).toMatch(/^failed .* compact#1 /);
    expect(read(p.ledger)).toMatch(new RegExp(`^child: compact#1 ${childOf(r)} \\(failed: hooks unreadable\\)$`, "m"));
    expect(claudeCalls()).toEqual([]);
  });

  test.each([
    ["30m", "3600"], ["0", "3600"], ["86401", "3600"], ["99999999999999999999", "3600"], ["08", "8"], ["86400", "86400"],
  ])("RETRO_FORK_TIMEOUT=%s は %s 秒の上限で走らせる (1〜86400 の 10 進の秒数以外は 3600 に倒して log に残す)", async (v, want) => {
    const p = parent([asst("a0")]);
    const r = await fire(p, { env: { RETRO_FORK_TIMEOUT: v, FAKE_MODE: "none" } });
    expect(await waitClosed(1)).toBe(true);
    expect(log()).toContain(`\tchild compact#1 limit=${want}s\n`);
    expect(promptOf(childOf(r))).toContain(`持ち時間は起動から ${want} 秒`);
    const note = `RETRO_FORK_TIMEOUT=${v} is not 1-86400 seconds; using 3600`;
    if (want === "3600") expect(log()).toContain(note);
    else expect(log()).not.toContain("is not 1-86400 seconds");
  });
});

describe("precompact-retro-fork: 記録", () => {
  test("履歴 (retro-fork-hist) は区間ごとに 1 項目で、started@<UTC> を閉じた状態で置き換える", async () => {
    const p = parent([asst("a0")]);
    await fire(p, { env: { FAKE_MODE: "full" } });
    expect(await waitClosed(1)).toBe(true);
    expect(meta(sb, p.sid, "retro-fork-hist")).toBe("1:done");
    bump(p);
    await fire(p, { env: { FAKE_MODE: "half", FAKE_SLEEP: "3" } });
    expect(meta(sb, p.sid, "retro-fork-hist")).toMatch(new RegExp(`^1:done 2:started@${TS}$`));
    expect(await waitClosed(2)).toBe(true);
    expect(meta(sb, p.sid, "retro-fork-hist")).toBe("1:done 2:failed");
    bump(p);
    await fire(p, { env: { FAKE_MODE: "ledger" } });
    expect(await waitClosed(3)).toBe(true);
    expect(meta(sb, p.sid, "retro-fork-hist")).toBe("1:done 2:failed 3:partial");
  });

  test("複製は非 ASCII の文字を escape せずに書く (json.dumps の ensure_ascii=False の形)", async () => {
    const p = parent([`{"type":"user","sessionId":"@P@","message":{"content":"日本語 é 🙂"}}`, asst("a0")]);
    const r = await fire(p, { env: HOLD });
    expect(readFileSync(join(p.proj, `${childOf(r)}.jsonl`), "utf8")).toContain('"message": {"content": "日本語 é 🙂"}');
  });

  test("片割れの surrogate を持つ行があれば複製は失敗にする (UTF-8 に書けない)", async () => {
    const p = parent([`{"type":"user","sessionId":"@P@","message":{"content":"a\\ud800b"}}`, asst("a0")]);
    const r = await fire(p, { env: HOLD });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe(`retro の複製を作れなかった (${p.ledger})。compact 前の全文は親の transcript に残る。\n`);
    expect(read(p.ledger)).toContain("\nchild: compact#1 - (failed: copy)\n");
  });

  test("複製を書けなければ子を立てず failed (子 id は -) にし、終端を残さないので次の PreCompact で打ち直す", async () => {
    const p = parent([asst("a0")]);
    // 読めるが隣に書けない場所 (/proc/<pid>/fd/<n>) を transcript として渡す
    const fd = openSync(p.transcript, "r");
    try {
      const r = await fire(p, { transcript: `/proc/${process.pid}/fd/${fd}` });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toBe(`retro の複製を作れなかった (${p.ledger})。compact 前の全文は親の transcript に残る。\n`);
      expect(read(p.marker)).toMatch(new RegExp(`^failed ${TS} compact#1 - ${esc(p.ledger)}\\n?$`));
      expect(meta(sb, p.sid, "retro-fork-hist")).toBe("1:failed");
      expect(read(p.ledger)).toContain("\nchild: compact#1 - (failed: copy)\n");
      expect(meta(sb, p.sid, "retro-fork-end")).toBeUndefined();
      expect(sandboxPids(sb)).toEqual([]);
    } finally {
      closeSync(fd);
    }
    const r2 = await fire(p, { env: HOLD });
    expect(read(p.marker)).toMatch(startedLine(p, 2, childOf(r2)));
  });

  test("旧方式の notes dir の ledger が同じ sid で既にあれば、そちらを使い続けて N を続きから数える", async () => {
    const p = parent([asst("a0")]);
    const legacy = join(sb.home, "notes", `repo-${sidOf(p.sid)}-retro-ledger`, "30-retro-ledger.md");
    put(legacy, `# retro ledger\n\n## 2026-11-01 00:00 JST compact#1 auto parent ${p.sid} 70% (1 tokens / 1000000)\n`);
    const r = await fire(p);
    expect(await waitClosed(2)).toBe(true);
    expect(read(p.marker)).toMatch(new RegExp(`^done ${TS} compact#2 ${childOf(r)} ${esc(legacy)}\\n?$`));
    expect(existsSync(p.ledger)).toBe(false);
  });

  test("session dir を作れなければ子を立てず、marker を failed (ledger の欄も -) にして exit 0", async () => {
    const p = parent([asst("a0")]);
    put(join(sb.home, ".claude", "sessions", p.sid), "");
    const r = await fire(p);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(log()).toContain(`\tfailed: session dir unwritable (${join(sb.home, ".claude", "sessions", p.sid)})\n`);
    const marks = sb.calls("ccx").map((c) => c.argv).filter((a) => a[3]?.startsWith("retro-fork="));
    expect(marks).toHaveLength(1);
    expect(marks[0]![3]).toMatch(new RegExp(`^retro-fork=failed ${TS} compact#\\? - -$`));
    expect(marks[0]![4]).toBe(p.sid);
    expect(sandboxPids(sb)).toEqual([]);
  });
});

describe("precompact-retro-fork: 子を立てない", () => {
  test("子 (RETRO_FORK=1) の PreCompact では何もしない", async () => {
    const p = parent([asst("a0")]);
    const r = await fire(p, { env: { RETRO_FORK: "1" } });
    expect(r.exitCode).toBe(0);
    expect(r.stdout + r.stderr).toBe("");
    expect(sb.calls("ccx")).toEqual([]);
    expect(existsSync(join(sb.home, ".claude", "sessions"))).toBe(false);
    expect(sandboxPids(sb)).toEqual([]);
  });

  test.each([
    ["空の stdin", ""],
    ["JSON でない", "not json"],
    ["session_id が無い", "{}"],
  ])("%s なら何もせず exit 0", async (_l, stdin) => {
    const r = await run(sb, hookCommand(sb, "precompact-retro-fork"), { stdin });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(sb.calls("ccx")).toEqual([]);
    expect(sandboxPids(sb)).toEqual([]);
  });

  test.each([
    ["transcript が無い", null],
    ["応答が 1 つも無い", ['{"type":"user"}']],
  ])("%s なら子を立てず marker は skipped (ledger の欄は -)", async (_l, lines) => {
    const p = parent(lines ?? []);
    const r = await fire(p, { trigger: "manual", ...(lines === null ? { transcript: sb.path("missing.jsonl") } : {}) });
    expect(r.exitCode).toBe(0);
    expect(read(p.marker)).toMatch(new RegExp(`^skipped ${TS} compact#\\? - -\\n?$`));
    expect(sandboxPids(sb)).toEqual([]);
    expect(claudeCalls()).toEqual([]);
  });

  test("応答の無い transcript でも、前の区間の ledger があれば marker の ledger の欄に残す", async () => {
    const p = parent([asst("a0")]);
    await fire(p);
    expect(await waitClosed(1)).toBe(true);
    const r = await fire(p, { trigger: "manual", transcript: sb.path("missing.jsonl") });
    expect(r.exitCode).toBe(0);
    expect(read(p.marker)).toMatch(new RegExp(`^skipped ${TS} compact#\\? - ${esc(p.ledger)}\\n?$`));
  });

  test("区間の終端が前回の子と同じなら子を立てず、marker / 履歴 / ledger は前回のまま。進めばまた立てる", async () => {
    const p = parent([asst("a0")]);
    await fire(p);
    expect(await waitClosed(1)).toBe(true);
    const snap = () => [read(p.marker), meta(sb, p.sid, "retro-fork-hist"), read(p.ledger)];
    const before = snap();
    for (const trigger of ["auto", "manual"]) {
      const r = await fire(p, { trigger });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toBe(`compact 前の区間の retro は前回の子に渡し済み (記録は ${p.ledger})。要約にこのパスを残すこと。\n`);
      expect(snap()).toEqual(before);
      expect(log()).toContain(`\tskipped: same end a0 as the previous child (trigger=${trigger} `);
    }
    expect(claudeCalls()).toHaveLength(1);
    // 追記中で壊れた最後の行は終端を進めない
    appendFileSync(p.transcript, '{"type":"user","uuid":"half');
    await fire(p, { trigger: "manual" });
    expect(snap()).toEqual(before);
    appendFileSync(p.transcript, "\n");
    bump(p);
    await fire(p);
    expect(await waitClosed(2)).toBe(true);
    expect(meta(sb, p.sid, "retro-fork-hist")).toBe("1:done 2:done");
  });

  test("uuid の無い transcript では終端を比べない (初回から止めない)", async () => {
    const p = parent([`{"type":"assistant","sessionId":"@P@","message":{${usage(373002)}}}`]);
    const r = await fire(p, { env: HOLD });
    expect(read(p.marker)).toMatch(startedLine(p, 1, childOf(r)));
  });

  test("応答が進まず tokens が前回の子と同じ auto (subagent の完了通知だけが届いた形) では立てず、manual は立てる", async () => {
    const p = parent([asst("a0")]);
    await fire(p);
    expect(await waitClosed(1)).toBe(true);
    const before = [read(p.marker), meta(sb, p.sid, "retro-fork-hist"), read(p.ledger)];
    addLines(p, '{"type":"user","uuid":"n1","sessionId":"@P@","message":{"content":"task-notification"}}');
    const r = await fire(p);
    expect(r.stdout).toBe(`compact 前の区間の retro は前回の子に渡し済み (記録は ${p.ledger})。要約にこのパスを残すこと。\n`);
    expect([read(p.marker), meta(sb, p.sid, "retro-fork-hist"), read(p.ledger)]).toEqual(before);
    expect(log()).toContain("\tskipped: same tokens 373002 as the previous child (trigger=auto ");
    addLines(p, '{"type":"user","uuid":"n2","sessionId":"@P@","message":{"content":"task-notification"}}');
    const r2 = await fire(p, { trigger: "manual", env: HOLD });
    expect(read(p.marker)).toMatch(startedLine(p, 2, childOf(r2)));
    expect(log()).toMatch(/\tstarted compact#2 trigger=manual /);
  });
});

describe("precompact-retro-fork: subagent の compact", () => {
  // subagent の auto compact でも親の session_id / transcript_path で呼ばれる。親の tokens が
  // (autoCompactWindow − 33000) × 83% より下で、subagent の transcript が 90 秒以内に書かれていれば subagent とみなす
  function subCase(tokens: number, opts: { window?: number | string | null; stale?: boolean; proj?: string } = {}): Parent {
    const s = structuredClone(SETTINGS) as Record<string, unknown>;
    if (opts.window !== null) s.autoCompactWindow = opts.window ?? 783000;
    writeSettings(sb, s);
    const p = parent([`{"type":"assistant","uuid":"a0","sessionId":"@P@","message":{"usage":{"input_tokens":0,"cache_read_input_tokens":${tokens},"cache_creation_input_tokens":0}}}`],
      opts.proj ? { proj: opts.proj } : {});
    const sub = put(join(p.transcript.replace(/\.jsonl$/, ""), "subagents", "agent-x.jsonl"), "");
    if (opts.stale) {
      const t = new Date(Date.now() - 120_000);
      utimesSync(sub, t, t);
    }
    return p;
  }
  const started = (p: Parent, r: RunResult) => {
    expect(r.exitCode).toBe(0);
    expect(read(p.marker)).toMatch(startedLine(p, 1, childOf(r)));
  };
  const skipped = (p: Parent, r: RunResult) => {
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(existsSync(p.marker)).toBe(false);
    expect(log()).toContain("\tskipped: not the parent's compact (tokens=");
    expect(sandboxPids(sb)).toEqual([]);
  };

  test.each([
    ["境目 (783000 なら 622500) より下の auto は subagent", 622499, false],
    ["境目に届いた auto は親", 622500, true],
    ["subagent の稼働中でも親の要約の先行計算 (644547) は親", 644547, true],
    ["先行計算の手前まで育った親 (607167) でも subagent の compact では立てない", 607167, false],
  ])("%s", async (_l, tokens, parentCompact) => {
    const p = subCase(tokens);
    const r = await fireHeld(p);
    if (parentCompact) started(p, r);
    else skipped(p, r);
  });

  test("手動の compact は tokens に関係なく立てる", async () => {
    const p = subCase(300000);
    started(p, await fireHeld(p, { trigger: "manual" }));
  });

  test("subagent が 90 秒以上書いていなければ、境目より下でも親として立てる", async () => {
    const p = subCase(300000, { stale: true });
    started(p, await fireHeld(p));
  });

  test("autoCompactWindow が無ければ判定せず親として立てる", async () => {
    const p = subCase(300000, { window: null });
    started(p, await fireHeld(p));
  });

  test("数でない窓はコマンドとして評価せず、エラーも出さずに判定を外して立てる", async () => {
    const pwned = sb.path("pwned");
    const p = subCase(300000, { window: `a[$(touch ${pwned})]` });
    const r = await fireHeld(p);
    started(p, r);
    expect(r.stderr).toBe("");
    expect(existsSync(pwned)).toBe(false);
  });

  test("10 桁以上の窓は判定を外して親として立てる", async () => {
    const p = subCase(300000);
    started(p, await fireHeld(p, { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "9999999999" } }));
  });

  test("env CLAUDE_CODE_AUTO_COMPACT_WINDOW を settings より優先する (先頭の 0 は 10 進)", async () => {
    const p = subCase(300000, { window: 200000 });
    skipped(p, await fireHeld(p, { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "0783000" } }));
  });

  test.each([
    ["304609 は subagent", 304609, false],
    ["304610 は親", 304610, true],
  ])("窓は settings から読む: 400001 (境目 304610) なら %s", async (_l, tokens, parentCompact) => {
    const p = subCase(tokens, { window: 400001 });
    const r = await fireHeld(p);
    if (parentCompact) started(p, r);
    else skipped(p, r);
  });

  test("transcript のパスに glob の文字 ([) があっても subagent の transcript を見つける", async () => {
    const p = subCase(300000, { proj: sb.path("pr[o]j") });
    skipped(p, await fireHeld(p));
  });

  test("入力に agent_id があれば tokens に関係なく subagent の compact として立てない", async () => {
    const p = subCase(900000);
    const r = await fireHeld(p, { extra: { agent_id: "a1" } });
    expect(r.exitCode).toBe(0);
    expect(existsSync(p.marker)).toBe(false);
    expect(log()).toContain("\tskipped: subagent compact (agent_id a1)\n");
  });

  test("message が null の応答行があっても tokens を読む (0 と読んで subagent とみなさない)", async () => {
    const p = subCase(700000);
    addLines(p, '{"type":"assistant","uuid":"n1","sessionId":"@P@","message":null}');
    started(p, await fireHeld(p));
  });
});

describe("precompact-retro-fork: 親が ta.session.retro を回している", () => {
  // 親が retro を呼んでから新しい入力が無ければ、その区間は親自身の retro が持つ
  const RETRO_CALL = '{"type":"assistant","uuid":"r1","message":{"content":[{"type":"text","text":"x"},{"type":"tool_use","name":"Skill","input":{"skill":"ta.session.retro","args":"full"}}]}}';
  const HUMAN = '{"type":"user","origin":{"kind":"human"},"message":{"content":"次はこれを直して"}}';
  const TOP = '{"type":"assistant","uuid":"a0","message":{"usage":{"input_tokens":647013}}}';
  const torn = (s: string) => Buffer.concat([Buffer.from(s), Buffer.from([0xe3, 0x81])]).toString("latin1");

  // 文字の途中で切れた行は bytes で書く
  function retroParent(lines: string[]): Parent {
    const p = parent([]);
    const buf = Buffer.concat([TOP, ...lines].map((l) => Buffer.from(`${l}\n`, l.includes("\u00e3") ? "latin1" : "utf8")));
    writeFileSync(p.transcript, buf);
    return p;
  }

  test.each([
    ["呼んだ直後", [HUMAN, RETRO_CALL]],
    ["引数なしの呼び出し", [RETRO_CALL.replace(',"args":"full"', "")]],
    ["引数が null の呼び出し", [RETRO_CALL.replace('"full"', "null")]],
    ["skill の本文 (origin の無い isMeta)", [RETRO_CALL, '{"type":"user","isMeta":true,"message":{"content":[{"type":"text","text":"Base directory for this skill: /x"}]}}']],
    ["ツールの結果", [RETRO_CALL, '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t","content":"ok"}]}}']],
    ["task-notification", [RETRO_CALL, '{"type":"user","origin":{"kind":"task-notification"},"message":{"content":"<task-notification>"}}']],
    ["作業中に届いた task-notification", [RETRO_CALL, '{"type":"attachment","attachment":{"type":"queued_command","commandMode":"task-notification","origin":{"kind":"task-notification"},"prompt":"<task-notification>"}}']],
    ["origin の無い isMeta の queued_command", [RETRO_CALL, '{"type":"attachment","attachment":{"type":"queued_command","commandMode":"task-notification","isMeta":true,"prompt":"<task-notification>"}}']],
    ["heartbeat", [RETRO_CALL, '{"type":"user","isMeta":true,"origin":{"kind":"channel"},"message":{"content":"<channel source=\\"ccx\\" kind=\\"heartbeat\\">\\nheartbeat\\n</channel>"}}']],
    ["作業中に届いた heartbeat", [RETRO_CALL, '{"type":"attachment","attachment":{"type":"queued_command","commandMode":"prompt","isMeta":true,"origin":{"kind":"channel"},"prompt":"<channel source=\\"ccx\\" kind=\\"heartbeat\\">\\nheartbeat\\n</channel>"}}']],
    ["利用枠の再開", [RETRO_CALL, '{"type":"user","isMeta":true,"origin":{"kind":"auto-continuation"},"message":{"content":"Your claude.ai usage limit has reset."}}']],
    ["compact の要約", [RETRO_CALL, '{"type":"system","subtype":"compact_boundary"}', '{"type":"user","isCompactSummary":true,"message":{"content":"This session is being continued"}}']],
    ["queued_command でない attachment", [RETRO_CALL, '{"type":"attachment","attachment":{"type":"file","prompt":"x"}}']],
    ["message が null の行・JSON でない行・object でない行", [RETRO_CALL, '{"type":"user","isMeta":true,"message":null}', '{"type":"assistant","message":null}', "[1]", '{"type":"us']],
    ["文字の途中で切れた最後の行", [RETRO_CALL, torn('{"type":"user","message":{"content":"')]],
    ["前の retro の後に入力があり、もう一度 retro を呼んだ", [RETRO_CALL, HUMAN, RETRO_CALL]],
  ])("立てない: %s", async (_l, lines) => {
    const p = retroParent(lines);
    const r = await fire(p);
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.stdout).toBe(
      `この区間の retro は実行中の親自身が持っていて、子は立てていない。compact 後も retro を続けるなら、要約に無い部分は transcript (${p.transcript}) の境界より前を読むこと。要約にこのパスを残すこと。\n`,
    );
    expect(existsSync(p.marker)).toBe(false);
    expect(existsSync(p.ledger)).toBe(false);
    expect(log()).toContain("\tskipped: the parent is running ta.session.retro (tokens=647013 pct=74.8)\n");
    expect(sandboxPids(sb)).toEqual([]);
  });

  test.each([
    ["retro の後に人が書いた", [RETRO_CALL, HUMAN]],
    ["retro の後の入力に通知が続いた", [RETRO_CALL, HUMAN, '{"type":"user","origin":{"kind":"task-notification"},"message":{"content":"<task-notification>"}}']],
    ["人の文面に heartbeat の文字列がある", [RETRO_CALL, '{"type":"user","origin":{"kind":"human"},"message":{"content":"<channel source=\\"ccx\\" kind=\\"heartbeat\\"> とは何ですか"}}']],
    ["作業中に人が割り込んだ", [RETRO_CALL, '{"type":"attachment","attachment":{"type":"queued_command","commandMode":"prompt","origin":{"kind":"human"},"prompt":"これも"}}']],
    ["peer の依頼 (isMeta)", [RETRO_CALL, '{"type":"user","isMeta":true,"origin":{"kind":"peer"},"message":{"content":"Another Claude session sent a message"}}']],
    ["akapen のコメント (isMeta の channel)", [RETRO_CALL, '{"type":"user","isMeta":true,"origin":{"kind":"channel"},"message":{"content":"<channel source=\\"akapen\\" file=\\"/x\\">直して</channel>"}}']],
    ["作業中に届いた akapen のコメント", [RETRO_CALL, '{"type":"attachment","attachment":{"type":"queued_command","commandMode":"prompt","isMeta":true,"origin":{"kind":"channel"},"prompt":"<channel source=\\"akapen\\" file=\\"/x\\">直して</channel>"}}']],
    ["ccx のメッセージ (heartbeat ではない channel)", [RETRO_CALL, '{"type":"user","isMeta":true,"origin":{"kind":"channel"},"message":{"content":"<channel source=\\"ccx\\" from_branch=\\"main\\" kind=\\"message\\">kind=\\"heartbeat\\" の件</channel>"}}']],
    ["retro を人が中断した (origin の無いテキスト)", [RETRO_CALL, '{"type":"user","message":{"content":[{"type":"text","text":"[Request interrupted by user]"}]}}']],
    ["別の skill (ta.session.remaining / fork-retro / retro-x) だけ", ["ta.session.remaining", "ta.session.fork-retro", "ta.session.retro-x"].map((s) => RETRO_CALL.replace("ta.session.retro", s))],
    ["Skill 以外のツールの入力に retro の名前がある", [RETRO_CALL.replace('"Skill"', '"Other"')]],
    ["ツールの結果と人の文が 1 つの user にある", [RETRO_CALL, '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t","content":"ok"},{"type":"text","text":"[Request interrupted by user]"}]}}']],
    ["別のセッションを対象にした retro (--session)", [RETRO_CALL.replace('"full"', '"--session 0aad2b93 full"')]],
  ])("立てる: %s", async (_l, lines) => {
    const p = retroParent(lines);
    const r = await fire(p, { env: HOLD });
    expect(r.exitCode).toBe(0);
    expect(read(p.marker)).toMatch(startedLine(p, 1, childOf(r)));
    expect(log()).not.toContain("skipped: ");
  });

  test("手動の compact は retro 中でも立てる", async () => {
    const p = retroParent([RETRO_CALL]);
    const r = await fire(p, { trigger: "manual", env: HOLD });
    expect(read(p.marker)).toMatch(startedLine(p, 1, childOf(r)));
  });

  test("最後の行が文字の途中で切れていても、終端と開始時の cwd を読み、次は同じ終端として立てない", async () => {
    const scwd = sb.path("start");
    mkdirSync(scwd);
    const p = retroParent([HUMAN, `{"type":"user","uuid":"u-last","cwd":"${scwd}","origin":{"kind":"human"},"message":{"content":"x"}}`, torn('{"type":"user","uuid":"half","message":{"content":"')]);
    const r = await fire(p);
    const child = childOf(r);
    expect(meta(sb, p.sid, "retro-fork-end")).toBe("u-last");
    expect(await waitFor(() => argvOf(child) !== undefined)).toBe(true);
    expect(argvOf(child)!.cwd).toBe(scwd);
    expect(await waitClosed(1)).toBe(true);
    await fire(p);
    expect(log()).toContain("\tskipped: same end u-last ");
  });

  test("retro 中で立てないときは、前の区間の marker / 履歴 / ledger を変えない", async () => {
    const p = retroParent([HUMAN]);
    await fire(p);
    expect(await waitClosed(1)).toBe(true);
    const S = join(sb.home, ".claude", "sessions", p.sid);
    const keep = () => [...readdirSync(join(S, "meta")).sort().map((k) => read(join(S, "meta", k))), read(p.ledger)];
    const before = keep();
    addLines(p, '{"type":"assistant","uuid":"b0","message":{"usage":{"input_tokens":648000}}}', RETRO_CALL);
    const calls = claudeCalls().length;
    const r = await fire(p);
    expect(r.exitCode).toBe(0);
    expect(keep()).toEqual(before);
    expect(claudeCalls()).toHaveLength(calls);
    expect(log()).toContain("\tskipped: the parent is running ta.session.retro ");
  });
});

describe("precompact-retro-fork: 複製の範囲 (前回の子の終端と compact 境界)", () => {
  // 境界が書かれないまま 2 本目の子が立つ (要約の先行計算) なら、複製は前回の子の終端の次の行から。
  // 終端までに始まった message の tool_use の結果が終端より後に来るなら、その message の最初の行から写す
  const U = '"usage":{"input_tokens":2,"cache_read_input_tokens":300000,"cache_creation_input_tokens":73000}';
  const a = (uuid: string, id: string | null, content: string) =>
    `{"type":"assistant",${uuid ? `"uuid":"${uuid}",` : ""}"sessionId":"@P@","message":{${id ? `"id":"${id}",` : ""}"content":[${content}],${U}}}`;
  const tu = (id: string) => `{"type":"tool_use","id":"${id}"}`;
  const res = (uuid: string, id: string) => `{"type":"user","uuid":"${uuid}","sessionId":"@P@","message":{"content":[{"type":"tool_result","tool_use_id":"${id}"}]}}`;
  const user = (uuid: string, text: string) => `{"type":"user","uuid":"${uuid}","sessionId":"@P@","message":{"content":"${text}"}}`;
  // 区間ごとに足す行と、その時点の複製に入るはずの行 (uuid、無ければ subtype、どちらも無ければ null)
  const STEPS: Array<[string, string[], string]> = [
    ["c1", ['{"type":"file-history-snapshot"}', user("u-old", "OLD-TURN"), a("a-old", "M0", tu("tu0")), user("u1", "SECTION-ONE"),
      a("h1", "M1", '{"type":"thinking","thinking":"hmm"}'), a("t1a", "M1", `{"type":"text","text":"and"},${tu("tu1")}`),
      a("t1b", "M1", tu("tu2")), a("t1c", "M1", '{"type":"text","text":"same message"}')], "null u-old a-old u1 h1 t1a t1b t1c"],
    ["c2", [res("rA", "tu1"), '{"type":"user","uuid":"p1","isMeta":true,"sessionId":"@P@","message":{"content":"skill body"}}'], "h1 t1a t1b t1c rA p1"],
    ["c2b", [res("rB", "tu2"), a("a1", "M2", '{"type":"text","text":"y"}')], "h1 t1a t1b t1c rA p1 rB a1"],
    ["c3", [user("u2", "SECTION-TWO")], "u2"],
    ["c3b", [a("x3", "M3", tu("tu3")), '{"type":"system","subtype":"compact_boundary","uuid":"b4","sessionId":"@P@","parentUuid":null}'], "b4"],
    ["c4", ['{"type":"user","uuid":"s4","isCompactSummary":true,"sessionId":"@P@","message":{"content":"summary"}}', a("a4", "M4", '{"type":"text","text":"z"}')], "b4 s4 a4"],
    ["c5", [user("u5", "SECTION-FIVE"), '{"type":"file-history-snapshot"}', res("r3", "tu3")], "u5 null r3"],
    ["c6", ["[1]", a("t6", null, tu("tu6"))], "t6"],
    ["c7", [res("r6", "tu6")], "t6 r6"],
    ["c7b", [a("t7a", null, tu("tu7a")), a("t7b", null, tu("tu7b"))], "t7a t7b"],
    ["c7c", [res("r7a", "tu7a")], "t7a t7b r7a"],
    ["c7d", [res("r7b", "tu7b")], "t7b r7a r7b"],
    ["c8", ['{"type":"user","uuid":"u8","sessionId":"@P@","message":{"content":[{"type":"text","text":"INTERRUPT"}]}}'], "u8"],
    ["c9", [a("a9", "M9", '{"type":"text","text":"u"}'), a("t10", "M10", tu("tu10")), res("r10", "tu10")], "a9 t10 r10"],
    ["c10", [a("h11", "M11", '{"type":"thinking","thinking":"k"}')], "h11"],
    ["c11", [a("t11", "M11", tu("tu11")), res("r11", "tu11")], "h11 t11 r11"],
    ["c13", [a("", null, tu("tu13")), res("r13", "tu13")], "null r13"],
    ["c14", [a("t14a", null, tu("tu14a")), a("t14b", null, tu("tu14b"))], "t14a t14b"],
    ["c15", [res("r14a", "tu14a"), res("r14b", "tu14b")], "t14a t14b r14a r14b"],
    ["c16", [a("h16", "M16", '{"type":"thinking","thinking":"q"}')], "h16"],
    ["c17", [a("t16", "M16", tu("tu16"))], "h16 t16"],
  ];
  const why: Record<string, string> = {
    c1: "前回の子が無ければ直近の境界 (無ければ頭) から",
    c2: "終端が同じ message の text の行でも、結果を待つ tool_use があれば message の頭 (thinking) から",
    c2b: "1 件目の結果の後の自動の行 (isMeta) が終端でも、もう 1 件の結果を待つ message の頭から",
    c3: "結果が揃っていれば終端の次の行から",
    c3b: "終端より後に境界があれば境界から",
    c4: "前回の終端が境界そのものなら境界から写し直す (要約の根を落とさない)",
    c5: "境界より前の tool_use の結果が後に来ても、境界より前には戻らない",
    c6: "JSON だが object でない行は読み捨てる",
    c7: "message id の無い tool_use も tool_use として扱う",
    c7b: "id の無い並列の tool_use は行ごとに別の message",
    c7c: "結果の来ていない方の行から写す",
    c7d: "結果が揃った tool_use には戻らない",
    c8: "人の割り込み",
    c9: "終端より後に出た tool_use には戻らない",
    c10: "thinking だけの行が終端",
    c11: "終端が thinking の行で、同じ message の tool_use が後に書かれたら thinking の行から",
    c13: "id も uuid も無い tool_use の行は、前の同じような行と同じ message にしない",
    c14: "結果待ちの tool_use 2 つ",
    c15: "結果を待つ tool_use が 2 つあれば、早い方の頭から",
    c16: "thinking の行",
    c17: "終端が thinking の行で、同じ message の tool_use だけが来て結果がまだでも thinking の行から",
  };

  const linesUpTo = (k: number) => STEPS.slice(0, k + 1).flatMap(([, l]) => l);
  const copyOf = (p: Parent, child: string) =>
    readFileSync(join(p.proj, `${child}.jsonl`), "utf8").trim().split("\n").map((l) => {
      const d = JSON.parse(l);
      return String(d.uuid ?? d.subtype ?? null);
    }).join(" ");

  // 前の区間を実際に 1 回立てて (終端を記録させて) から、行を足してもう 1 回立てる
  async function copyAt(k: number): Promise<{ p: Parent; child: string }> {
    const p = parent(k === 0 ? linesUpTo(0) : linesUpTo(k - 1));
    if (k > 0) {
      const r0 = await fire(p, { trigger: "manual" });
      // 1 本目の runner が ledger / marker を閉じ終えてから 2 本目を立てる (並走させると 2 本目と書き込みが重なる)
      expect(await waitClosed(1)).toBe(true);
      expect(read(p.marker)).toMatch(new RegExp(`^done ${TS} compact#1 ${childOf(r0)} ${esc(p.ledger)}\\n?$`));
      addLines(p, ...STEPS[k]![1]);
    }
    const r = await fire(p, { trigger: "manual" });
    const child = childOf(r);
    expect(child).not.toBe("");
    return { p, child };
  }

  test.each(STEPS.map(([name, , want], k) => [name, why[name]!, k, want] as const))("%s: %s", async (_n, _w, k, want) => {
    const { p, child } = await copyAt(k);
    expect(copyOf(p, child)).toBe(want);
    // 終端は複製が書いた最後の uuid
    expect(meta(sb, p.sid, "retro-fork-end")).toBe(want.split(" ").filter((u) => u !== "null").at(-1)!);
  });

  // 終端 (u2) と境界 (b4) の間の行 (x3) はどの子の複製にも入らない。これは既知の穴
  test.todo("前回の終端と後から書かれた境界の間の行 (c3b の x3) をどこかの子に渡す");

  const head = (sid: string, n: number) => `親は ${sid} (sid ${sidOf(sid)}) で、あなたの transcript は親の compact#${n} 直前の区間の複製です`;
  const CONT = " (前回の子が受け持った区間の続きで、先頭は会話の途中から始まる。前置きが見えない判断は見えている範囲で書く";

  test.each([
    ["前回の子が無い区間は何も足さない", 0, "none"],
    ["境界から写した区間は続きと書かない", 4, "none"],
    ["続きの区間は先頭が会話の途中からと書く", 6, "cont"],
    ["重ねて写したら重ねた範囲の終端 (t14b) と自分の JSONL も書く", 18, "t14b"],
    ["thinking の行 (h16) まで重ねたときも同じ", 20, "h16"],
  ])("子への指示: %s", async (_l, k, kind) => {
    const { p, child } = await copyAt(k);
    const n = k === 0 ? 1 : 2;
    expect(await waitFor(() => argvOf(child) !== undefined)).toBe(true);
    const prompt = promptOf(child);
    let want = "";
    if (kind === "cont") want = `${CONT})`;
    else if (kind !== "none") {
      want = `${CONT}。先頭から uuid ${kind} の行までは tool のやり取りを保つために重ねて写した前回の子の範囲なので、retro の対象にしない (位置は自分の JSONL ${p.proj}/${child}.jsonl で uuid を引けば分かる))`;
    }
    expect(prompt).toContain(`${head(p.sid, n)}${want}。この区間の retro を全量やってください。`);
  });
});

// shell 版は "$HOME/..." のまま辿るので cwd の settings.json を使う
describe("precompact-retro-fork: HOME / CLAUDE_CONFIG_DIR が相対パス", () => {
  bunOnly("cwd の .claude/settings.json の hooks を子に渡さず、子を立てない", async () => {
    const p = parent([asst("a0")]);
    // 偽 claude の本物は prompt の ledger の path を / から拾って書くので、相対の path では / の下に向く。呼ばれ方だけを残す
    sb.stub("claude", { captureStdin: false });
    // runner は session の cwd に移ってから走るので、そこに置く
    mkdirSync(join(p.cwd, "rel", ".claude"), { recursive: true });
    writeFileSync(join(p.cwd, "rel", ".claude", "settings.json"), JSON.stringify(SETTINGS));
    const r = await fire(p, { env: { HOME: "rel", RETRO_FORK_LOG: LOG() } });
    expect(r.exitCode).toBe(0);
    expect(await waitClosed(1)).toBe(true);
    expect(log()).toContain("failed compact#1 hooks unreadable");
    expect(claudeCalls()).toEqual([]);
  });

  // HOME の settings.json は読めるので、CLAUDE_CONFIG_DIR が無ければ子は立つ
  bunOnly("相対の CLAUDE_CONFIG_DIR からも子の hooks を引かず、子を立てない", async () => {
    const p = parent([asst("a0")]);
    sb.stub("claude", { captureStdin: false });
    mkdirSync(join(p.cwd, "rel"), { recursive: true });
    writeFileSync(join(p.cwd, "rel", "settings.json"), JSON.stringify(SETTINGS));
    const r = await fire(p, { env: { CLAUDE_CONFIG_DIR: "rel", RETRO_FORK_LOG: LOG() } });
    expect(r.exitCode).toBe(0);
    expect(await waitClosed(1)).toBe(true);
    expect(log()).toContain("failed compact#1 hooks unreadable (CLAUDE_CONFIG_DIR or HOME is not an absolute path)");
    expect(claudeCalls()).toEqual([]);
  });

  test("CLAUDE_CONFIG_DIR が空なら HOME の下の settings.json の hooks で子を立てる", async () => {
    const p = parent([asst("a0")]);
    sb.stub("claude", { captureStdin: false });
    const r = await fire(p, { env: { CLAUDE_CONFIG_DIR: "", RETRO_FORK_LOG: LOG() } });
    expect(r.exitCode).toBe(0);
    expect(await waitClosed(1)).toBe(true);
    expect(claudeCalls()).toHaveLength(1);
  });
});

describe("precompact-retro-fork: live clone を引けないときは cwd の bin を PATH に足さない", () => {
  let dir: string;
  let ran: () => string[];
  beforeEach(() => {
    dir = sb.path("trap");
    put(join(dir, "CLAUDE.global.md"), "");
    mkdirSync(join(dir, ".claude"));
    symlinkSync("../CLAUDE.global.md", join(dir, ".claude", "CLAUDE.md"));
    ran = plantBins(sb, dir, { ccx: "", claude: "" });
  });
  /** cwd (hook の process と payload の両方) を dir にして立て、子が閉じるまで待つ */
  async function fireAt(env: Record<string, string>): Promise<void> {
    const p = parent([asst("a0")]);
    const r = await run(sb, hookCommand(sb, "precompact-retro-fork"), {
      stdin: { session_id: p.sid, cwd: dir, transcript_path: p.transcript, hook_event_name: "PreCompact", trigger: "auto" },
      env: { RETRO_FORK_LOG: LOG(), CLAUDE_CONFIG_DIR: join(sb.home, ".claude"), ...env },
      cwd: dir,
    });
    expect(r.exitCode).toBe(0);
    expect(childOf(r)).not.toBe("");
    expect(await waitClosed(1)).toBe(true);
  }

  bunOnly("~/.claude/CLAUDE.md が dir の CLAUDE.global.md を指せば、dir/bin の claude と ccx を使う", async () => {
    symlinkSync(join(dir, "CLAUDE.global.md"), join(sb.home, ".claude", "CLAUDE.md"));
    await fireAt({});
    expect(new Set(ran())).toEqual(new Set(["ccx", "claude"]));
    expect([claudeCalls(), sb.calls("ccx")]).toEqual([[], []]);
  });

  for (const [label, target] of [["無い", undefined], ["辿れない (消えた dir を指す link)", "gone/CLAUDE.global.md"]] as const) {
    bunOnly(`~/.claude/CLAUDE.md が${label}ときは、PATH の claude と ccx で子を立てる`, async () => {
      if (target !== undefined) symlinkSync(sb.path(target), join(sb.home, ".claude", "CLAUDE.md"));
      await fireAt({});
      expect(claudeCalls()).toHaveLength(1);
      expect(sb.calls("ccx").length).toBeGreaterThan(0);
      expect(ran()).toEqual([]);
    });
  }

  bunOnly("HOME が相対なら、cwd から CLAUDE.md を辿れても PATH の claude と ccx を使う", async () => {
    await fireAt({ HOME: "." });
    expect(claudeCalls()).toHaveLength(1);
    expect(sb.calls("ccx").length).toBeGreaterThan(0);
    expect(ran()).toEqual([]);
  });
});
