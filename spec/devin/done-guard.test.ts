// devin-done-guard (Devin の Stop hook): sessions.db の最新の人の入力が done 合図で、done marker が未設定で、
// session-remaining が「残り無し」と答えたときだけ {"decision":"block"} を返して agent に Wrap-up をやり直させる。
// どれかが読めない・残っている・判断できないときは黙って通す (session を止める方向には壊れない)
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { run } from "../lib/run.ts";
import { Sandbox } from "../lib/sandbox.ts";
import { bunOnly, devinHookCommand, devinHookPath, shellOnly } from "../lib/targets.ts";
import {
  addPrompts,
  CLEAN,
  deletePrompts,
  fakeDevinArgv,
  infRunEnvs,
  linkLiveClone,
  makeDb,
  type SessionRemainingReply,
  sid6,
  stubInfRun,
} from "./lib/done-guard-helpers.ts";

let sb: Sandbox;
let db: string;
let state: string;

beforeEach(() => {
  sb = new Sandbox();
  linkLiveClone(sb);
  db = sb.path("db", "sessions.db");
  state = sb.path("state");
  mkdirSync(state, { recursive: true });
});
afterEach(() => sb.dispose());

const SID = "sid-a";
const stop = (sessionId: string = SID, extra: Record<string, unknown> = {}) => ({
  hook_event_name: "Stop",
  session_id: sessionId,
  stop_hook_active: false,
  ...extra,
});
// 親 agent から継いだ session id。hook はこれに引きずられず payload の session_id を使い、
// session-remaining の子には渡さない (別 session の判断キューを読んでしまうため)
const LEAKED_CC = "00000000-0000-0000-0000-000000000000";
const LEAKED_DEVIN = "leaked-parent-session";

const hookEnv = () => ({
  XDG_STATE_HOME: state,
  XDG_DATA_HOME: sb.path("data"),
  CHISEL_SESSION_DB: db,
  CLAUDE_CODE_SESSION_ID: LEAKED_CC,
  DEVIN_SESSION_ID: LEAKED_DEVIN,
});
const guard = (stdin: string | object, argv: string[] = devinHookCommand("done-guard")) =>
  run(sb, argv, { stdin, env: hookEnv() });

const flagFile = (name: string) => join(state, "devin", "session-done", name);
const setFlag = (name: string) => {
  mkdirSync(dirname(flagFile(name)), { recursive: true });
  writeFileSync(flagFile(name), "");
};

/** inf-run に渡った argv のうち `--` の後 (= session-remaining とその引数) */
const srArgvs = () => sb.calls("inf-run").map((c) => c.argv.slice(c.argv.indexOf("--") + 1));

const expectBlock = (r: { exitCode: number | null; stdout: string }) => {
  expect(r.exitCode).toBe(0);
  const out = JSON.parse(r.stdout) as { decision?: string; reason?: string };
  expect(out.decision).toBe("block");
  // 理由には次にやることを書く: Wrap-up の決まり (reporting.md) と marker を立てるコマンド
  expect(out.reason).toContain("devin-session-done on");
  expect(out.reason).toContain("reporting.md");
};
const expectPass = (r: { exitCode: number | null; stdout: string }) => {
  expect(r.exitCode).toBe(0);
  expect(r.stdout).toBe("");
};

describe("done-guard: block する", () => {
  test("done 合図 + marker 無し + session-remaining clean なら block の JSON を返す", async () => {
    makeDb(db, [{ content: "done", sessionId: SID }]);
    stubInfRun(sb);
    const r = await guard(stop());
    expectBlock(r);
    // 元の bash テストは "decision": "block" の綴り (json.dumps の既定の区切り) で見ていた
    expect(r.stdout).toContain('"decision": "block"');
  });

  test("inf-run --only KANEO_API_KEY 経由で session-remaining を 1 回だけ呼ぶ", async () => {
    makeDb(db, [{ content: "done", sessionId: SID }]);
    stubInfRun(sb);
    await guard(stop());
    const calls = sb.calls("inf-run");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.argv.slice(0, 3)).toEqual(["--only", "KANEO_API_KEY", "--"]);
    const sr = srArgvs()[0] ?? [];
    // 走らせる先は session-remaining (shell 版は script の隣の実体)
    expect(sr.some((a) => basename(a) === "session-remaining")).toBe(true);
  });

  test("session-remaining に --json / --sid <6 文字 sid> / --session <生の sid> が渡る", async () => {
    makeDb(db, [{ content: "done", sessionId: SID }]);
    stubInfRun(sb);
    await guard(stop());
    const sr = srArgvs()[0] ?? [];
    expect(sr).toContain("--json");
    expect(sr[sr.indexOf("--session") + 1]).toBe(SID);
    // 6 文字 sid は payload の session_id から引く (cc-sid に引数で渡す)。継いだ env の id から引いたものではない
    expect(sr.indexOf("--sid")).toBeGreaterThan(-1);
    expect(sr[sr.indexOf("--sid") + 1]).toBe(sid6(SID));
    expect(sid6(SID)).not.toBe(sid6(LEAKED_CC));
  });

  test("session-remaining の子 env から継いだ session id を落とす", async () => {
    makeDb(db, [{ content: "done", sessionId: SID }]);
    stubInfRun(sb);
    await guard(stop());
    const envs = infRunEnvs(sb);
    expect(envs).toHaveLength(1);
    expect(envs[0]?.cc).toBe("__unset__");
    expect(envs[0]?.devin).toBe("__unset__");
  });

  test("session-remaining の子 env の PATH 先頭は session-remaining の置き場 (同じ install の道具を先に引く)", async () => {
    makeDb(db, [{ content: "done", sessionId: SID }]);
    stubInfRun(sb);
    await guard(stop());
    const script = (srArgvs()[0] ?? []).find((a) => basename(a) === "session-remaining") ?? "";
    // 隣の cc-sid などを PATH から引けるように、session-remaining は絶対パスで、その置き場が PATH の先頭
    expect(isAbsolute(script)).toBe(true);
    expect(infRunEnvs(sb)[0]?.path0).toBe(dirname(script));
  });
});

describe("done-guard: live clone を引けないとき", () => {
  // Bun 版は session-remaining を ~/.claude/CLAUDE.md から引いた live clone の bin/ から探す。引けないとき cwd の bin/ を使わない
  bunOnly("cwd の bin/session-remaining を走らせず、通す", async () => {
    sb.dispose();
    sb = new Sandbox({ linkClaude: false });
    db = sb.path("db", "sessions.db");
    state = sb.path("state");
    mkdirSync(state, { recursive: true });
    const cwd = sb.path("work");
    const marker = sb.path("cwd-session-remaining-ran");
    mkdirSync(join(cwd, "bin"), { recursive: true });
    writeFileSync(join(cwd, "bin", "session-remaining"), `#!/bin/sh\necho ran > ${JSON.stringify(marker)}\nprintf '%s' '${CLEAN}'\n`);
    chmodSync(join(cwd, "bin", "session-remaining"), 0o755);
    // 偽の inf-run は後ろの command を実際に走らせる (cwd の script に届いたら marker が残る)
    sb.stub("inf-run", { body: 'shift 3\nexec "$@"' });
    makeDb(db, [{ content: "done", sessionId: SID }]);
    const r = await run(sb, devinHookCommand("done-guard"), { stdin: stop(), cwd, env: hookEnv() });
    expectPass(r);
    expect(existsSync(marker)).toBe(false);
    expect(sb.calls("inf-run")).toEqual([]);
  });
});

describe("done-guard: 通す条件", () => {
  test("stop_hook_active なら session-remaining を呼ばず通す (押し戻しは 1 ターンに 1 回)", async () => {
    makeDb(db, [{ content: "done", sessionId: SID }]);
    stubInfRun(sb);
    const r = await guard(stop(SID, { stop_hook_active: true }));
    expectPass(r);
    expect(sb.calls("inf-run")).toEqual([]);
  });

  test("Stop 以外の event は通す", async () => {
    makeDb(db, [{ content: "done", sessionId: SID }]);
    stubInfRun(sb);
    const r = await guard({ hook_event_name: "UserPromptSubmit", session_id: SID, prompt: "done" });
    expectPass(r);
  });

  test("hook_event_name 無しは通す", async () => {
    makeDb(db, [{ content: "done", sessionId: SID }]);
    stubInfRun(sb);
    const r = await guard({ session_id: SID });
    expectPass(r);
  });

  test("done marker があれば session-remaining を呼ばず通す", async () => {
    makeDb(db, [{ content: "done", sessionId: SID }]);
    stubInfRun(sb);
    setFlag(SID);
    const r = await guard(stop());
    expectPass(r);
    expect(sb.calls("inf-run")).toEqual([]);
  });

  // 否定・継続・質問系の語があるもの、「終わり」が文末に無いもの、合図の語が無いもの
  test.each([
    "done じゃない、続きやって",
    "done じゃない",
    "まだ終わってない",
    "ログの終わりを確認して",
    "done かどうか教えて",
    "このバグを終わりにする修正",
    "普通の依頼です",
    "確認して",
  ])("非合図は通す: %s", async (prompt) => {
    makeDb(db, [{ content: prompt, sessionId: SID }]);
    stubInfRun(sb);
    const r = await guard(stop());
    expectPass(r);
  });

  // 否定・継続・質問の語は 1 語ずつ、強い合図の done と同じ文に入れる (語を外すと done が合図になって block する)
  test.each(
    (
      "まだ やめ 待って ちょっと あとで あとまわし continue 続け つづけ 続き つづき もう少し 再開 resume status ステータス 状況 " +
      "どうなって どうなった 教えて 忘れ じゃない ではない じゃなくて ではなくて できない できません わからない 分からない " +
      "確認して 確認したい 確認お願い 確認をお願い 確認中 要確認"
    ).split(" "),
  )("done と %s がある文は合図にしない", async (word) => {
    makeDb(db, [{ content: `done ${word}`, sessionId: SID }]);
    stubInfRun(sb);
    const r = await guard(stop());
    expectPass(r);
    expect(sb.calls("inf-run")).toEqual([]);
  });

  test("古い入力が done でも、最新の入力が done でなければ通す", async () => {
    makeDb(db, [
      { content: "done", sessionId: SID },
      { content: "普通の依頼です", sessionId: SID },
    ]);
    stubInfRun(sb);
    const r = await guard(stop());
    expectPass(r);
    expect(sb.calls("inf-run")).toEqual([]);
  });

  test("古い入力が done でなくても、最新の入力が done なら block する", async () => {
    makeDb(db, [
      { content: "普通の依頼です", sessionId: SID },
      { content: "done", sessionId: SID },
    ]);
    stubInfRun(sb);
    expectBlock(await guard(stop()));
  });

  test("is_shell=1 の done は人の入力ではないので合図に使わない", async () => {
    // 最新行 (id 最大) を is_shell=1 の "done" にする。is_shell=0 の最新 (非合図) が選ばれれば通る。
    // 絞り込みが無いと "done" が返って block になる
    makeDb(db, [
      { content: "普通の依頼です", sessionId: SID },
      { content: "done", sessionId: SID, isShell: true },
    ]);
    stubInfRun(sb);
    const r = await guard(stop());
    expectPass(r);
    expect(sb.calls("inf-run")).toEqual([]);
  });

  // 終わり系の合図 (文末)。done です / doneかな / retroして は Unicode の \b だと取りこぼしていた形。
  // 「確認できました」「問題ないです」は完了報告なので合図として拾う
  test.each([
    "終わりかな？",
    "これで終わり",
    "おわりです",
    "done",
    "DONE",
    "retro",
    "wrap up",
    "doneです",
    "doneかな",
    "retroして",
    "確認できました。done で",
    "問題ないです、done で",
    "振り返り",
    "振り返りをして",
  ])("合図は block: %s", async (prompt) => {
    makeDb(db, [{ content: prompt, sessionId: SID }]);
    stubInfRun(sb);
    const r = await guard(stop());
    expectBlock(r);
  });

  // session-remaining の答えが「残り無し」と読めないときは押し戻さない (fail-open)
  test.each<[string, SessionRemainingReply]>([
    ["remaining>0", { stdout: '{"remaining":1,"undecided":false,"cleanup":[]}' }],
    ["undecided", { stdout: '{"remaining":0,"undecided":true,"cleanup":[]}' }],
    ["cleanup 残り", { stdout: '{"remaining":0,"undecided":false,"cleanup":[{"kind":"process"}]}' }],
    // kaneo のコメントが一部読めていないと remaining が過少になりうる
    [
      "kaneo コメント未読",
      { stdout: '{"remaining":0,"undecided":false,"cleanup":[],"kaneo_comments_reason":"comments 取得失敗"}' },
    ],
    ["cleanup / undecided キー欠落", { stdout: '{"remaining":0}' }],
    ["JSON でない出力", { stdout: "not-json" }],
    ["session-remaining が非 0 で終わる", { stdout: "", exit: 2 }],
  ])("%s は通す", async (_label, reply) => {
    makeDb(db, [{ content: "done", sessionId: SID }]);
    stubInfRun(sb, reply);
    const r = await guard(stop());
    expectPass(r);
    // 押し戻さなかったのは session-remaining を読んだ上で (読む前に抜けたのではない)
    expect(sb.calls("inf-run")).toHaveLength(1);
  });

  test("自分の prompt が無ければ session-remaining も呼ばず通す", async () => {
    // 別 session の done は見ない
    makeDb(db, [{ content: "done", sessionId: SID }]);
    deletePrompts(db, SID);
    addPrompts(db, [{ content: "done", sessionId: "other-sid" }]);
    stubInfRun(sb);
    const r = await guard(stop());
    expectPass(r);
    expect(sb.calls("inf-run")).toEqual([]);
  });

  test("sessions.db が無ければ session-remaining も呼ばず通す", async () => {
    stubInfRun(sb);
    const r = await guard(stop());
    expectPass(r);
    expect(sb.calls("inf-run")).toEqual([]);
  });

  test("inf-run が無ければ session-remaining を呼ばず通し、理由を stderr に残す", async () => {
    // ~/.local/bin にも PATH にも inf-run が無い機械
    makeDb(db, [{ content: "done", sessionId: SID }]);
    const r = await guard(stop());
    expectPass(r);
    expect(infRunEnvs(sb)).toEqual([]);
    // hook が一度も効かないまま気づけない、を防ぐ。元の bash テストは "devin-done-guard" を探していた
    expect(r.stderr).toContain("done-guard");
  });

  test("壊れた stdin は通す", async () => {
    makeDb(db, [{ content: "done", sessionId: SID }]);
    stubInfRun(sb);
    const r = await guard("not-json");
    expectPass(r);
    expect(sb.calls("inf-run")).toEqual([]);
  });
});

describe("done-guard: session_id の扱い", () => {
  test("flag file の名前は devin-session-done と同じ規則で sanitize する (a/b c → a_b_c)", async () => {
    makeDb(db, [{ content: "done", sessionId: "a/b c" }]);
    stubInfRun(sb);
    setFlag("a_b_c");
    const r = await guard(stop("a/b c"));
    expectPass(r);
    expect(sb.calls("inf-run")).toEqual([]);
  });

  test("sanitize 対象の sid でも block し、session-remaining には生の sid が渡る", async () => {
    makeDb(db, [{ content: "done", sessionId: "a/b c" }]);
    stubInfRun(sb);
    const r = await guard(stop("a/b c"));
    expectBlock(r);
    const sr = srArgvs()[0] ?? [];
    expect(sr[sr.indexOf("--session") + 1]).toBe("a/b c");
  });

  // 各 sid に done の行を入れてから流す。行が無いと prompt が空で返り、sid の検査を消しても通ってしまう。
  // session-done の dir も作らない: '' が dir 自体の存在で偶然通るのを防ぐ
  test.each([
    ["空", ""],
    [".", "."],
    ["..", ".."],
    ["改行入り", "a\nb"],
    ["非 ASCII", "sid-é"],
  ])("使えない sid (%s) は session-remaining を呼ばず通す", async (_label, sessionId) => {
    makeDb(db, [{ content: "done", sessionId }]);
    rmSync(join(state, "devin"), { recursive: true, force: true });
    stubInfRun(sb);
    const r = await guard(stop(sessionId));
    expectPass(r);
    expect(sb.calls("inf-run")).toEqual([]);
  });

  // shell 版は 6 文字 sid を script の隣の cc-sid で引くので、cc-sid が失敗する形は script を写して隣を偽物にしないと作れない。
  // Bun 版は sid を自分で計算するので、この失敗の経路が無い
  shellOnly("cc-sid が失敗しても --sid 無し (--session だけ) で block する", async () => {
    const dir = sb.path("copybin");
    mkdirSync(dir, { recursive: true });
    const script = join(dir, "devin-done-guard");
    copyFileSync(devinHookPath("done-guard"), script);
    writeFileSync(join(dir, "cc-sid"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    writeFileSync(join(dir, "session-remaining"), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
    makeDb(db, [{ content: "done", sessionId: SID }]);
    stubInfRun(sb);
    const r = await guard(stop(), ["python3", script]);
    expectBlock(r);
    const sr = srArgvs()[0] ?? [];
    expect(sr[sr.indexOf("--session") + 1]).toBe(SID);
    expect(sr).not.toContain("--sid");
  });
});

// devin -p (devin-delegate 等の非対話実行) でも hook は発火する。その prompt は仕様書で "done" を含みうるので、
// 祖先の devin が print mode なら最初に抜ける。block の条件は全部満たした上で、-p の有無だけを変える
describe("done-guard: 祖先の devin が print mode", () => {
  test("偽 devin -p の子では block せず、session-remaining も呼ばない", async () => {
    makeDb(db, [{ content: "done", sessionId: SID }]);
    stubInfRun(sb);
    const r = await guard(stop(), fakeDevinArgv(sb, ["-p"], devinHookCommand("done-guard")));
    expectPass(r);
    expect(sb.calls("inf-run")).toEqual([]);
  });

  test("偽 devin (print でない) の子では block する", async () => {
    makeDb(db, [{ content: "done", sessionId: SID }]);
    stubInfRun(sb);
    const r = await guard(stop(), fakeDevinArgv(sb, ["chat"], devinHookCommand("done-guard")));
    expectBlock(r);
  });

  test.each(["devin-3000", "/opt/bin/devin-3000"])("祖先の argv[0] が %s (basename が devin- で始まる) なら devin とみなす", async (argv0) => {
    makeDb(db, [{ content: "done", sessionId: SID }]);
    stubInfRun(sb);
    const r = await guard(stop(), fakeDevinArgv(sb, ["-p"], devinHookCommand("done-guard"), argv0));
    expectPass(r);
    expect(sb.calls("inf-run")).toEqual([]);
  });

  test.each(["devinx", "/opt/bin/devinx"])("祖先の argv[0] が %s なら devin とみなさず、-p があっても block する", async (argv0) => {
    makeDb(db, [{ content: "done", sessionId: SID }]);
    stubInfRun(sb);
    expectBlock(await guard(stop(), fakeDevinArgv(sb, ["-p"], devinHookCommand("done-guard"), argv0)));
  });

  // hook と偽 devin の間に sh を挟む。sh が n+1 個なら、偽 devin は hook から数えて n+2 段目の祖先
  const behindShells = (n: number) => {
    // 後ろに exit があるので、sh は最後の子を exec で置き換えず、段が残る
    const chain = sb.write("chain.sh", 'n=$1; shift\nif [ "$n" -gt 0 ]; then sh "$0" $((n - 1)) "$@"; else "$@"; fi\nexit $?\n');
    return fakeDevinArgv(sb, ["-p"], ["sh", chain, String(n), ...devinHookCommand("done-guard")]);
  };
  test("12 段目の祖先の devin -p は print mode として通す", async () => {
    makeDb(db, [{ content: "done", sessionId: SID }]);
    stubInfRun(sb);
    const r = await guard(stop(), behindShells(10));
    expectPass(r);
    expect(sb.calls("inf-run")).toEqual([]);
  });
  test("13 段目の祖先の devin -p は見ないので block する", async () => {
    makeDb(db, [{ content: "done", sessionId: SID }]);
    stubInfRun(sb);
    expectBlock(await guard(stop(), behindShells(11)));
  });

  // 元の bash テストは argv の判定 (_is_print_argv) を module を import して直接確かめていた。
  // ここでは同じ表を、偽 devin の argv に載せて外から確かめる (祖先の devin の argv が print mode か)
  test.each<[string, string[]]>([
    ["-p", ["-p"]],
    ["--print", ["--print"]],
    ["--print=hi", ["--print=hi"]],
    ["-c -p", ["-c", "-p"]],
  ])("祖先の devin の argv が %s なら print mode として通す", async (_label, devinArgs) => {
    makeDb(db, [{ content: "done", sessionId: SID }]);
    stubInfRun(sb);
    const r = await guard(stop(), fakeDevinArgv(sb, devinArgs, devinHookCommand("done-guard")));
    expectPass(r);
  });

  test.each<[string, string[]]>([
    // -r が値を取るので、後続の p は print ではない
    ["-rp sess", ["-rp", "sess"]],
    // --prompt-file は対話 session の初期 prompt の供給
    ["--prompt-file f", ["--prompt-file", "f"]],
    // '--' 以降は prompt の本文
    ["-- -p", ["--", "-p"]],
    ["引数なし", []],
    ["chat", ["chat"]],
  ])("祖先の devin の argv が %s なら対話 session として block する", async (_label, devinArgs) => {
    makeDb(db, [{ content: "done", sessionId: SID }]);
    stubInfRun(sb);
    const r = await guard(stop(), fakeDevinArgv(sb, devinArgs, devinHookCommand("done-guard")));
    expectBlock(r);
  });
});

