// bin/devin-herdr (Devin の hook `herdr`) のガードと障害の経路、止まった理由、SessionStart の判定し直し。
// claude-config の tests/devin-herdr.sh の後半 (「ガード: pane 外 / env 無し」から終わりまで) を写したもの。
// 偽の herdr / ccx-agent / gh / git と偽の sessions.db は lib/herdr-fixture.ts、偽の判断モデルと
// 判定し直しの db の行は lib/herdr-guards-helpers.ts が作る。
// bash は 1 つの $tmp で状態を持ち越しながら順に流していたが、ここは 1 テスト 1 箱にして、要る前提をテストごとに作り直す。
//
// bash から外したもの:
// - check-setup.sh の devin hooks の jq 式の fixture 検査: hook ではなく claude-config の bin/check-setup.sh を確かめるもの。
//   Bun 版の合格条件にならないので、ここには写さない (claude-config の側に残す)
// 書き直したもの:
// - fmt_elapsed の単体確認 (module を import して関数を呼ぶ) → sessions.db の created_at を変えて turns の ⏱ を外から見る
// - SessionStart の判定し直しの子を直接 (`herdr _rejudge <sid>`) 叩く検査 → SessionStart から起こした子で見る
//   (`_rejudge` は hook が自分で起こす入口で、外から呼ぶ約束ではない)
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type RunResult, run } from "../lib/run.ts";
import { ROOT } from "../lib/repo.ts";
import { Sandbox, sysbin } from "../lib/sandbox.ts";
import { bunOnly, devinHookCommand, devinHookPath, IMPL, shellOnly } from "../lib/targets.ts";
import { waitFor } from "../lib/wait.ts";
import {
  DID,
  FLAGS,
  type FlagsName,
  HerdrFixture,
  type HerdrRunOptions,
  isLabelReport,
  SID,
  tokenCount,
  tokenOf,
  withDb,
} from "./lib/herdr-fixture.ts";
import {
  addRejudgeSessions,
  dbExec,
  FakeDecider,
  holdHostLock,
  lockDb,
  makeTitleDb,
  ssPayload,
  stopPayload,
  waitNoStrays,
} from "./lib/herdr-guards-helpers.ts";

/** 判定し直しの子や 判断モデルの待ちを含むテストの期限 */
const LONG = 30_000;

let sb: Sandbox;
let fx: HerdrFixture;
let decider: FakeDecider;
beforeEach(() => {
  sb = new Sandbox();
  fx = new HerdrFixture(sb);
  decider = new FakeDecider();
});
afterEach(async () => {
  // 切り離された子が箱に書き終えるのを待ってから消す (待ち切れなければ dispose が KILL する)
  await waitNoStrays(sb, 4000);
  decider.stop();
  sb.dispose();
});

/** sid1 の payload (hook_event_name つき) */
const ev = (event: string, extra: object = {}) => ({ session_id: SID, hook_event_name: event, ...extra });
/** sid1 の event を走らせる */
const go = (event: string, extra: object = {}, opts: HerdrRunOptions = {}) => fx.run(event, ev(event, extra), opts);

/** $flags の値。first = hook が最初に送った報告、last = 最後の報告 (bash の check_flags_at) */
function expectFlags(name: FlagsName, msg: string, at: "first" | "last" = "last"): void {
  const vs = fx.flagsValues();
  expect(at === "first" ? vs[0] : vs[vs.length - 1], msg).toBe(FLAGS[name]);
}
/** pane の表示の report (ta:devin-sync) の本数 (bash の pane_reports) */
const syncReports = () => fx.reports({ scope: "pane", source: "ta:devin-sync" }).length;
/** pane も workspace も呼ばない */
function expectSilent(msg: string): void {
  expect(fx.has(/^pane /), `${msg}: pane は無言`).toBe(false);
  expect(fx.has(/^workspace /), `${msg}: workspace も無言`).toBe(false);
}
const ESC = "\x1b";

// ---- ガード: pane 外 / env 無し / 未対応イベント / 壊れた入力 ----
// pane report を出さない経路は workspace report / rename も出さないこと (ガードが workspace 側にだけ効かない実装ミスを拾う)

describe("ガード: pane 外 / env 無し / 未対応イベント / 壊れた入力", () => {
  test("HERDR_ENV!=1 なら pane も workspace も無言", async () => {
    await go("UserPromptSubmit", {}, { env: { HERDR_ENV: "" } });
    expectSilent("HERDR_ENV!=1");
  });

  test("HERDR_ENV 未設定なら pane も workspace も無言", async () => {
    await fx.run("UserPromptSubmit", { session_id: SID }, { env: { HERDR_ENV: undefined } });
    expectSilent("HERDR_ENV 未設定");
  });

  test("HERDR_PANE_ID 空なら pane も workspace も無言", async () => {
    await fx.run("UserPromptSubmit", { session_id: SID }, { env: { HERDR_PANE_ID: "" } });
    expectSilent("HERDR_PANE_ID 空");
  });

  test("未対応イベント (PreToolUse) は pane も workspace も無言", async () => {
    await fx.run("PreToolUse", { session_id: SID });
    expectSilent("未対応イベント (PreToolUse)");
  });

  test("未知イベントでは herdr を一切呼ばず exit 0", async () => {
    const r = await fx.run("BogusEvent", {});
    expect(fx.calls(), "未知イベントでは herdr を一切呼ばない").toEqual([]);
    expect(r.exitCode, "未知イベントでも exit 0").toBe(0);
  });

  test("壊れた stdin でも落ちず sid 無しで報告する", async () => {
    const r = await fx.run("UserPromptSubmit", "not json{{{");
    expect(fx.has(/^pane report-metadata w1:p1 .*--clear-token suuid/), "壊れた stdin でも sid 無しで報告する (suuid clear)").toBe(true);
    expect(r.exitCode, "壊れた stdin でも exit 0").toBe(0);
  });

  // payload の型混同: hook_event_name / session_id が dict / list でも落ちない
  test("session_id が配列でも suuid は clear で落ちない", async () => {
    const r = await fx.run("UserPromptSubmit", { session_id: ["x"], hook_event_name: {} });
    expect(fx.has(/--clear-token suuid/), "session_id が配列なら suuid を clear").toBe(true);
    expect(r.exitCode, "session_id 非文字列でも exit 0").toBe(0);
  });

  test("hook_event_name が dict でも (argv が未知イベントなら) 無言で exit 0", async () => {
    const r = await fx.run("BogusEvent", { hook_event_name: {}, session_id: SID });
    expectSilent("hook_event_name が dict");
    expect(r.exitCode, "hook_event_name 非文字列でも exit 0").toBe(0);
  });

  // argv 無しで payload の hook_event_name に倒れる経路 (手動実行)。fx.run は event を argv に置くので直接叩く
  const runNoArgv = (payload: object) => {
    fx.resetCalls();
    return run(sb, devinHookCommand("herdr"), { stdin: payload, env: fx.env() });
  };

  test("argv 無しなら payload の hook_event_name で動く", async () => {
    await runNoArgv({ session_id: SID, hook_event_name: "Stop" });
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync /), "argv 無しなら payload の hook_event_name (Stop) で報告する").toBe(true);
  });

  test("argv 無しで hook_event_name が配列なら無言で exit 0", async () => {
    const r = await runNoArgv({ session_id: SID, hook_event_name: [] });
    expect(fx.has(/^pane /), "hook_event_name が配列なら無言").toBe(false);
    expect(r.exitCode, "hook_event_name 配列でも exit 0").toBe(0);
  });

  test("空 stdin でも落ちない (sid 無し→suuid clear)", async () => {
    const r = await fx.run("UserPromptSubmit", "");
    expect(fx.has(/^pane report-metadata .*--clear-token suuid/), "空 stdin なら sid 無しで suuid を clear").toBe(true);
    expect(r.exitCode, "空 stdin でも exit 0").toBe(0);
  });
});

// ---- -p ガード: devin という名前の祖先が -p 付きなら報告しない ----
// 偽の devin (comm=devin の C の小さなバイナリ) の子で hook を走らせ、祖先の走査を実際に通す。
// 偽の devin は子の exit code を返すので、抑制の経路で hook が落ちても exit code で気づける (herdr を呼ばないだけでは気づけない)

describe("-p ガード: devin という名前の祖先が -p 付きなら報告しない", () => {
  const SYNC = /^pane report-metadata w1:p1 --source ta:devin-sync /;
  const bash = () => join(sysbin(), "bash");
  /** argv[0] を name にすり替えて bin を -p 付きで起こし、その子で hook を走らせる (comm と argv[0] がずれる) */
  const execAs = (name: string, bin: string) => [bash(), "-c", `exec -a ${name} "$0" -p "$@"`, bin];
  const upsPrefixed = (prefix: string[]) => fx.run("UserPromptSubmit", { session_id: SID }, { prefix });

  test("devin -p 配下では herdr を一切呼ばず exit 0", async () => {
    const r = await upsPrefixed([fx.fakeDevin(), "-p"]);
    expect(fx.has(/^pane /), "devin -p 配下では報告しない").toBe(false);
    expect(fx.calls(), "devin -p では herdr を一切呼ばない").toEqual([]);
    expect(r.exitCode, "devin -p 配下でも hook は exit 0").toBe(0);
  });

  test("devin (引数なし=対話相当) 配下では報告する", async () => {
    const r = await upsPrefixed([fx.fakeDevin()]);
    expect(fx.has(SYNC), "devin (引数なし) 配下では報告する").toBe(true);
    expect(r.exitCode, "devin 対話配下でも hook は exit 0").toBe(0);
  });

  // devin acp のような中間 devin を挟んでも、さらに上の devin -p を見逃さない
  // (最初の devin で打ち切る実装だと acp の argv に -p が無く報告してしまう)
  test("devin -p > devin acp > hook でも報告しない", async () => {
    const r = await upsPrefixed([fx.fakeDevin(), "-p", fx.fakeDevin(), "acp"]);
    expect(fx.has(/^pane /), "devin -p > devin acp > hook でも報告しない").toBe(false);
    expect(r.exitCode, "devin -p > acp 配下でも hook は exit 0").toBe(0);
  });

  // -p の別形: --print (裸・= 両方) / short cluster (-cp) / attached (-pxxx, -p=x)
  test.each(["--print", "--print=x", "-pfoo", "-p=x", "-cp"])("devin %s 配下では報告しない", async (arg) => {
    const r = await upsPrefixed([fx.fakeDevin(), arg]);
    expect(fx.has(/^pane /), `devin ${arg} 配下では報告しない`).toBe(false);
    expect(r.exitCode, `devin ${arg} 配下でも hook は exit 0`).toBe(0);
  });

  // --prompt-file は対話セッションの初期プロンプト供給なので抑制しない。-rp は resume "p" (r は値を取る)
  test.each(["--prompt-file", "--prompt-file=x", "-rp"])("devin %s は対話扱いで報告する", async (arg) => {
    const r = await upsPrefixed([fx.fakeDevin(), arg]);
    expect(fx.has(SYNC), `devin ${arg} は対話扱いで報告する`).toBe(true);
    expect(r.exitCode, `devin ${arg} は対話扱いで exit 0`).toBe(0);
  });

  test("'-p' が -- の後 (プロンプトの本文) なら対話扱いで報告する", async () => {
    const r = await upsPrefixed([fx.fakeDevin(), "--", "-p"]);
    expect(fx.has(SYNC), "'-p' が -- の後なら対話扱いで報告する").toBe(true);
    expect(r.exitCode, "'--' 後の -p は対話扱いで exit 0").toBe(0);
  });

  // devin かどうかは argv[0] の basename と comm のどちらでも見る (OR の両方の枝を別々に踏む)
  test("comm=devin だけで検出する (argv0 を notdevin に偽装)", async () => {
    const r = await upsPrefixed(execAs("notdevin", fx.fakeDevin()));
    expect(fx.has(/^pane /), "comm=devin だけで検出 (argv0 偽装)").toBe(false);
    expect(r.exitCode, "comm=devin 検出でも hook は exit 0").toBe(0);
  });

  test("argv0 の basename=devin だけで検出する (comm は notdevin)", async () => {
    const r = await upsPrefixed(execAs("devin", fx.fakeDevin("notdevin")));
    expect(fx.has(/^pane /), "argv0 basename=devin だけで検出 (comm 偽装)").toBe(false);
    expect(r.exitCode, "argv0=devin 検出でも hook は exit 0").toBe(0);
  });

  test("mydevin-helper は devin と見なさず報告する", async () => {
    const r = await upsPrefixed(execAs("mydevin-helper", fx.fakeDevin("notdevin")));
    expect(fx.has(SYNC), "mydevin-helper は devin と見なさず報告する").toBe(true);
    expect(r.exitCode, "mydevin-helper は報告して exit 0").toBe(0);
  });

  // devin- prefix (versioned wrapper 名) も devin と見なす
  test("devin-foo -p 配下では報告しない", async () => {
    const r = await upsPrefixed([fx.fakeDevin("devin-foo"), "-p"]);
    expect(fx.has(/^pane /), "devin-foo -p 配下では報告しない").toBe(false);
    expect(r.exitCode, "devin-foo -p 配下でも hook は exit 0").toBe(0);
  });
});

// ---- title と payload の値のサニタイズ ----

describe("title / payload の値のサニタイズ", () => {
  // ESC (Cc) と bidi override (Cf) は落ちるが ZWJ を含む emoji は残る
  test("title の ESC / bidi override は除去され、ZWJ の emoji は残る", async () => {
    const db = sb.path("sessions3.db");
    makeTitleDb(db, "evil", "bad\x1b[31mTITLE\u202eevil👨‍👩‍👧", 3600);
    await fx.run("UserPromptSubmit", { session_id: "evil" }, { env: { CHISEL_SESSION_DB: db } });
    expect(fx.has(/--title bad\[31mTITLEevil👨‍👩‍👧/), "title の ESC/bidi は除去され emoji は残る").toBe(true);
    expect(fx.lines().some((l) => l.includes(ESC)), "herdr に渡す引数に ESC が残らない").toBe(false);
  });

  // title が '-' 始まりでも herdr は値として受ける (実機確認済み)
  test("'-' 始まりの title も --title / rename に渡る", async () => {
    const db = sb.path("sessions5.db");
    makeTitleDb(db, "dash", "-fix flaky test", 600);
    await fx.run("UserPromptSubmit", { session_id: "dash" }, { env: { CHISEL_SESSION_DB: db } });
    expect(fx.has(/--display-agent devin: -fix flaky test --title -fix flaky test/), "'-' 始まり title も --title/display-agent に渡る").toBe(true);
    expect(fx.has(/^workspace rename w1 -fix flaky test$/), "'-' 始まり title で workspace rename").toBe(true);
  });

  test("payload の sid の制御文字は落として token に載せる", async () => {
    await fx.run("UserPromptSubmit", '{"session_id":"ok\\u001bsid"}');
    expect(fx.has(/--token suuid=oksid/), "sid の ESC は token に残らない").toBe(true);
    expect(fx.lines().some((l) => l.includes(ESC)), "herdr に渡す引数に ESC が残らない").toBe(false);
  });
});

describe("workspace id が無いとき", () => {
  test("HERDR_WORKSPACE_ID 空なら workspace を呼ばず、pane report は出す", async () => {
    await fx.run("UserPromptSubmit", { session_id: SID }, { env: { HERDR_WORKSPACE_ID: "" } });
    expect(fx.has(/^workspace /), "HERDR_WORKSPACE_ID 空なら workspace を呼ばない").toBe(false);
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync /), "pane report は出る").toBe(true);
  });
});

describe("sessions.db のスキーマずれ", () => {
  test("prompt_history が無く created_at が TEXT でも title は出て、turns は出ない", async () => {
    const db = sb.path("sessions4.db");
    withDb(db, (d) => {
      d.run("create table sessions(id text primary key, title text, created_at text)");
      d.run("insert into sessions values('drift','ドリフト題','not-a-number')");
    });
    const r = await fx.run("UserPromptSubmit", { session_id: "drift" }, { env: { CHISEL_SESSION_DB: db } });
    expect(fx.has(/--title ドリフト題/), "prompt_history 無しでも title は報告される").toBe(true);
    expect(fx.has(/--token turns=/), "created_at が TEXT でも落ちず turns は出ない").toBe(false);
    expect(r.exitCode).toBe(0);
  });
});

describe("DEVIN_PROJECT_DIR の形", () => {
  test("末尾 / でも repo / did は消えない", async () => {
    await fx.run("UserPromptSubmit", { session_id: SID }, { env: { DEVIN_PROJECT_DIR: `${fx.proj}/` } });
    expect(fx.has(/--token repo=cfg/), "DEVIN_PROJECT_DIR 末尾 / でも repo=cfg").toBe(true);
    expect(fx.has(new RegExp(`--token did=${DID}`)), "DEVIN_PROJECT_DIR 末尾 / でも did が出る").toBe(true);
    expect(
      fx.has(/^pane report-metadata w1:p1 --source ta:devin-rail .*--token row_git=├🐙 cfg --token row_board=/),
      "DEVIN_PROJECT_DIR 末尾 / でも row_git は repo の短縮名入り",
    ).toBe(true);
  });

  // repo が空 (cwd が /) なら repo は clear し、row_git は絵文字だけで送る (clear しない)
  test("repo が空 (/) なら repo を clear し、row_git は絵文字だけで送る", async () => {
    await fx.run("UserPromptSubmit", { session_id: SID }, { env: { DEVIN_PROJECT_DIR: "/" } });
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync .*--clear-token repo( |$)/), "repo が空なら repo を clear する").toBe(true);
    expect(
      fx.has(/^pane report-metadata w1:p1 --source ta:devin-rail .*--token row_git=├🐙 --token row_board=/),
      "repo が空でも row_git は絵文字だけで送る (末尾に空白を付けない)",
    ).toBe(true);
    expect(fx.has(/--clear-token row_git/), "repo が空でも row_git は clear しない").toBe(false);
  });

  test("DEVIN_PROJECT_DIR 未設定は cwd に倒れて落ちない", async () => {
    const r = await fx.run("UserPromptSubmit", { session_id: SID }, { env: { DEVIN_PROJECT_DIR: undefined } });
    expect(r.exitCode, "DEVIN_PROJECT_DIR 未設定 (cwd fallback) でも exit 0").toBe(0);
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync /), "cwd fallback でも pane report は出る").toBe(true);
  });
});

// ---- sessions.db のインフラ失敗は db 由来の値だけ維持 (部分報告) ----

describe("sessions.db のインフラ失敗", () => {
  const noSuchDb = () => sb.path("no-such.db");
  const notADb = () => sb.write("notadb", "this is not sqlite\n");
  const TITLE_TOUCH = /--title|--display-agent|--clear-title|--clear-display-agent/;
  const SNAME_TURNS = /--token sname|--token turns|--clear-token sname|--clear-token turns/;
  const NAV = /--title app-compose#56 🔀#42 📋 Side Work\/app-compose #56 テストタスク テストPRタイトル/;
  const attachTask = () =>
    fx.kaneoAttach(SID, {
      taskId: "t1",
      number: 56,
      title: "テストタスク",
      projectId: "p1",
      projectName: "app-compose",
      projectSlug: "app-compose",
      workspaceId: "w",
      workspaceName: "Side Work",
    });

  // notadb = ファイルはあるが sqlite でない → 一時障害扱い → title / sname / turns は clear も set もせず前回値を維持。
  // db 不要の repo / branch / suuid 等と workspace token は更新する (全部止めると files backend で何も出ない)
  test("一時障害 (sqlite でないファイル): db 由来の値は触らず、他は送る", async () => {
    const r = await fx.run("UserPromptSubmit", { session_id: SID }, { env: { CHISEL_SESSION_DB: notADb() } });
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync /), "db 失敗 (notadb) でも pane report は出る").toBe(true);
    expect(fx.has(/--token repo=cfg .*--token suuid=sid1/), "db 失敗 (notadb) で suuid/repo は送る").toBe(true);
    expect(fx.paneHas(/--token prompt_at=[0-9]{10}( |$)/), "db 失敗 (notadb) でも prompt_at は pane report に送る").toBe(true);
    expect(fx.has(TITLE_TOUCH), "db 失敗 (notadb) で title/display-agent は触らない").toBe(false);
    expect(fx.has(SNAME_TURNS), "db 失敗 (notadb) で sname/turns token は触らない").toBe(false);
    expect(fx.has(/--token row_name=/), "db 失敗 (notadb) で row_name は送らない (sname を前回値のままにするため、食い違う値を送らない)").toBe(false);
    expect(
      fx.has(
        /^pane report-metadata w1:p1 --source ta:devin-rail .*--token row_agent=├💻 devin --token row_git=├🐙 cfg --token row_board=├🧩( [^-]*)? --token row_task=├📋( [^-]*)? --token row_uuid=├🆔 sid1 --token row_pr=└🔀( [^-]*)? --token mid=├ --token last=└$/,
      ),
      "db 失敗 (notadb) でも row_name 以外の row_* と mid / last は送る",
    ).toBe(true);
    expect(fx.has(/^workspace report-metadata w1 /), "db 失敗 (notadb) でも workspace report は出る").toBe(true);
    expect(fx.has(/^workspace rename/), "db 失敗 (notadb) で workspace rename は呼ばない").toBe(false);
    expect(r.exitCode, "db 失敗 (notadb) でも exit 0").toBe(0);
  });

  // no-such.db = db ファイル自体が無い → 永続的欠落扱い → task / pr 由来の navigator title は更新し display-agent は clear する
  // (ここでは gh 失敗・task 無しで nav 空なので --clear-title)。sname / turns は db 由来なので触らない
  test("db ファイルが無い (永続的欠落): nav が空なら --clear-title、display-agent は clear", async () => {
    const r = await fx.run("UserPromptSubmit", { session_id: SID }, { env: { CHISEL_SESSION_DB: noSuchDb() } });
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync /), "db 不在でも pane report は出る").toBe(true);
    expect(fx.has(/--token repo=cfg .*--token suuid=sid1/), "db 不在で suuid/repo は送る").toBe(true);
    expect(fx.has(/--clear-title/), "db 不在では nav が空なので --clear-title").toBe(true);
    expect(fx.has(/--title /), "db 不在で --title は出ない").toBe(false);
    expect(fx.has(/--clear-display-agent/), "db 不在で display-agent は clear (session title 抜き)").toBe(true);
    expect(fx.has(/--display-agent /), "db 不在で display-agent は set しない").toBe(false);
    expect(fx.has(SNAME_TURNS), "db 不在で sname/turns token は触らない").toBe(false);
    expect(
      fx.has(/^pane report-metadata w1:p1 --source ta:devin-rail .*--token row_task=├📋( [^-]*)? --token row_name=├📝 --token row_uuid=/),
      "db がずっと無いときは row_name を絵文字だけで送る (名前が来ないので、送らないと名前の行に絵文字も出ない)",
    ).toBe(true);
    expect(fx.has(/^workspace report-metadata w1 /), "db 不在でも workspace report は出る").toBe(true);
    expect(fx.has(/^workspace rename/), "db 不在で workspace rename は呼ばない").toBe(false);
    expect(r.exitCode, "db 不在でも exit 0").toBe(0);
  });

  // 一時的な db 障害 (files backend ではない) では --title / --clear-title を触らない。task / pr が取れていても、
  // session 名抜きの title に退行→復帰する flicker を避ける
  test("一時障害では task / pr が取れていても title / display-agent を触らない (flicker 防止)", async () => {
    fx.gh.mode("pr");
    attachTask();
    await fx.run("UserPromptSubmit", { session_id: SID }, { env: { CHISEL_SESSION_DB: notADb() } });
    expect(fx.has(TITLE_TOUCH), "一時 db 障害 (notadb) では title/display-agent は触らない (flicker 防止)").toBe(false);
  });

  // db ファイル自体が無いのは永続的欠落 — DEVIN_SESSION_STORE を付けなくても
  // (config.json の session_store など env に出ない切替でも) nav title を更新する
  test("db ファイルが無ければ navigator title は task / pr で更新する", async () => {
    fx.gh.mode("pr");
    attachTask();
    await fx.run("UserPromptSubmit", { session_id: SID }, { env: { CHISEL_SESSION_DB: noSuchDb() } });
    expect(fx.has(NAV), "db ファイル不在でも navigator title は task/pr で更新").toBe(true);
    expect(fx.has(/--clear-display-agent/), "db ファイル不在で display-agent は clear").toBe(true);
    expect(fx.has(/--display-agent /), "db ファイル不在で display-agent は set しない").toBe(false);
  });

  // files backend (DEVIN_SESSION_STORE=files → info が永続的に None) でも同じく task / pr 由来の navigator title を更新する。
  // でないと title が永遠に出ず、detach 後も古い task / PR 入りの title が残る
  test("files backend でも navigator title は task / pr で更新し、無くなれば --clear-title", async () => {
    const env = { CHISEL_SESSION_DB: noSuchDb(), DEVIN_SESSION_STORE: "files" };
    fx.gh.mode("pr");
    attachTask();
    await fx.run("UserPromptSubmit", { session_id: SID }, { env });
    expect(fx.has(NAV), "files backend でも navigator title は task/pr で更新").toBe(true);
    expect(fx.has(/--clear-display-agent/), "files backend で display-agent は clear").toBe(true);
    expect(fx.has(/--display-agent /), "files backend で display-agent は set しない").toBe(false);

    // task detach + PR 無し → nav が空なので --clear-title (古い title を残さない)
    fx.gh.mode("none");
    fx.kaneoAttach(SID, null);
    await fx.run("UserPromptSubmit", { session_id: SID }, { env });
    expect(fx.has(/--clear-title/), "files backend で task/PR が無くなれば --clear-title").toBe(true);
    expect(fx.has(/--title /), "files backend の clear-title で --title は出ない").toBe(false);
  });

  // sid 無しは「データ無し」= {} なので通常の clear 経路で報告が出る
  test("sid 無しなら db 不在でも報告は出る (suuid clear)", async () => {
    await fx.run("UserPromptSubmit", {}, { env: { CHISEL_SESSION_DB: noSuchDb() } });
    expect(fx.has(/--clear-token suuid/), "sid 無しなら db 不在でも報告は出る (suuid clear)").toBe(true);
  });
});

describe("sessions.db の置き場の引き方", () => {
  test("CHISEL_SESSION_DB が無ければ $XDG_DATA_HOME/devin/cli/sessions.db を見る", async () => {
    mkdirSync(sb.path("xdg", "devin", "cli"), { recursive: true });
    copyFileSync(fx.db, sb.path("xdg", "devin", "cli", "sessions.db"));
    const r = await fx.run("UserPromptSubmit", { session_id: SID }, { env: { CHISEL_SESSION_DB: undefined, XDG_DATA_HOME: sb.path("xdg") } });
    expect(fx.has(/--title テストタイトル/), "XDG_DATA_HOME 配下の sessions.db から title を引く").toBe(true);
    expect(r.exitCode, "XDG_DATA_HOME fallback でも exit 0").toBe(0);
  });

  // DEVIN_SESSIONS_DIR は session store の root (実測: <dir>/cli/sessions.db に作られる。devin 3000.12.x)
  test("DEVIN_SESSIONS_DIR は <dir>/cli/sessions.db を見る", async () => {
    mkdirSync(sb.path("dsdir", "cli"), { recursive: true });
    copyFileSync(fx.db, sb.path("dsdir", "cli", "sessions.db"));
    const r = await fx.run(
      "UserPromptSubmit",
      { session_id: SID },
      { env: { CHISEL_SESSION_DB: undefined, XDG_DATA_HOME: undefined, DEVIN_SESSIONS_DIR: sb.path("dsdir") } },
    );
    expect(fx.has(/--title テストタイトル/), "DEVIN_SESSIONS_DIR/cli/sessions.db から title を引く").toBe(true);
    expect(r.exitCode, "DEVIN_SESSIONS_DIR でも exit 0").toBe(0);
  });
});

// ---- turns の ⏱ (経過時間) の境界 ----
// bash は module を import して fmt_elapsed を直接呼んでいた。ここは sessions.db の created_at を「今 - 秒数」にして、
// turns の token の ⏱ 部分を外から見る。hook が created_at を読むまでに数百 ms かかるので、経過は秒数より少し長くなる。
// bash の 59 秒 / 3599 秒は、その遅れで次の分に繰り上がり得るので 55 秒 / 3590 秒にした (境界の下側は、遅れで崩れない)

describe("turns の ⏱ (経過時間の表し方)", () => {
  test.each([
    [-5, ""],
    [0, ""],
    [30, ""],
    [55, ""],
    [60, "1m"],
    [61, "1m"],
    [3590, "59m"],
    [3600, "1h0m"],
    [3661, "1h1m"],
    [7200, "2h0m"],
    [86400, "1d0h0m"],
    [90061, "1d1h1m"],
    [172800, "2d0h0m"],
  ] as const)("%i 秒前に始まった session の ⏱ は '%s' (1 分未満は ⏱ を付けない)", async (age, want) => {
    const db = sb.path("elapsed.db");
    withDb(db, (d) => {
      d.run("create table sessions(id text primary key, title text, created_at integer, last_activity_at integer)");
      d.run("create table prompt_history(id integer primary key autoincrement, content text, session_id text, is_shell integer)");
      const now = Math.floor(Date.now() / 1000);
      d.run("insert into sessions values('el','経過',?,?)", [now - age, now]);
      d.run("insert into prompt_history(content, session_id, is_shell) values('P','el',0)");
    });
    await fx.run("UserPromptSubmit", { session_id: "el" }, { env: { CHISEL_SESSION_DB: db } });
    const turns = fx.reports({ scope: "pane", source: "ta:devin-sync" }).map((c) => tokenOf(c, "turns"));
    expect(turns, `${age} 秒前`).toEqual([want === "" ? "💬1" : `💬1 ⏱${want}`]);
  });
});

// ---- 止まった理由: Stop で Claude Code と同じ判定 (hook-scripts/stop-continuation-guard.py) を呼ぶ ----
// 偽の判断モデルは手元のモデル (DECIDER_LOCAL_URL) として置く。free / jev は閉じたポートに向ける
// 理由は ~/.local/state/devin/session-stopped/<sid> に残る (改行なしの値)

const ANSWER = "ANSWER-TEXT-55 です";
const stop = (sid: string, text: string, env: Record<string, string | undefined> = decider.env()) =>
  fx.run("Stop", stopPayload(sid, text), { env });
const stopped = (sid: string) => fx.readState("session-stopped", sid);
/** 問いの state (1 本目) */
const state0 = () => decider.requests[0]?.state ?? "";

/**
 * 印がモデルの答え (と判断待ちの見出し) で決まったこと: 問いは 1 本で、判定の失敗の行が無い。決められない停止の印も 🤔 なので、
 * 🤔 を期待するテストは印だけではモデルの答えで決まったかを見分けられない
 */
function expectJudged(r: RunResult) {
  expect(decider.count(), "問いは 1 本").toBe(1);
  expect(r.stderr, "判定は失敗していない").not.toContain("judge_stop:");
}

describe("止まった理由: Stop の判定", () => {
  test.each([
    ["waiting_user", "user", "1"],
    ["unexpected", "unexp", "2"],
    ["none", "reported", "4"],
    ["waiting_other", "external", "5"],
  ] as const)("Stop + %s は活動の枠 %s、st=%s", async (choice, key, st) => {
    decider.mode = choice;
    const r = await stop(SID, ANSWER);
    expect(r.exitCode, `Stop + ${choice}: exit 0`).toBe(0);
    expectFlags(key, `Stop + ${choice}: 活動の枠`);
    expect(fx.paneHas(new RegExp(`--token st=${st}( |$)`)), `Stop + ${choice}: st=${st}`).toBe(true);
    expectJudged(r);
  });

  test("問いは status の choice 1 つで、選択肢は 4 つ", async () => {
    await stop(SID, ANSWER);
    expect(decider.requests[0]?.questions).toEqual({
      status: {
        type: "choice",
        instructions: expect.stringContaining("why this session is stopped"),
        criteria: {
          waiting_other: expect.stringMatching(/\S/),
          waiting_user: expect.stringMatching(/\S/),
          unexpected: expect.stringMatching(/\S/),
          none: expect.stringMatching(/\S/),
        },
      },
    });
  });

  // Devin が開いたまま書いている WAL の db では、新しい行は checkpoint まで -wal にだけある
  test("sessions.db が WAL で、最新の入力が -wal にだけあっても、それを読む", async () => {
    const writer = new Database(fx.db);
    try {
      writer.run("pragma journal_mode=wal");
      writer.run("pragma wal_autocheckpoint=0");
      writer.run("insert into prompt_history(content, session_id, is_shell) values('PROMPT-IN-WAL','sid1',0)");
      expect(readFileSync(fx.db).includes("PROMPT-IN-WAL"), "前提: 本体の file には無い").toBe(false);
      expect(readFileSync(`${fx.db}-wal`).includes("PROMPT-IN-WAL"), "前提: -wal にある").toBe(true);
      await stop(SID, ANSWER);
      expect(state0()).toStartWith("USER PROMPT:\nPROMPT-IN-WAL\n");
      expect(fx.has(/--token turns=💬3( |$)/), "turns も -wal の行まで数える").toBe(true);
    } finally {
      writer.close();
    }
  });

  // 問いに渡すのは、この session の最後の人の入力 (shell 入力と他 session を除く) と payload の最後の応答
  test("問いの state は最後の人の入力と最後の応答だけを持ち、手元のモデルに鍵は付けない", async () => {
    decider.mode = "none";
    await stop(SID, ANSWER);
    const s = state0();
    expect(s.includes("PROMPT-MID-7") && s.includes(ANSWER), `最後の人の入力 (PROMPT-MID-7) と最後の応答を持つ: ${s}`).toBe(true);
    for (const x of ["PROMPT-OLD", "SHELL-LAST", "PROMPT-OTHER"]) expect(s.includes(x), `${x} は渡さない`).toBe(false);
    expect(decider.requests[0]?.auth).toBeNull();
    const n = fx.reports({ scope: "pane", source: "ta:devin-sync" }).reduce((a, c) => a + tokenCount(c), 0);
    expect(n >= 1 && n <= 16, `止まった理由を出しても pane report の token set+clear は 16 個以内 (実際 ${n})`).toBe(true);
  });

  // 相手待ち / 報告済みでも、判断待ちの見出しに中身があれば あなた待ち に寄せる。予期せぬ停止は寄せない
  const PENDING = "作業を終えました\n\n## 判断待ち\n\n- D-01 どちらにするか";
  test.each(["waiting_other", "none"])("Stop + %s + 判断待ちの見出し: 🤔、st=1", async (choice) => {
    decider.mode = choice;
    const r = await stop(SID, PENDING);
    expectFlags("user", `Stop + ${choice} + 判断待ちの見出し: 🤔`);
    expect(fx.paneHas(/--token st=1( |$)/), `Stop + ${choice} + 判断待ちの見出し: st=1`).toBe(true);
    expectJudged(r);
  });

  test("Stop + unexpected + 判断待ちの見出し: 🚨 のまま", async () => {
    decider.mode = "unexpected";
    await stop(SID, PENDING);
    expectFlags("unexp", "Stop + unexpected + 判断待ちの見出し: 🚨 のまま");
  });

  // 応答の前後の空白は落としてから判定する (先頭行の見出しが字下げに見えないように)
  test("先頭に空白のある応答の判断待ちの見出し: 🤔", async () => {
    decider.mode = "none";
    const r = await stop(SID, "  ## 判断待ち\n\n- D-01 どちらにするか\n");
    expectFlags("user", "先頭に空白のある応答の判断待ちの見出し: 🤔");
    expectJudged(r);
  });

  // 最終文があって理由を決められない停止は 🤔 (st=1)
  bunOnly("DECIDER_LOCAL_URL が無い: 問いを送らず 🤔、st=1", async () => {
    await stop(SID, ANSWER, { ...decider.env(), DECIDER_LOCAL_URL: undefined });
    expectFlags("user", "DECIDER_LOCAL_URL が無い: 🤔");
    expect(fx.paneHas(/--token st=1( |$)/), "DECIDER_LOCAL_URL が無い: st=1").toBe(true);
    expect(decider.count()).toBe(0);
    expect(stopped(SID)).toBe("user");
  });

  bunOnly("鍵があり手元のモデルが失敗しても外の provider には聞かない。手元への問いは 1 回だけ", async () => {
    const external = new FakeDecider();
    try {
      const env = { ...decider.env(), DECIDER_FREE_URL: external.url, DECIDER_JEV_URL: external.url, OPENROUTER_API_KEY: "k-test" };
      decider.mode = "500";
      await stop(SID, ANSWER, env);
      expectFlags("user", "手元が 500: 🤔");
      expect([decider.count(), external.count()]).toEqual([1, 0]);
      await stop(SID, ANSWER, { ...env, DECIDER_LOCAL_URL: "http://127.0.0.1:1/" });
      expectFlags("user", "手元が落ちている: 🤔");
      expect([decider.count(), external.count()]).toEqual([1, 0]);
    } finally {
      external.stop();
    }
  });

  test("応答の長い英数字の連続 (パス) は [long] に伏せて送り、判定する", async () => {
    await stop(SID, "see /root/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOP/x");
    expectFlags("external", "応答に長い英数字の連続 (パス): 判定する (✋)");
    expect(decider.count(), "応答に長い英数字の連続 (パス): 問いを送る").toBe(1);
    expect(state0().includes("[long]") && !state0().includes("abcdefghijklmnopqrstuvwxyz0123456789"), "応答の長い英数字の連続は [long] に伏せて送る").toBe(
      true,
    );
  });

  test("最後の応答が空: 問いを送らず ❔", async () => {
    await stop(SID, "");
    expectFlags("unk", "最後の応答が空: ❔");
    expect(decider.count(), "最後の応答が空: 問いを送らない").toBe(0);
  });

  bunOnly.each([
    ["明示的な秘密の形", "API_KEY=abc123 を設定しました"],
    ["5 万字を越える本文", `${"a ".repeat(25_000)}ANSWER-TAIL-9`],
  ])("応答に%sがあっても手元のモデルに送って分類する", async (what, text) => {
    decider.mode = "waiting_other";
    await stop(SID, text);
    expectFlags("external", `${what}: ✋`);
    expect(decider.count()).toBe(1);
    expect(state0()).toEndWith(text.slice(-20));
  });

  // CLAUDE_STOP_GUARD_DISABLE=1 は claude の Stop hook と同じく問いを止める (1 以外では止めない)
  test("CLAUDE_STOP_GUARD_DISABLE=1 は問いを止めて ❔、=0 では判定する", async () => {
    await stop(SID, ANSWER, { ...decider.env(), CLAUDE_STOP_GUARD_DISABLE: "1" });
    expectFlags("unk", "CLAUDE_STOP_GUARD_DISABLE=1: ❔");
    expect(decider.count(), "CLAUDE_STOP_GUARD_DISABLE=1: 問いを送らない").toBe(0);
    await stop(SID, ANSWER, { ...decider.env(), CLAUDE_STOP_GUARD_DISABLE: "0" });
    expectFlags("external", "CLAUDE_STOP_GUARD_DISABLE=0: 判定する (✋)");
  });

  // session_id の無い Stop は理由を残せないので、問いも送らない
  test("session_id が無い Stop: 問いを送らず ❔ で pane report は出す", async () => {
    const r = await fx.run("Stop", { hook_event_name: "Stop", last_assistant_message: ANSWER }, { env: decider.env() });
    expect(r.exitCode, "session_id が無い Stop: exit 0").toBe(0);
    expect(decider.count(), "session_id が無い Stop: 問いを送らない").toBe(0);
    expectFlags("unk", "session_id が無い Stop: ❔ で pane report は出す");
  });

  test("payload に最後の応答が無い: 問いを送らず ❔", async () => {
    await fx.run("Stop", { session_id: SID, hook_event_name: "Stop" }, { env: decider.env() });
    expectFlags("unk", "payload に最後の応答が無い: ❔");
    expect(decider.count(), "payload に最後の応答が無い: 問いを送らない").toBe(0);
  });

  test("最後の応答が文字列でない: 問いを送らず ❔ で exit 0", async () => {
    const r = await fx.run("Stop", { session_id: SID, last_assistant_message: ["not", "a", "string"] }, { env: decider.env() });
    expect(r.exitCode, "最後の応答が文字列でない: exit 0").toBe(0);
    expectFlags("unk", "最後の応答が文字列でない: ❔");
    expect(decider.count(), "最後の応答が文字列でない: 問いを送らない").toBe(0);
  });

  bunOnly.each([
    ["判断モデルが 500", "500", "HTTPError 500"],
    ["判断モデルが知らない選択肢を返す", "bogus_choice", "bad-answer"],
  ])("%s: 問いは送っていて 🤔、ログに理由を残す", async (what, mode, reason) => {
    decider.mode = mode;
    const r = await stop(SID, ANSWER);
    expect(r.exitCode, `${what}: exit 0`).toBe(0);
    expect(r.stderr).toContain(`devin-herdr: judge_stop: NoAnswer: ${reason}\n`);
    expectFlags("user", `${what}: 🤔`);
    expect(decider.count(), `${what}: 問いは送っている`).toBe(1);
    expect(stopped(SID)).toBe("user");
  });

  bunOnly("人の入力に token= があっても手元のモデルに送って分類する", async () => {
    decider.mode = "waiting_other";
    withDb(fx.db, (d) => {
      d.run("insert into sessions values('sid-sec','秘密',1,1)");
      d.run("insert into prompt_history(content, session_id, is_shell) values('curl -H x token=abc123 を叩いて','sid-sec',0)");
    });
    await stop("sid-sec", ANSWER);
    expectFlags("external", "人の入力に token=: ✋");
    expect(decider.count()).toBe(1);
    expect(state0()).toStartWith("USER PROMPT:\ncurl -H x token=abc123 を叩いて\n");
  });

  // 人の入力の長い英数字の連続 (パスなど) は伏せてから送る
  test("人の入力の長い英数字の連続は [long] に伏せて送り、判定はする", async () => {
    withDb(fx.db, (d) => {
      d.run("insert into sessions values('sid-long','長い',1,1)");
      d.run(
        "insert into prompt_history(content, session_id, is_shell) values('LONGHEAD /x/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOP を見て','sid-long',0)",
      );
    });
    await stop("sid-long", ANSWER);
    expectFlags("external", "人の入力に長い英数字の連続: 判定はする (✋)");
    const s = state0();
    expect(/LONGHEAD[\s\S]*\[long\]/.test(s) && !s.includes("abcdefghijklmnopqrstuvwxyz0123456789"), `人の入力の長い英数字の連続は [long] に伏せて送る: ${s}`).toBe(true);
  });

  // 入力が取れない停止は判定しない (入力なしの判定は外れが多い)。db が無い / この session の入力が無い / 入力が空白だけ
  bunOnly("db が無い: 問いを送らず 🤔", async () => {
    await stop(SID, ANSWER, { ...decider.env(), CHISEL_SESSION_DB: sb.path("no-such.db") });
    expectFlags("user", "db が無い: 🤔");
    expect(decider.count(), "db が無い: 問いを送らない").toBe(0);
  });

  bunOnly.each([
    ["この session に人の入力が無い (shell だけ)", "sid-noprompt", "SHELL-ONLY", 1],
    ["人の入力が空白だけ", "sid-blank", "   ", 0],
  ] as const)("%s: 問いを送らず 🤔", async (what, sid, content, isShell) => {
    withDb(fx.db, (d) => {
      d.run("insert into sessions values(?,?,1,1)", [sid, what]);
      d.run("insert into prompt_history(content, session_id, is_shell) values(?,?,?)", [content, sid, isShell]);
    });
    await stop(sid, ANSWER);
    expectFlags("user", `${what}: 🤔`);
    expect(decider.count(), `${what}: 問いを送らない`).toBe(0);
  });

  // done の session も Stop で理由を判定し、活動の枠に出す (スコープの 🏁 は活動に勝たない)。
  // st は user / unexpected が活動の数字、reported / external は 7 に沈む
  test.each([
    ["waiting_user", "userdone", "1"],
    ["unexpected", "unexpdone", "2"],
    ["none", "reporteddone", "7"],
    ["waiting_other", "externaldone", "7"],
  ] as const)("done + Stop + %s: 活動は理由 (%s)、スコープは 🏁、st=%s", async (choice, key, st) => {
    decider.mode = choice;
    fx.setState("session-done", SID, "");
    const r = await stop(SID, ANSWER);
    expectFlags(key, `done + Stop + ${choice}: 活動は理由、スコープは 🏁`);
    expect(fx.paneHas(new RegExp(`--token st=${st}( |$)`)), `done + Stop + ${choice}: st=${st}`).toBe(true);
    expectJudged(r);
  });

  test("UserPromptSubmit は判定しない (🏃 を出し、問いを送らない)", async () => {
    await fx.run("UserPromptSubmit", ssPayload("sid1"), { env: decider.env() });
    expectFlags("work", "UserPromptSubmit は判定せず 🏃");
    expect(decider.count(), "UserPromptSubmit は問いを送らない").toBe(0);
  });
});

describe("止まった理由: 判断モデルや db が遅いとき", () => {
  // 判定を待つ Stop の間に次の入力が来ても、last_active のファイルは新しい方が残る。
  // Stop が判定に入ったこと (偽の判断モデルが問いを受けた) を見てから、ファイルが Stop の値で書かれているかと、上書きが残るかを見る
  test(
    "判定を待つ Stop の間に書かれた新しい last_active を、Stop は上書きしない",
    async () => {
      decider.mode = "slow";
      const utc = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
      const before = utc();
      let finished = false;
      const p = stop(SID, ANSWER).then((r) => {
        finished = true;
        return r;
      });
      expect(await waitFor(() => decider.count() >= 1, 5000), "判定の待ちに入った Stop が偽の判断モデルに問いを送っている").toBe(true);
      const mid = (fx.readState("last-active", SID) ?? "").trim();
      const after = utc();
      expect(mid !== "" && mid >= before && mid <= after, `Stop は判定を待つ前に last_active を保持する ('${mid}')`).toBe(true);
      fx.setState("last-active", SID, "2099-01-02T03:04:05Z\n");
      expect(finished, "上書きした時点で Stop はまだ判定を待っている").toBe(false);
      await p;
      expect((fx.readState("last-active", SID) ?? "").trim(), "判定の間に書かれた新しい last_active を Stop が上書きしない").toBe("2099-01-02T03:04:05Z");
      const sent = fx.lines().map((l) => /^pane report-metadata .*--token last_active=([^ ]*)/.exec(l)?.[1]).filter((v) => v !== undefined);
      expect(sent, "判定を待った Stop が送るのは hook の開始時刻").toEqual([mid]);
      const la = fx.reports({ scope: "pane", source: "ta:devin-last-active" });
      const sync = fx.reports({ scope: "pane", source: "ta:devin-sync" });
      expect(la.length, "last_active の report は 1 本").toBe(1);
      expect(la[0]?.seq, "判定を待った Stop の last_active の seq は表示の report と同じ").toBe(sync[0]?.seq as bigint);
    },
    LONG,
  );

  // 判断モデルが遅くても、問いは hook の持ち時間 (8 秒から pane report の取り分を残した時刻) で切れて 🤔 で報告する
  bunOnly(
    "判断モデルが遅い: hook の持ち時間で待ちを切り、🤔 で 1 本だけ報告する",
    async () => {
      decider.mode = "slow";
      const r = await stop(SID, ANSWER);
      expectFlags("user", "判断モデルが遅い: 最初の report は 🤔", "first");
      expect(fx.flagsValues().length, "判断モデルが遅い: Stop は 1 本だけ報告する").toBe(1);
      expect(decider.count(), "判断モデルが遅い: 問いは送っている").toBe(1);
      expect(r.durationMs > 4500 && r.durationMs < 8000, `持ち時間の中で切る (${Math.round(r.durationMs)}ms。偽の判断モデルが答えるのは 10 秒後)`).toBe(true);
    },
    LONG,
  );

  bunOnly(
    "4 秒かかる答えは受けて印を立てる",
    async () => {
      decider.mode = "waiting_other@4000";
      await stop(SID, ANSWER);
      expectFlags("external", "4 秒かかる答え: ✋");
    },
    LONG,
  );

  // db の lock 待ちで持ち時間を 2 秒使った後の Stop は、問いを送らずに 🤔 で pane report を出す
  // (残り 6 秒弱は、入力の読み込み 1 秒 + 問いに要る最低 3 秒 + pane report の取り分 2.5 秒 = 6.5 秒に足りない。
  // 2 秒にしているのは、3 つのどれを式から外しても問いが飛んで落ちるようにするため)
  bunOnly(
    "db の lock で持ち時間を 2 秒使った後の Stop は問いを送らず 🤔 で報告する",
    async () => {
      const lock = lockDb(fx.db, 2200);
      const r = await stop(SID, ANSWER);
      await lock.released;
      expect(r.exitCode, "db の lock で持ち時間を使った後: exit 0").toBe(0);
      expect(decider.count(), "db の lock で持ち時間を使った後: 問いを送らない").toBe(0);
      expectFlags("user", "db の lock で持ち時間を使った後: 🤔 で pane report は出す");
      expect(fx.paneHas(/--token sname=テストタイトル/), "db の lock で持ち時間を使った後: sname も出る (lock が外れてから読めている)").toBe(true);
    },
    LONG,
  );

  // 人の入力を引く読み込みは lock を 1 秒までしか待たない (待ち切ると pane report の持ち時間が残らない)。
  // 外からは「hook の最初の db の読みが済んだ後に lock が掛かる」状況を作れないので、module の関数を直接呼ぶ
  shellOnly(
    "lock 中の人の入力の読み (_last_prompt) は約 1 秒で空を返す",
    async () => {
      const lock = lockDb(fx.db, 3000);
      const py = String.raw`import importlib.machinery, importlib.util, sys, time
loader = importlib.machinery.SourceFileLoader("dh", sys.argv[1])
spec = importlib.util.spec_from_loader("dh", loader)
dh = importlib.util.module_from_spec(spec); loader.exec_module(dh)
dh._DEADLINE[0] = time.monotonic() + 8.0
t0 = time.monotonic()
got = dh._last_prompt("sid1")
el = time.monotonic() - t0
print(f"{got!r} {el:.2f}")
sys.exit(0 if got == "" and 0.5 < el < 1.7 else 1)`;
      const r = await run(sb, ["python3", "-c", py, devinHookPath("herdr")], { env: fx.env() });
      await lock.released;
      expect(r.exitCode, `lock 中の _last_prompt は約 1 秒で空を返す (${r.stdout.trim()} ${r.stderr.trim()})`).toBe(0);
    },
    LONG,
  );
});

// ---- 判定した理由の持ち越し: SessionStart (resume) が同じ印を送り直す ----

describe("判定した理由の持ち越し (Stop → SessionEnd → SessionStart)", () => {
  const ss = (sid = SID) => fx.run("SessionStart", { session_id: sid, hook_event_name: "SessionStart" }, { env: decider.env() });

  test("Stop の理由は session ごとに残り、resume で同じ印が戻る。問いは送り直さない", async () => {
    decider.mode = "waiting_other";
    await stop(SID, ANSWER);
    expect(stopped(SID), "Stop は理由を session-stopped/<sid> に書く").toBe("external");
    await ss();
    expectFlags("external", "Stop の後の SessionStart: 同じ ✋");
    expect(fx.paneHas(/--token st=5( |$)/), "Stop の後の SessionStart: st=5").toBe(true);
    expect(decider.count(), "SessionStart は問いを送らない").toBe(1);
    // 実際の resume の順 (Stop → SessionEnd → SessionStart) でも、SessionEnd は理由を消さず、同じ印が戻る
    await fx.run("SessionEnd", { session_id: SID, hook_event_name: "SessionEnd" }, { env: decider.env() });
    expectFlags("empty", "Stop の後の SessionEnd: flags は空");
    await ss();
    expectFlags("external", "Stop → SessionEnd → SessionStart: ✋ が戻る");
    expect(decider.count(), "resume でも問いは送り直さない").toBe(1);
    // 別の session の理由は効かない
    await ss("sid-sec");
    expectFlags("unk", "別 session の理由は効かない (❔)");
  });

  // done が後から立てば 🏁 が勝つ。done でも、あなた待ち / 予期せぬ停止は沈めない (st は活動の数字)。報告済み / 相手待ちは沈める
  test.each([
    ["external", "externaldone", "7"],
    ["user", "userdone", "1"],
    ["unexpected", "unexpdone", "2"],
    ["reported", "reporteddone", "7"],
  ] as const)("理由 %s + done: 活動はそのまま (%s)、スコープは 🏁、st=%s", async (reason, key, st) => {
    fx.setState("session-stopped", SID, reason);
    fx.setState("session-done", SID, "");
    await ss();
    expectFlags(key, `理由 ${reason} + done: 活動はそのまま、スコープは 🏁`);
    expect(fx.paneHas(new RegExp(`--token st=${st}( |$)`)), `理由 ${reason} + done: st=${st}`).toBe(true);
  });

  // 入力で作業に戻ると理由は消える。その後 Stop が判定しないまま resume したら ❔
  test("UserPromptSubmit は残った理由を消し、その後の SessionStart は ❔", async () => {
    fx.setState("session-stopped", SID, "external");
    await fx.run("UserPromptSubmit", { session_id: SID }, { env: decider.env() });
    expectFlags("work", "理由があっても UserPromptSubmit は 🏃");
    expect(stopped(SID), "UserPromptSubmit は残った理由を消す").toBeNull();
    await ss();
    expectFlags("unk", "UserPromptSubmit の後の SessionStart: ❔");
  });

  test("判定できなかった Stop は前の停止の理由を残さない", async () => {
    await stop(SID, ANSWER);
    expect(stopped(SID), "(前提) 判定した Stop は理由を書く").toBe("external");
    await stop(SID, "");
    expect(stopped(SID), "判定できなかった Stop は理由ファイルを残さない").toBeNull();
    await ss();
    expectFlags("unk", "判定できなかった Stop の後の SessionStart: 前の ✋ を残さず ❔");
  });

  test("理由ファイルが知らない値 / working なら ❔ (st=3)", async () => {
    fx.setState("session-stopped", SID, "garbage\n");
    await ss();
    expectFlags("unk", "理由ファイルが知らない値: ❔");
    expect(fx.paneHas(/--token st=3( |$)/), "理由ファイルが知らない値: st=3").toBe(true);
    // working は理由ファイルに書ける値ではない (🏃 は UserPromptSubmit だけ)
    fx.setState("session-stopped", SID, "working");
    await ss();
    expectFlags("unk", "理由ファイルが working: ❔");
  });

  test("SessionEnd は理由があっても flags を空に戻す", async () => {
    fx.setState("session-stopped", SID, "user");
    await fx.run("SessionEnd", { session_id: SID, hook_event_name: "SessionEnd" }, { env: decider.env() });
    expectFlags("empty", "SessionEnd は理由があっても flags を空に戻す");
  });
});

// ---- SessionStart の判定し直し: 理由が残っていない session を sessions.db の最後の assistant の本文で判定する ----
// 判定は切り離した子が行い、hook は ❔ のまま先に報告する。子が終わるのは、箱の HOME を持つプロセスが居なくなることで待つ

describe("SessionStart の判定し直し", () => {
  beforeEach(() => addRejudgeSessions(fx.db));

  /** SessionStart を走らせ、切り離された子が終わるまで待つ (bash の run_ssw) */
  async function ssWait(sid: string, opts: { source?: unknown; env?: Record<string, string | undefined> } = {}) {
    const payload = "source" in opts ? ssPayload(sid, opts.source) : ssPayload(sid);
    const r = await fx.run("SessionStart", payload, { env: opts.env ?? decider.env() });
    expect(await waitNoStrays(sb), "判定し直しの子が 20 秒で終わる").toBe(true);
    return r;
  }
  /** 子が問いを送った (= 最初の読みを終えた) ことを確かめる。確かめないと、競合が早すぎて子が変わった後の状態を最初から読む */
  async function waitAsked(): Promise<void> {
    expect(await waitFor(() => decider.count() >= 1, 5000), "競合の前に子が問いを送っている (前提)").toBe(true);
  }

  test(
    "理由なし: 最後の assistant の本文で判定し直して ✋、理由を残す",
    async () => {
      await ssWait("sid-ss");
      expectFlags("external", "SessionStart + 理由なし: 最後の assistant の本文で判定し直して ✋");
      expect(fx.paneHas(/--token st=5( |$)/), "SessionStart + 理由なし: st=5").toBe(true);
      expect(decider.count(), "SessionStart + 理由なし: 問いは 1 本").toBe(1);
      const s = state0();
      expect(s.includes("SS-PROMPT-LAST") && s.includes("SS-LAST-ASSISTANT-77"), `問いには最後の人の入力と最後の assistant の本文を渡す: ${s}`).toBe(true);
      for (const x of ["SS-PROMPT-OLD", "SS-SHELL", "SS-OLD-ASSISTANT", "SS-OTHER-SESSION", "SS-TOOL-RESULT", "SS-INTERIM-TEXT"]) {
        expect(s.includes(x), `問いに ${x} を渡さない`).toBe(false);
      }
      expect(stopped("sid-ss"), "判定した理由を session-stopped に残す").toBe("external");
    },
    LONG,
  );

  // 理由が残っていれば判定し直さない (残した理由で印を送り直すだけ)
  test(
    "理由あり: 判定し直さず、残した理由のまま",
    async () => {
      fx.setState("session-stopped", "sid-ss", "user");
      decider.mode = "none";
      await ssWait("sid-ss");
      expectFlags("user", "SessionStart + 理由あり: 残した理由のまま 🤔");
      expect(decider.count(), "SessionStart + 理由あり: 判定し直さない").toBe(0);
      expect(stopped("sid-ss"), "残した理由は書き換えない").toBe("user");
    },
    LONG,
  );

  // 理由ファイルの中身が知らない値は ❔ に見えるだけで、判定し直さない (Claude 側の「無い / unknown だけ判定し直す」と揃える)
  test(
    "知らない値の理由: 判定し直さず ❔、書き換えない",
    async () => {
      fx.setState("session-stopped", "sid-ss", "bogus");
      decider.mode = "none";
      await ssWait("sid-ss");
      expectFlags("unk", "SessionStart + 知らない値の理由: 判定し直さず ❔");
      expect(decider.count(), "SessionStart + 知らない値の理由: 問いを送らない").toBe(0);
      expect(stopped("sid-ss"), "知らない値の理由は書き換えない").toBe("bogus");
    },
    LONG,
  );

  // UTF-8 でない理由ファイルは読めないのと同じ扱い (前が知らない値の形でも、判定し直す)
  test(
    "UTF-8 でない理由: 無いのと同じに判定し直して書き直す",
    async () => {
      fx.setState("session-stopped", "sid-ss", "");
      writeFileSync(fx.statePath("session-stopped", "sid-ss"), Buffer.from([0x75, 0x73, 0x65, 0x72, 0xff]));
      decider.mode = "waiting_other";
      await ssWait("sid-ss");
      expectFlags("external", "SessionStart + UTF-8 でない理由: 判定し直して ✋");
      expect(stopped("sid-ss")).toBe("external");
    },
    LONG,
  );

  // source は startup / resume だけ判定する。clear / compact と、source が無い・文字列でない payload は触らない
  test.each(["clear", "compact", "other"])(
    "source=%s は判定し直さず ❔ で報告する",
    async (source) => {
      const r = await ssWait("sid-ss", { source });
      expect(r.exitCode, `SessionStart (source=${source}): exit 0`).toBe(0);
      expectFlags("unk", `SessionStart (source=${source}): ❔ で報告する`);
      expect(decider.count(), `SessionStart (source=${source}) は判定し直さない`).toBe(0);
    },
    LONG,
  );

  test.each(["startup", "resume"])(
    "source=%s は判定し直す",
    async (source) => {
      await ssWait("sid-ss", { source });
      expectFlags("external", `SessionStart (source=${source}) は判定し直す`);
    },
    LONG,
  );

  test.each([
    ["source が無い", undefined],
    ["source が文字列でない", ["startup"]],
  ] as const)(
    "%s payload は判定し直さない",
    async (what, source) => {
      const payload = source === undefined ? { session_id: "sid-ss", hook_event_name: "SessionStart" } : ssPayload("sid-ss", source);
      const r = await fx.run("SessionStart", payload, { env: decider.env() });
      expect(await waitNoStrays(sb), "判定し直しの子が 20 秒で終わる").toBe(true);
      expect(r.exitCode, `SessionStart で ${what} payload: exit 0`).toBe(0);
      expectFlags("unk", `SessionStart で ${what} payload は判定し直さない`);
      expect(decider.count(), `SessionStart で ${what} payload: 問いを送らない`).toBe(0);
    },
    LONG,
  );

  test.each([
    ["unexpected", "unexp"],
    ["waiting_other", "external"],
  ] as const)(
    "SessionStart + %s で判定し直す",
    async (choice, key) => {
      decider.mode = choice;
      await ssWait("sid-ss");
      expectFlags(key, `SessionStart + ${choice} で判定し直す`);
    },
    LONG,
  );

  // 最後の入力に本文で答えていない session は、前のターンの報告と組み合わせず ❔ のまま。
  // 最後の node が途中の本文 + tool 呼び出し / tool 結果 / tool_calls 付きの assistant / 本文が文字列でない assistant の
  // session は、止まった時の応答ではないので判定せず ❔ のまま。
  // 最終文の後が壊れた JSON / オブジェクトでない JSON / role の無い行 / 知らない system の行なら、その行を最後の node として数え、
  // 手前の最終文を拾わず ❔ のまま。本文が無い session も ❔ のまま (止まった証拠が無いので unexpected にしない)
  test.each([
    ["最後の入力に本文が無い (前のターンの報告だけ)", "sid-ss-b"],
    ["最後の node が tool 結果", "sid-ss-c"],
    ["最後の node が tool_calls 付きの assistant", "sid-ss-d"],
    ["最後の node の本文が文字列でない", "sid-ss-e"],
    ["最終文の後に壊れた JSON の行", "sid-ss-h"],
    ["最終文の後にオブジェクトでない JSON の行", "sid-ss-j"],
    ["最終文の後に role の無い行", "sid-ss-k"],
    ["最終文の後に知らない system の行", "sid-ss-i"],
    ["assistant の本文が無い", "sid-ss-none"],
  ])(
    "SessionStart + %s: 判定せず ❔、理由を残さない",
    async (what, sid) => {
      await ssWait(sid);
      expectFlags("unk", `SessionStart + ${what} (${sid}): ❔`);
      expect(decider.count(), `SessionStart + ${what} (${sid}): 問いを送らない`).toBe(0);
      expect(stopped(sid), `${what} なら理由を残さない (${sid})`).toBeNull();
    },
    LONG,
  );

  // resume で末尾に足される system の行は数えず、その手前の最終文で判定する
  test(
    "最終文の後に resume の system 行: 手前の最終文で判定する",
    async () => {
      decider.mode = "waiting_other";
      await ssWait("sid-ss-f");
      expectFlags("external", "SessionStart + 最終文の後に resume の system 行: 手前の最終文で判定 (✋)");
      expect(state0().includes("F-FINAL-REPORT-31"), "resume の system 行の手前の最終文を問いに渡す").toBe(true);
    },
    LONG,
  );

  // 利用者が止めた印 ([Response interrupted by user]) は数え、❔ のまま
  test(
    "中断の印の後に resume の system 行: ❔",
    async () => {
      await ssWait("sid-ss-g");
      expectFlags("unk", "SessionStart + 中断の印の後に resume の system 行: ❔");
      expect(decider.count(), "SessionStart + 中断の印: 問いを送らない").toBe(0);
    },
    LONG,
  );

  // done の session も判定し直す (done は活動の枠と独立)。hook の最初の report は ❔🏁、子が判定を終えたら 🤔🏁
  test(
    "done の session も判定し直す: hook は ❔🏁、子が ✋🏁 を報告し直す",
    async () => {
      fx.setState("session-done", "sid-ss", "");
      await ssWait("sid-ss");
      expectFlags("doneunk", "SessionStart + done flag: hook の最初の report は ❔🏁", "first");
      expectFlags("externaldone", "SessionStart + done flag: 判定し直して ✋🏁");
      expect(fx.paneHas(/--token st=7( |$)/), "SessionStart + done flag: st=7").toBe(true);
      expect(fx.flagsValues().length, "SessionStart + done flag: hook と子の 2 本").toBe(2);
      expect(decider.count(), "SessionStart + done flag: 問いは 1 本").toBe(1);
      expect(stopped("sid-ss"), "done の session も理由を残す").toBe("external");
    },
    LONG,
  );

  test(
    "db に無い session: ❔、問いを送らない",
    async () => {
      await ssWait("sid-not-in-db");
      expectFlags("unk", "SessionStart + db に無い session: ❔");
      expect(decider.count(), "SessionStart + db に無い session: 問いを送らない").toBe(0);
    },
    LONG,
  );

  // 最終文があって判定できなければ 🤔 (DECIDER_LOCAL_URL 無し / 500)
  bunOnly(
    "DECIDER_LOCAL_URL が無い: 問いを送らず 🤔 を理由に残す",
    async () => {
      await ssWait("sid-ss", { env: { ...decider.env(), DECIDER_LOCAL_URL: undefined } });
      expectFlags("user", "SessionStart + DECIDER_LOCAL_URL が無い: 🤔");
      expect(decider.count()).toBe(0);
      expect(stopped("sid-ss")).toBe("user");
    },
    LONG,
  );

  bunOnly(
    "判断モデルが 500: 問いはちょうど 1 本、🤔 を理由に残す",
    async () => {
      decider.mode = "500";
      const r = await ssWait("sid-ss");
      expect(r.exitCode, "SessionStart + 判断モデルが 500: exit 0").toBe(0);
      expectFlags("user", "SessionStart + 判断モデルが 500: 🤔");
      expect(decider.count(), "SessionStart + 判断モデルが 500: 問いはちょうど 1 本送る").toBe(1);
      expect(stopped("sid-ss")).toBe("user");
    },
    LONG,
  );

  bunOnly(
    "子は 5 秒かかる答えも受ける",
    async () => {
      decider.mode = "waiting_other@5000";
      await ssWait("sid-ss");
      expectFlags("external", "SessionStart + 5 秒かかる答え: ✋");
      expect(stopped("sid-ss")).toBe("external");
    },
    LONG,
  );

  // hook は判定を待たない: 判断モデルが 1.2 秒かかっても hook は ❔ を報告して先に返り、判定の結果は後から子が報告し直す
  test(
    "hook は判定を待たずに返り、子が後から報告し直す",
    async () => {
      decider.mode = "late";
      const r = await fx.run("SessionStart", ssPayload("sid-ss"), { env: decider.env() });
      expect(r.durationMs < 1000, `判定が 1.2 秒かかっても hook は待たずに返る (${Math.round(r.durationMs)}ms)`).toBe(true);
      expectFlags("unk", "判定を待たずに返った hook の最初の report は ❔", "first");
      expect(fx.flagsValues().length, "子が報告し直す前は hook の 1 本だけ").toBe(1);
      expect(stopped("sid-ss"), "hook が返った時点では理由はまだ無い").toBeNull();
      expect(await waitNoStrays(sb), "判定し直しの子が 20 秒で終わる").toBe(true);
      expectFlags("external", "子が判定を終えたら ✋ を報告し直す (最後の report)");
      expect(fx.flagsValues().length, "hook と子の 2 本").toBe(2);
      const cleans = fx.lines().filter((l) => /^pane report-metadata .*--source ta:devin-last-active .*--clear-token ctx --clear-token cache$/.test(l));
      expect(cleans.length, "子が報告し直すときも ctx/cache の掃除を送る (hook と子で 2 本)").toBe(2);
      expect(stopped("sid-ss"), "子が理由ファイルを書く").toBe("external");
    },
    LONG,
  );

  // 判定している間に Stop が理由を書いたら、子は書かない
  test(
    "判定中に Stop が書いた理由を子は上書きせず、報告し直さない",
    async () => {
      decider.mode = "late";
      await fx.run("SessionStart", ssPayload("sid-ss"), { env: decider.env() });
      await waitAsked();
      fx.setState("session-stopped", "sid-ss", "reported");
      expect(await waitNoStrays(sb), "判定し直しの子が 20 秒で終わる").toBe(true);
      expect(stopped("sid-ss"), "判定中に Stop が書いた理由 (reported) を子が上書きしない").toBe("reported");
      expect(syncReports(), "判定中に Stop が書いたら子は報告し直さない").toBe(1);
    },
    LONG,
  );

  // 判定している間に done になっても、子は書いて報告し直す (done は判定の邪魔をしない)
  test(
    "判定中に done になった session にも子は理由を書き、✋🏁 を報告し直す",
    async () => {
      decider.mode = "late";
      await fx.run("SessionStart", ssPayload("sid-ss"), { env: decider.env() });
      await waitAsked();
      fx.setState("session-done", "sid-ss", "");
      expect(await waitNoStrays(sb), "判定し直しの子が 20 秒で終わる").toBe(true);
      expect(stopped("sid-ss"), "判定中に done になった session にも子は理由を書く").toBe("external");
      expectFlags("unk", "判定中に done になった: hook の最初の report は ❔ (done の前)", "first");
      expectFlags("externaldone", "判定中に done になった: 子の最後の report は ✋🏁");
      expect(fx.flagsValues().length, "判定中に done になった: hook と子の 2 本").toBe(2);
    },
    LONG,
  );

  // 判定している間に新しい入力 (UserPromptSubmit) が来たら、子は書かない。UserPromptSubmit は理由ファイルを消すので、
  // ファイルが無いままでも古い判定を書かないよう、db の世代 (prompt_history / message_nodes の最大 id) の変化で見る。
  // 同じ文面の入力の出し直し (「続けて」) も新しい入力: 文面の比較では見えず、世代で見る
  test.each([
    ["新しい入力が来た", "insert into prompt_history(content, session_id, is_shell) values('SS-PROMPT-NEWER','sid-ss',0)"],
    ["同じ文面の入力が出し直された", "insert into prompt_history(content, session_id, is_shell) values('SS-PROMPT-LAST','sid-ss',0)"],
    ["message_nodes が進んだ", `insert into message_nodes(session_id, node_id, chat_message, created_at) values('sid-ss',0,'{"role":"user","content":"x"}',1)`],
  ])(
    "判定中に%sら、子は古い判定を書かず報告し直さない",
    async (what, sql) => {
      decider.mode = "late";
      await fx.run("SessionStart", ssPayload("sid-ss"), { env: decider.env() });
      await waitAsked();
      dbExec(fx.db, sql);
      expect(await waitNoStrays(sb), "判定し直しの子が 20 秒で終わる").toBe(true);
      expect(stopped("sid-ss"), `判定中に${what}ら子は古い判定を書かない`).toBeNull();
      expect(syncReports(), `判定中に${what}ら子は報告し直さない`).toBe(1);
    },
    LONG,
  );

  // 判定している間に SessionEnd が来たら、子は報告し直さない (SessionEnd が消した pane の表示が戻る)。fx.run は記録を
  // 空にするので、SessionEnd の後に残る pane report が SessionEnd の clear の 1 本だけであること、✋ が出ないことを見る
  test(
    "判定中に SessionEnd が来たら子は報告し直さず、次の SessionStart では報告し直す",
    async () => {
      decider.mode = "late";
      await fx.run("SessionStart", ssPayload("sid-ss"), { env: decider.env() });
      await waitAsked();
      await fx.run("SessionEnd", { session_id: "sid-ss", hook_event_name: "SessionEnd" }, { env: decider.env() });
      expect(await waitNoStrays(sb), "判定し直しの子が 20 秒で終わる").toBe(true);
      expect(syncReports(), "判定中に SessionEnd が来たら子は報告し直さない (SessionEnd の clear の 1 本だけ)").toBe(1);
      expectFlags("empty", "SessionEnd の後に子が ✋ を戻さない (flags は空のまま)");
      expect(fx.has(/flags=✋/), "子が SessionEnd の後に ✋ を出していない").toBe(false);
      // SessionStart が来れば SessionEnd の印は外れ、次の再開では子が報告し直す (印を残したまま、判定の状態だけ空にする)
      expect(existsSync(fx.statePath("session-ended", "sid-ss")), "(前提) SessionEnd の印が残っている").toBe(true);
      decider.reset();
      decider.mode = "waiting_other";
      fx.setState("session-stopped", "sid-ss", null);
      await ssWait("sid-ss");
      expectFlags("external", "SessionEnd の後の SessionStart では、子が ✋ を報告し直す");
    },
    LONG,
  );

  // 判定を待たない子の報告し直しも、ccx-agent に聞き直した label と role を載せる
  test(
    "子の報告し直しも label (ta:devin-label) と sname の role の印を載せる",
    async () => {
      decider.mode = "late";
      fx.ccx.declared("fix x", "impl");
      await ssWait("sid-ss");
      expect(fx.labelReports().filter((c) => isLabelReport(c, "fix x")).length, "子の報告し直しも ta:devin-label の report で label を送る (hook と子で 2 本)").toBe(2);
      expect(fx.paneHas(/--source ta:devin-sync .*(--token|--clear-token) label( |=|$)/), "子の報告し直し: 表示の report に label の token を載せない").toBe(false);
      expect(fx.paneHas(/--source ta:devin-last-active .*(--token|--clear-token) label( |=|$)/), "子の報告し直し: last_active の report に label の token を載せない").toBe(false);
      const sname = fx.lines().filter((l) => /^pane report-metadata .*--source ta:devin-sync .*--token sname=🔧 再開/.test(l));
      expect(sname.length, "子の報告し直しも sname に role の印を載せる (hook と子で 2 本)").toBe(2);
    },
    LONG,
  );
});

// ---- 判定し直しの子の持ち時間と、ホスト 1 本の排他 ----
// 子は hook の予算 (8 秒の deadline、入力の読み 1 秒) を継がず、自分の持ち時間で動く。
// 子は Claude 側と同じホスト 1 本の排他 (~/.cache/claude-config/stop-guard-rejudge.lock の flock) を取る。空くまで待って進み、
// 待ち切れなければ黙って諦める。bash は子 (`_rejudge <sid>`) を直接叩いていたが、ここは SessionStart から起こした子で見る。
// 排他のファイルは ~/.cache の下なので、fx.run の ~/.cache の掃除を止める (keepCache)

describe("判定し直しの子の持ち時間とホスト 1 本の排他", () => {
  beforeEach(() => addRejudgeSessions(fx.db));
  const startSS = (env: Record<string, string | undefined> = {}) =>
    fx.run("SessionStart", ssPayload("sid-ss"), { env: { ...decider.env(), ...env }, keepCache: true });

  // 排他で子を止めておき、その間に db を lock する。排他が空いた後の子の読み (人の入力・本文) は lock に当たり、
  // hook の上限 (1 秒) を超えて待ってから読む。hook の上限で読むと入力が空になって問いが飛ばず、理由も残らない
  test(
    "db が 2.5 秒 lock されていても、子は待って読み、問いを送る",
    async () => {
      const host = await holdHostLock(sb, 1.0);
      await startSS();
      const lock = lockDb(fx.db, 2500);
      await host.exited;
      await Bun.sleep(1500);
      expect(decider.count(), "(前提) db の lock の間は子が問いを送っていない").toBe(0);
      await lock.released;
      expect(await waitNoStrays(sb), "判定し直しの子が 20 秒で終わる").toBe(true);
      expect(decider.count(), "db が lock されていても (hook の読みの上限は 1 秒)、子は待って読み、問いを送る").toBe(1);
      expect(stopped("sid-ss"), "lock の後に子が理由を書く").toBe("external");
    },
    LONG,
  );

  test(
    "子はホストの排他が空くまで待ってから判定する",
    async () => {
      const host = await holdHostLock(sb, 1.5);
      await startSS();
      const releasedAt = await host.exited;
      expect(await waitNoStrays(sb), "判定し直しの子が 20 秒で終わる").toBe(true);
      expect(decider.count(), "排他が空いた後に問いを送る").toBe(1);
      const askedAt = decider.requests[0]?.at ?? 0;
      expect(askedAt >= releasedAt - 50, `問いは排他が空いた後 (排他の解放 ${Math.round(releasedAt)} / 問い ${Math.round(askedAt)})`).toBe(true);
      expect(stopped("sid-ss"), "子はホストの排他が空くまで待ってから判定する").toBe("external");
    },
    LONG,
  );

  // 世代は待つ前に取る (待った後に取ると「前からあった」と読む)
  test(
    "排他を待っている間に入力が来たら、子は古い判定を書かない",
    async () => {
      const host = await holdHostLock(sb, 2.0);
      await startSS();
      // 子が起きて世代を読むまでの間を空ける (排他の待ちに入っているはずの頃)
      await Bun.sleep(500);
      dbExec(fx.db, "insert into prompt_history(content, session_id, is_shell) values('SS-PROMPT-LAST','sid-ss',0)");
      await host.exited;
      expect(await waitNoStrays(sb), "判定し直しの子が 20 秒で終わる").toBe(true);
      expect(stopped("sid-ss"), "排他を待っている間に入力が来たら子は古い判定を書かない").toBeNull();
      expect(syncReports(), "子は報告し直さない").toBe(1);
    },
    LONG,
  );

  // 子の持ち時間は排他を取ってから数える: 排他を 5.5 秒待った (hook の 8 秒の deadline なら残りが問いに足りない) 後でも問いを送る
  test(
    "排他を 5.5 秒待った後でも、子は自分の持ち時間で問いを送る",
    async () => {
      const host = await holdHostLock(sb, 5.5);
      const t0 = performance.now();
      await startSS();
      const releasedAt = await host.exited;
      expect(await waitNoStrays(sb), "判定し直しの子が 20 秒で終わる").toBe(true);
      expect(releasedAt - t0 >= 5000, "(前提) 排他は 5 秒以上持たれていた").toBe(true);
      expect(decider.count(), "排他を 5.5 秒待った後でも、子は問いを送る").toBe(1);
      expect(stopped("sid-ss"), "排他を 5.5 秒待った後でも、子は理由を書く").toBe("external");
    },
    LONG,
  );

  // 待ちの上限は Claude 側の guard と同じ STOP_GUARD_REJUDGE_LOCK_WAIT (既定 120 秒)
  test(
    "ホストの排他を待ち切れなければ、子は黙って諦める (問いも報告も書き込みも無し)",
    async () => {
      const host = await holdHostLock(sb, 4);
      const r = await startSS({ STOP_GUARD_REJUDGE_LOCK_WAIT: "1" });
      expect(r.exitCode).toBe(0);
      expect(await waitNoStrays(sb, 3500, [host.pid]), "子は排他が空くのを待たずに諦めて終わる").toBe(true);
      expect(decider.count(), "待ち切れなければ問いを送らない").toBe(0);
      expect(stopped("sid-ss"), "待ち切れなければ理由を書かない").toBeNull();
      expect(syncReports(), "待ち切れなければ報告し直さない (hook の 1 本だけ)").toBe(1);
      process.kill(host.pid, "SIGKILL");
      await host.exited;
    },
    LONG,
  );
});

// 切り離した子は 180 秒で自分を止める。180 秒は待てないので、その長さの alarm / timer だけを 0.3 秒に縮めて子を直接起こし、
// ホストの排他を持っておいて子を待たせる
describe("判定し直しの子の上限", () => {
  const PY = [
    "import runpy, signal, sys",
    "alarm = signal.alarm",
    "signal.alarm = lambda s: signal.setitimer(signal.ITIMER_REAL, 0.3) if s == 180 else alarm(s)",
    "sys.argv = sys.argv[1:]",
    'runpy.run_path(sys.argv[0], run_name="__main__")',
  ].join("\n");
  const child = (): string[] => {
    if (IMPL === "shell") return ["python3", "-c", PY, devinHookPath("herdr"), "_rejudge", "sid-ss"];
    const preload = sb.write(
      "short-limit.ts",
      "const later = globalThis.setTimeout;\nglobalThis.setTimeout = ((f, ms, ...a) => later(f, ms === 180_000 ? 300 : ms, ...a)) as typeof setTimeout;\n",
    );
    return [process.execPath, "--preload", preload, join(ROOT, "src", "cli.ts"), "devin", "hook", "herdr", "_rejudge", "sid-ss"];
  };
  async function runChild(prefix: string[] = []) {
    addRejudgeSessions(fx.db);
    const lock = await holdHostLock(sb, 30);
    try {
      return await run(sb, [...prefix, ...child()], { env: fx.env(), timeoutMs: 10_000 });
    } finally {
      process.kill(lock.pid);
      await lock.exited;
    }
  }

  test(
    "上限で切れた子は SIGALRM で終わる",
    async () => {
      const r = await runChild();
      expect({ exitCode: r.exitCode, signal: r.signal }, r.stderr).toEqual({ exitCode: null, signal: "SIGALRM" });
    },
    LONG,
  );

  // Python 版は無視を継ぐと上限が効かないので Bun 版だけ
  bunOnly(
    "起こし元が SIGALRM を無視していても、上限で exit 142 で終わる",
    async () => {
      const r = await runChild(["sh", "-c", 'trap "" ALRM; exec "$@"', "sh"]);
      expect({ exitCode: r.exitCode, signal: r.signal }, r.stderr).toEqual({ exitCode: 142, signal: null });
    },
    LONG,
  );
});

describe("project の dir の名前", () => {
  // posix の normpath は先頭の // を残す
  test("DEVIN_PROJECT_DIR の先頭の // は残して git に渡す", async () => {
    sb.stub("git", { body: "exit 1" });
    const dir = `/${fx.proj}`;
    await fx.run("UserPromptSubmit", { session_id: SID, hook_event_name: "UserPromptSubmit" }, { env: { DEVIN_PROJECT_DIR: `${dir}/` } });
    expect(sb.calls("git")[0]?.argv).toEqual(["-C", dir, "rev-parse", "--abbrev-ref", "HEAD"]);
  });
});
