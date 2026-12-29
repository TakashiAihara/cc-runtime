// bin/devin-herdr (Devin の hook `herdr`): Devin hook の payload から herdr の pane / workspace の metadata を組み立てて報告する。
// claude-config の tests/devin-herdr.sh の前半 (rail_* の clear の順番から title の無い session まで) を写したもの。
// 偽の herdr / ccx-agent / gh / git と偽の sessions.db は lib/herdr-fixture.ts が作る (bash の前置きと同じもの)。
// bash は 1 つの $tmp で状態を持ち越しながら順に流していたが、ここは 1 テスト 1 箱にして、要る前提をテストごとに作り直す
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { Sandbox, shq } from "../lib/sandbox.ts";
import { waitFor } from "../lib/wait.ts";
import {
  FLAGS,
  type FlagsName,
  HerdrFixture,
  type HerdrRunOptions,
  isLabelReport,
  PANE,
  paneOwnerJson,
  prCacheKey,
  SID,
  tokenCount,
  tokenOf,
  withDb,
} from "./lib/herdr-fixture.ts";

let sb: Sandbox;
let fx: HerdrFixture;
beforeEach(() => {
  sb = new Sandbox();
  fx = new HerdrFixture(sb);
});
afterEach(() => sb.dispose());

/** sid1 の payload (hook_event_name つき) */
const ev = (event: string, extra: object = {}) => ({ session_id: SID, hook_event_name: event, ...extra });
/** sid1 の event を走らせる */
const go = (event: string, extra: object = {}, opts: HerdrRunOptions = {}) => fx.run(event, ev(event, extra), opts);

/** 最初に re に当たる行の位置 (無ければ -1) */
const firstLine = (re: RegExp) => fx.lines().findIndex((l) => re.test(l));
/** 最後に re に当たる行の位置 (無ければ -1) */
const lastLine = (re: RegExp) => fx.lines().findLastIndex((l) => re.test(l));

/** $flags の値。first = hook が最初に送った報告、last = 最後の報告 (bash の check_flags_at) */
function expectFlags(name: FlagsName, msg: string, at: "first" | "last" = "last"): void {
  const vs = fx.flagsValues();
  expect(at === "first" ? vs[0] : vs[vs.length - 1], msg).toBe(FLAGS[name]);
}

// ---- label の report (ta:devin-label)。label の書き手はこの report だけ ----

function expectLabelSet(label: string, msg: string): void {
  const rs = fx.labelReports();
  expect(rs.length, `${msg} (label の report の本数)`).toBe(1);
  expect(isLabelReport(rs[0]!, label), `${msg}: ${rs[0]?.line}`).toBe(true);
}
function expectLabelCleared(msg: string): void {
  const rs = fx.labelReports();
  expect(rs.length, `${msg} (label の report の本数)`).toBe(1);
  expect(isLabelReport(rs[0]!, null), `${msg}: ${rs[0]?.line}`).toBe(true);
}
function expectNoLabel(msg: string): void {
  expect(fx.labelReports().length, msg).toBe(0);
}
/** 表示の report と last_active の report に label の token を載せない */
function expectMainNoLabel(msg: string): void {
  expect(fx.paneHas(/--source ta:devin-sync .*(--token|--clear-token) label( |=|$)/), `${msg}: 表示の report に label の token を載せない`).toBe(false);
  expect(fx.paneHas(/--source ta:devin-last-active .*(--token|--clear-token) label( |=|$)/), `${msg}: last_active の report に label の token を載せない`).toBe(false);
}
/** ccx-agent を hook 1 回につき 2 回 (表示の report の role 用と、label の公開の直前の label 用)、同じ引数で呼んだ */
function expectCcxAsked(sid: string, msg: string, times = 2): void {
  const want = ["status", "--session", sid, "--json", "--timeout", "500ms"];
  expect(fx.ccx.calls(), `${msg}: ccx-agent は status --session ${sid} --json --timeout 500ms で ${times} 回呼ぶ`).toEqual(Array(times).fill(want));
}

// ---- last_active の保持 (~/.local/state/devin/last-active/<sid>) ----

const LA_OLD = "2020-01-02T03:04:05Z";
const utcNow = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
/** 送った last_active の値 (行ごとに改行でつなぐ。送っていなければ空) */
const laSent = () =>
  fx
    .lines()
    .map((l) => /^pane report-metadata .*--token last_active=([^ ]*)/.exec(l)?.[1])
    .filter((v) => v !== undefined)
    .join("\n");
const laKept = () => (fx.readState("last-active", SID) ?? "").replace(/\n+$/, "");
/** 直前の run の前後の時刻の値が、ファイルと token の両方にある */
function expectLaNow(before: string, after: string, msg: string): void {
  const s = laSent();
  expect(s, `${msg} (token の形)`).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  expect(laKept(), `${msg} (ファイルと token が同じ)`).toBe(s);
  expect(s >= before && s <= after, `${msg} (${before} <= ${s} <= ${after})`).toBe(true);
}
/** last_active の report (ta:devin-last-active) の --clear-token の集合。report が無ければ null */
function laClears(): string[] | null {
  if (fx.reports({ scope: "pane", source: "ta:devin-last-active" }).length === 0) return null;
  return fx.paneClears("ta:devin-last-active");
}

/** 間引きの時計を「間引きの間隔より前に送った」にする */
const ptDue = () => fx.setState("posttool-report", SID, "1\n");
const PT = ev("PostToolUse", { tool_name: "exec", tool_input: {}, tool_response: "ok" });
const postTool = (opts: HerdrRunOptions = {}) => fx.run("PostToolUse", PT, opts);

describe("rail_* の clear が失敗したとき", () => {
  // rail_* が残る pane に row_* を足すと 32 個の上限を超え、report ごと拒否されるため
  test("rail_* を消す report が失敗したら row_* を足さない", async () => {
    fx.herdr.failRailClear(true);
    const r = await go("UserPromptSubmit", { prompt: "hi" });
    expect(r.exitCode, "rail_* の clear が失敗しても hook は exit 0").toBe(0);
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-label /), "rail_* を消せなかった後も label の report は送る").toBe(true);
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-rail .*--clear-token rail_agent/), "rail_* を消す report は送る").toBe(true);
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-rail .*--token row_agent=/), "rail_* を消せなかったら row_* の report を送らない").toBe(false);
  });
});

describe("UserPromptSubmit: pane metadata + workspace metadata + rename", () => {
  test("pane の本体の report は表示・token・flags を載せる", async () => {
    const before = Math.floor(Date.now() / 1000);
    const r = await go("UserPromptSubmit", { prompt: "hi" });
    const after = Math.floor(Date.now() / 1000);
    expect(r.exitCode, "UserPromptSubmit の report が exit 0").toBe(0);
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync --agent devin /), "pane report-metadata が source/agent 付きで呼ばれる").toBe(true);
    expect(fx.has(/--state-label working=⚙作業中 --state-label idle=✔済 --state-label blocked=🔴要対応/), "state labels が日本語で入る").toBe(true);
    expect(fx.has(/--display-agent devin: テストタイトル --title テストタイトル/), "title と display-agent が session title").toBe(true);
    expect(
      fx.has(/--token repo=cfg .*--token branch=work .*--token sname=テストタイトル .*--token suuid=sid1/),
      "repo は claude-config→cfg 略称 + branch + sname + suuid",
    ).toBe(true);
    expect(fx.has(/--token turns=💬2 ⏱2h0m/), "turns は 💬N ⏱HhMm 形式").toBe(true);
    expect(
      fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync --agent devin --seq [0-9]{10,} .*--token prompt_at=[0-9]{10}( |$)/),
      "UserPromptSubmit は prompt_at を source/agent/seq 付きで 10 桁の epoch 秒で載せる",
    ).toBe(true);
    const val = fx.lines().map((l) => /^pane report-metadata .*--token prompt_at=([^ ]*)/.exec(l)?.[1]).find((v) => v !== undefined) ?? "";
    expect(/^\d{10}$/.test(val) && before <= Number(val) && Number(val) <= after, `prompt_at は実行時点の epoch 秒 (${before} <= '${val}' <= ${after})`).toBe(true);
    expect(fx.has(/--token flags=/), "flags が常に入る").toBe(true);
    // flags は 7 枠×2桁。prstate 枠 (6 枠目) は PR 無し → 🔨、他の枠は U+2800×2
    expectFlags("work", "flags の prstate 検査");
    expect(fx.has(/--seq [0-9]{10,}/), "--seq は単調増加用の大きな整数").toBe(true);
    expect(
      fx.has(/--clear-token task --clear-token pr --clear-token prtitle --clear-token ci --clear-token board/),
      "UserPromptSubmit で値が無い token は clear (task/pr/prtitle/ci/board)",
    ).toBe(true);
    expect(fx.paneHas(/--clear-token (ctx|cache)( |$)/), "UserPromptSubmit は ctx/cache を clear しない").toBe(false);
    expect(fx.paneClears("ta:devin-sync"), "UserPromptSubmit の pane report が clear するのは値の無い token だけ").toEqual(["board", "ci", "pr", "prtitle", "task"]);
    expect(laClears(), "UserPromptSubmit は last_active の report でも ctx/cache を clear しない").toEqual([]);
    expect(fx.paneHas(/--token st=6( |$)/), "UserPromptSubmit は状態の枠 🏃 と st=6 を送る").toBe(true);
    // herdr は 1 report あたり token の set+clear を 16 個までしか受けない (MAX_METADATA_TOKEN_KEYS_PER_REQUEST)
    const sync = fx.reports({ scope: "pane", source: "ta:devin-sync" });
    expect(sync[0] && tokenCount(sync[0]), "UserPromptSubmit の token set+clear は 13 個").toBe(13);
    expect(fx.reportsWithinLimit(), "UserPromptSubmit の report は 16 個以下").toBe(true);
  });

  test("行ごとの絵文字 + 値は ta:devin-rail の 2 つの report で、rail_* を消してから row_* を足す", async () => {
    await go("UserPromptSubmit", { prompt: "hi" });
    expect(
      fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync .*row_git/),
      "本体の pane report は row_git を送らない (rail_* の clear より前に新しい key を足さないため、ta:devin-rail の row_* の report が送る)",
    ).toBe(false);
    expect(
      fx.has(
        /^pane report-metadata w1:p1 --source ta:devin-rail --agent devin --seq [0-9]{19} --token row_agent=├💻 devin --token row_git=├🐙 cfg --token row_board=├🧩 --token row_task=├📋 --token row_name=├📝 テストタイトル --token row_uuid=├🆔 sid1 --token row_pr=└🔀 --token mid=├ --token last=└$/,
      ),
      "行ごとの絵文字 + 値は ta:devin-rail の report で row_* 8 個 (row_git は repo の短縮名) と、旧 rows 用の mid / last の 10 個を送る (task / board / PR / label が空なら絵文字だけ)",
    ).toBe(true);
    expect(
      fx.has(
        /^pane report-metadata w1:p1 --source ta:devin-rail --agent devin --seq [0-9]{19} --clear-token rail_agent --clear-token rail_git --clear-token rail_board --clear-token rail_task --clear-token rail_name --clear-token rail_label --clear-token rail_uuid --clear-token rail_pr$/,
      ),
      "旧 rows の rail_* 8 個は ta:devin-rail の別の report で clear する",
    ).toBe(true);
    expect(
      fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync .*(--token (mid|last|row_[a-z]+|rail_[a-z]+)=|--clear-token (mid|last|row_[a-z]+|rail_[a-z]+)( |$))/),
      "本体の pane report は mid / last / row_* / rail_* を送らず、clear もしない",
    ).toBe(false);
    const clear = firstLine(/--source ta:devin-rail .*--clear-token rail_agent/);
    const row = firstLine(/--source ta:devin-rail .*--token row_agent=/);
    const ws = firstLine(/^workspace (report-metadata|rename)/);
    const sync = firstLine(/--source ta:devin-sync/);
    expect(
      sync >= 0 && clear >= 0 && row >= 0 && ws >= 0 && sync < clear && clear < row && row < ws,
      `rail_* の clear は row_* の report より前、本体の pane report の後、workspace の report より前に送る (pane=${sync} clear=${clear} row=${row} workspace=${ws})`,
    ).toBe(true);
    const clears = fx.reports({ source: "ta:devin-rail" }).filter((c) => c.clears.includes("rail_agent"));
    const rows = fx.reports({ source: "ta:devin-rail" }).filter((c) => tokenOf(c, "row_agent") !== undefined);
    expect([clears.length, rows.length], "rail_* の clear と row_* の report は 1 本ずつ").toEqual([1, 1]);
    expect(rows[0]?.seq, "row_* の report の --seq は rail_* の clear の --seq + 1").toBe((clears[0]?.seq ?? -1n) + 1n);
  });

  test("workspace の report と rename、呼び出しの数と seq", async () => {
    await go("UserPromptSubmit", { prompt: "hi" });
    expect(
      fx.has(/^workspace report-metadata w1 --source ta:devin-sync .*--token repo=cfg .*--token did=01ABCDEFGHJKMN .*--token id=w1/),
      "workspace report-metadata に repo/did/id",
    ).toBe(true);
    expect(fx.has(/^workspace rename w1 テストタイトル$/), "workspace rename が title に").toBe(true);
    const n = fx.lines().length;
    expect(n >= 1 && n <= 7, `herdr 呼び出しは 1〜7 回 (pane / rail の clear / rail の row_* / last_active / label / workspace / rename、実際 ${n})`).toBe(true);
    // --seq は report ごとに増える単調値 (pane=seq, workspace=seq+1, rename 無し)。
    // last_active と行ごとの絵文字 + 値と label は専用の source で送る別の report で、seq の列も別
    const own = fx.reports().filter((c) => !["ta:devin-last-active", "ta:devin-rail", "ta:devin-label"].includes(c.source ?? ""));
    const pane = own.filter((c) => c.scope === "pane");
    const ws = own.filter((c) => c.scope === "workspace");
    expect([pane.length, ws.length], "pane と workspace の report は 1 本ずつ").toEqual([1, 1]);
    expect(pane[0]?.seq !== undefined && ws[0]?.seq !== undefined, "pane と workspace の report は seq を持つ").toBe(true);
    expect(ws[0]?.seq, "--seq は pane と workspace で 1 増える").toBe((pane[0]?.seq ?? -1n) + 1n);
  });
});

describe("SessionEnd: 表示を clear。flags は空に戻し、他の token は触らない", () => {
  test("SessionEnd の report の形", async () => {
    await go("UserPromptSubmit", { prompt: "hi" });
    // 直前の hook の row_* の report の seq (この後の SessionEnd の rail の report はこれより大きくないと herdr に捨てられる)
    const prevRowSeq = fx.reports({ source: "ta:devin-rail" }).findLast((c) => tokenOf(c, "row_agent") !== undefined)?.seq;
    const r = await go("SessionEnd");
    expect(r.exitCode).toBe(0);
    const endRailSeq = fx.reports({ source: "ta:devin-rail" }).at(-1)?.seq;
    expect(
      prevRowSeq !== undefined && endRailSeq !== undefined && endRailSeq > prevRowSeq,
      `SessionEnd の rail の report は seq を付け、直前の hook の row_* の report より大きい (定数や 0 の seq を落とす検査。${prevRowSeq} < ${endRailSeq})`,
    ).toBe(true);
    // rail_* を消す report を、row_label を足す label の report より先に送る (rail_* が残る pane で上限を超えないため)
    const rail = lastLine(/--source ta:devin-rail .*--clear-token rail_agent/);
    const lbl = lastLine(/--source ta:devin-label .*--clear-token label/);
    expect(rail >= 0 && lbl >= 0 && rail < lbl, `SessionEnd は rail_* を消す report を label の report より先に送る (rail ${rail} / label ${lbl})`).toBe(true);
    expect(fx.has(/^pane report-metadata .*--clear-title --clear-display-agent --clear-state-labels/), "SessionEnd は title/display/state-labels を clear").toBe(true);
    expect(
      fx.has(/--clear-token sname .*--clear-token suuid .*--clear-token turns .*--clear-token task .*--clear-token board .*--clear-token pr .*--clear-token prtitle .*--clear-token ci/),
      "SessionEnd は session 固有 token (sname/suuid/turns/task/board/pr/prtitle/ci) も clear",
    ).toBe(true);
    expect(fx.has(/--clear-token prompt_at/), "SessionEnd は prompt_at を残す").toBe(false);
    expectFlags("empty", "SessionEnd は flags を空に戻す");
    expect(fx.has(/^pane report-metadata .*--token flags=⠀+ --clear-token st /), "SessionEnd は st も clear する").toBe(true);
    expect(fx.paneClears("ta:devin-sync"), "SessionEnd が clear する token の集合").toEqual(["board", "ci", "pr", "prtitle", "sname", "st", "suuid", "task", "turns"]);
    expect(
      fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync .*--token (st|repo|branch|sname|suuid|turns|prompt_at|mid|last|row_[a-z]+|rail_[a-z]+|task|board|pr|prtitle|ci)=/),
      "SessionEnd の本体の pane report は flags 以外の token を送らない",
    ).toBe(false);
    expect(
      fx.has(
        /^pane report-metadata w1:p1 --source ta:devin-rail --agent devin --seq [0-9]{19} --token row_agent=├💻 --token row_board=├🧩 --token row_task=├📋 --token row_name=├📝 --token row_uuid=├🆔 --token row_pr=└🔀 --clear-token rail_agent --clear-token rail_git --clear-token rail_board --clear-token rail_task --clear-token rail_name --clear-token rail_label --clear-token rail_uuid --clear-token rail_pr$/,
      ),
      "SessionEnd は row_agent を含む session 固有の row_* 6 個 (row_label は label の report で戻す) を絵文字だけに戻し、rail_* 8 個の clear を添えた 14 個の ta:devin-rail の report を送る",
    ).toBe(true);
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-rail .*(row_git|mid=|last=)/), "SessionEnd は row_git も mid / last も送らない").toBe(false);
    expect(fx.reportsWithinLimit(), "SessionEnd の report は 16 個以下").toBe(true);
    expect(fx.has(/^workspace /), "SessionEnd は workspace を触らない").toBe(false);
  });
});

describe("last_active: 最後に動いた時刻を保持し、pane の token で送る", () => {
  test("置き場所のディレクトリが無くても last_active を保持して送る", async () => {
    const before = utcNow();
    await go("UserPromptSubmit");
    const after = utcNow();
    expectLaNow(before, after, "置き場所のディレクトリが無くても last_active を保持して送る");
  });

  test.each(["UserPromptSubmit", "Stop"])("%s は last_active を今の UTC にして、表示の report の後に専用の source で送る", async (event) => {
    fx.setState("last-active", SID, `${LA_OLD}\n`);
    const before = utcNow();
    await go(event);
    const after = utcNow();
    expectLaNow(before, after, `${event} は last_active を今の UTC にして送る`);
    expect(
      fx.has(/^pane report-metadata w1:p1 --source ta:devin-last-active --agent devin --seq [0-9]{19} --token last_active=[^ ]+( --clear-token (ctx|cache))*$/),
      `${event} の last_active は専用の source で、seq を付けて送る`,
    ).toBe(true);
    const shown = firstLine(/--source ta:devin-sync .*--token flags=/);
    const la = firstLine(/--source ta:devin-last-active/);
    expect(shown >= 0 && la >= 0 && shown < la, `${event} の last_active は表示の report の後に送る`).toBe(true);
  });

  test("SessionStart は last_active を進めず、保持した値を送り直す", async () => {
    fx.setState("last-active", SID, `${LA_OLD}\n`);
    await go("SessionStart", { source: "resume" });
    expect(laKept(), "SessionStart は last_active を進めない").toBe(LA_OLD);
    expect(laSent(), "SessionStart は保持した last_active を送り直す").toBe(LA_OLD);
  });

  test("SessionEnd は last_active を進めず、送らず、clear もしない", async () => {
    fx.setState("last-active", SID, `${LA_OLD}\n`);
    await go("SessionEnd");
    expect(laKept(), "SessionEnd は last_active を進めない").toBe(LA_OLD);
    expect(laSent(), "SessionEnd は last_active を送らない").toBe("");
    expect(fx.has(/--clear-token last_active/), "SessionEnd は last_active を clear しない").toBe(false);
  });

  test("壊れた last_active は送らず、前の session の値を pane から消す", async () => {
    fx.setState("last-active", SID, "x y --seq 1\n");
    await go("SessionStart", { source: "resume" });
    expect(laSent(), "壊れた last_active は送らない").toBe("");
    expect(
      fx.has(/^pane report-metadata w1:p1 --source ta:devin-last-active --agent devin --seq [0-9]{19} --clear-token last_active( --clear-token (ctx|cache))*$/),
      "壊れた last_active なら前の session の値を pane から消す",
    ).toBe(true);
  });

  test("時刻の後ろに別の文字がある last_active は送らない", async () => {
    fx.setState("last-active", SID, `${LA_OLD} x\n`);
    await go("SessionStart", { source: "resume" });
    expect(laSent(), "時刻の後ろに別の文字がある last_active は送らない").toBe("");
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync /), "壊れた last_active でも pane metadata は届く").toBe(true);
  });

  test("値の無い session の SessionStart は last_active を送らず、pane から消し、作らない", async () => {
    await go("SessionStart", { source: "startup" });
    expect(laSent(), "値の無い session の SessionStart は last_active を送らない").toBe("");
    expect(
      fx.has(/^pane report-metadata w1:p1 --source ta:devin-last-active --agent devin --seq [0-9]{19} --clear-token last_active( --clear-token (ctx|cache))*$/),
      "値の無い session の SessionStart は前の session の値を pane から消す",
    ).toBe(true);
    expect(laClears(), "値の無い session の SessionStart でも ctx/cache を clear する (last_active の clear と同じ report)").toEqual(["cache", "ctx", "last_active"]);
    expect(laKept(), "値の無い session の SessionStart は last_active を作らない").toBe("");
  });
});

describe("SessionStart / Stop / SessionTitle も同じ metadata 経路", () => {
  test.each(["SessionStart", "Stop", "SessionTitle"])("%s は pane metadata を送り、値の無い token だけ clear する", async (event) => {
    // last_active の保持値は無い (SessionStart は last_active も clear し、Stop は last_active を set する)
    await go(event);
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync /), `${event} も pane metadata を送る`).toBe(true);
    expect(fx.has(/prompt_at/), `${event} は prompt_at を載せない`).toBe(false);
    expect(fx.paneClears("ta:devin-sync"), `${event} の表示の report は値の無い token だけ clear する (ctx/cache/label は載せない)`).toEqual([
      "board",
      "ci",
      "pr",
      "prtitle",
      "task",
    ]);
    if (event === "SessionTitle") {
      // 保持値の送り直しは SessionStart の役目。seq 無しだと並行する Stop が書いた新しい値を古い値で上書きしうる
      expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-last-active/), `${event} は last_active の report を送らない`).toBe(false);
    } else {
      expect(laClears(), `${event} は last_active の report で ctx/cache を clear する`).toEqual(
        event === "SessionStart" ? ["cache", "ctx", "last_active"] : ["cache", "ctx"],
      );
    }
    expect(fx.reportsWithinLimit(), `${event} の report は 16 個以下`).toBe(true);
  });
});

describe("SessionTitle: 題が出来た時点で payload の title を名前系に出す", () => {
  // db の題 (テストタイトル) より payload の題が新しいので payload を使う。
  // flags / st / prompt_at は活動の情報を持たないので送らず、前の報告の値を残す
  test("payload の title を出し、活動の token と seq と last_active は送らない", async () => {
    fx.setState("last-active", SID, `${LA_OLD}\n`);
    const r = await go("SessionTitle", { title: "生成された題", prompt: "hi" });
    expect(r.exitCode, "SessionTitle の report が exit 0").toBe(0);
    expect(fx.has(/--display-agent devin: 生成された題 --title 生成された題( |$)/), "SessionTitle は payload の title を display-agent / navigator title に出す").toBe(true);
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync .*--token sname=生成された題( |$)/), "SessionTitle は payload の title を sname に出す").toBe(true);
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-rail .*--token row_name=├📝 生成された題( |$)/), "SessionTitle は payload の title を row_name に出す").toBe(true);
    expect(fx.flagsValues().length, "SessionTitle は flags を送らない (活動は前の報告のまま)").toBe(0);
    expect(fx.paneHas(/--token st=|prompt_at/), "SessionTitle は st / prompt_at を送らない").toBe(false);
    // seq を付けると、題が出来た直後に走るこの report が herdr の基準値を進め、並行する Stop / UserPromptSubmit の
    // report を古い seq で捨てさせる (捨てられると 🏃 / st=6 / prompt_at が消えて pane が作業中のまま残る)。
    // herdr は seq 無しの report を常に受理し基準値も進めない
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync .*--seq/), "SessionTitle の pane report に --seq を付けない").toBe(false);
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-rail .*--seq/), "SessionTitle の rail の report にも --seq を付けない").toBe(false);
    expect(fx.has(/^workspace report-metadata .*--seq/), "SessionTitle の workspace report にも --seq を付けない").toBe(false);
    const sync = fx.reports({ source: "ta:devin-sync" })[0];
    expect(sync && tokenCount(sync), "SessionTitle の pane report の token set+clear は 10 個").toBe(10);
    expect(laKept(), "SessionTitle は last_active を進めない").toBe(LA_OLD);
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-last-active/), "SessionTitle は last_active の report を送らない (保持値の送り直しは SessionStart の役目)").toBe(false);
    expect(fx.reportsWithinLimit(), "SessionTitle の report は 16 個以下").toBe(true);
  });

  // payload に title が無い・文字列でない・空白だけのときは db の題に倒す
  test.each([
    ["title が無い", {}],
    ["title が文字列でない", { title: 5 }],
    ["title が空白だけ", { title: "  " }],
  ] as const)("SessionTitle で %s なら db の題を使う", async (_, extra) => {
    await go("SessionTitle", extra);
    expect(fx.has(/--display-agent devin: テストタイトル/)).toBe(true);
  });

  // UserPromptSubmit が db の行の作成より先に走った場合
  test("db に session 行が無くても payload の題で出す", async () => {
    await fx.run("SessionTitle", { session_id: "sid-new", hook_event_name: "SessionTitle", title: "新しい題" });
    expect(fx.has(/--display-agent devin: 新しい題 --title 新しい題( |$)/), "db に行が無い session でも payload の title で display-agent / navigator title を出す").toBe(true);
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync .*--token sname=新しい題 .*--token suuid=sid-new/), "db に行が無い session でも sname / suuid を出す").toBe(true);
  });

  // db の一時障害 (info=None) では題系を触らない契約なので payload の題も使わない
  test("db の一時障害の SessionTitle は題系を触らない (payload の題も使わない)", async () => {
    const notadb = sb.write("notadb", "this is not sqlite\n");
    await go("SessionTitle", { title: "生成された題" }, { env: { CHISEL_SESSION_DB: notadb } });
    expect(fx.has(/--title|--display-agent|--clear-title|--clear-display-agent|--token sname|--clear-token sname|--token row_name/), "題系を触らない").toBe(false);
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync /), "db 一時障害の SessionTitle でも pane report は出る").toBe(true);
  });

  // seq 無しの report は必ず受理されるので、消した表示を題の報告で戻さない (publish_label と同じ session_ended の確認)
  test("SessionEnd の後に遅れて来た SessionTitle は report を送らない", async () => {
    await go("SessionEnd");
    const r = await go("SessionTitle", { title: "遅れた題" });
    expect(r.exitCode, "SessionEnd の後の SessionTitle も exit 0").toBe(0);
    expect(fx.lines(), "SessionEnd の後の SessionTitle は report を送らない").toEqual([]);
  });
});

describe("PostToolUse: 間引いた軽い報告 (題・task/board・label・last_active、gh は叩かない)", () => {
  test("間引きの間隔が経っていれば軽い報告を送る。flags/st/prompt_at は送らず、PR 系は cache が無いので送らない", async () => {
    ptDue();
    const before = utcNow();
    const r = await postTool();
    const after = utcNow();
    expect(r.exitCode, "PostToolUse (due) が exit 0").toBe(0);
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync /), "PostToolUse は pane metadata を送る").toBe(true);
    expect(fx.has(/--display-agent devin: テストタイトル --title テストタイトル/), "PostToolUse は display-agent / navigator title / sname を db の題で出す").toBe(true);
    expect(
      fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync .*--token repo=cfg .*--token branch=work .*--token suuid=sid1 .*--token turns=💬2/),
      "PostToolUse は repo/branch/suuid/turns を送る",
    ).toBe(true);
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-rail .*--token row_name=├📝 テストタイトル .*--token row_uuid=├🆔 sid1/), "PostToolUse の rail report は row_name / row_uuid を送る").toBe(true);
    expect(fx.flagsValues().length, "PostToolUse は flags を送らない (活動は前の報告のまま)").toBe(0);
    expect(fx.paneHas(/--token st=|prompt_at/), "PostToolUse は st / prompt_at を送らない").toBe(false);
    // flags を持たない部分 snapshot に seq を付けると、並行する Stop / UserPromptSubmit の report を herdr が古い seq で捨てる
    // (SessionTitle と同じ)。last_active の report は値と seq の組で送るので新しい値が勝つ
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync .*--seq/), "PostToolUse の pane report に --seq を付けない").toBe(false);
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-rail .*--seq/), "PostToolUse の rail の report にも --seq を付けない").toBe(false);
    expect(
      fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync .*(--token|--clear-token) (pr|prtitle|ci)( |=|$)/),
      "PostToolUse は PR 系 token を cache miss では送らない (clear も含まない)",
    ).toBe(false);
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-rail .*row_pr/), "PostToolUse の rail report は cache miss で row_pr を送らない").toBe(false);
    expect(fx.gh.calls(), "PostToolUse は gh を呼ばない (PR 系は cache のみ)").toEqual([]);
    expectLaNow(before, after, "PostToolUse は last_active を今の UTC に進めて送る");
    expect(
      fx.has(/^pane report-metadata w1:p1 --source ta:devin-last-active --agent devin --seq [0-9]{19} --token last_active=[^ ]+ --clear-token ctx --clear-token cache$/),
      "PostToolUse の last_active は専用 source で ctx/cache を clear する",
    ).toBe(true);
    expect(fx.has(/^workspace /), "PostToolUse は workspace を触らない").toBe(false);
    expect(fx.reportsWithinLimit(), "PostToolUse の report は 16 個以下").toBe(true);
  });

  test("間引き中の PostToolUse は herdr も ccx-agent も呼ばず、間隔が経てば再び送る", async () => {
    ptDue();
    await postTool();
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync /), "前提: 1 回目は報告する").toBe(true);
    fx.ccx.resetCalls();
    await postTool();
    expect(fx.lines(), "間引き中の PostToolUse は herdr を呼ばない").toEqual([]);
    expect(fx.ccx.calls(), "間引き中の PostToolUse は ccx-agent も呼ばない").toEqual([]);
    // 時計の file を古い時刻に書き換える
    ptDue();
    await postTool();
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync /), "interval 経過後の PostToolUse は再び報告する").toBe(true);
  });

  // 間隔は 60 秒。実行の遅れで揺れないよう、境目から 5 秒離す
  test.each([
    [55, false],
    [65, true],
  ])("最後の報告から %d 秒の PostToolUse は、報告する = %p", async (age, sends) => {
    const before = Date.now() / 1000;
    const last = `${before - age}\n`;
    fx.setState("posttool-report", SID, last);
    await postTool();
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync /)).toBe(sends);
    const after = fx.readState("posttool-report", SID);
    if (sends) {
      expect(Number(after), "送ったら時計が今まで進む").toBeGreaterThanOrEqual(before);
      // ミリ秒や未来の値を書くと、以後の PostToolUse がずっと間引かれる
      expect(Number(after), "時計は今より先に進まない").toBeLessThanOrEqual(Date.now() / 1000);
    }
    else expect(after, "送らなければ時計は進まない").toBe(last);
  });

  test("全量 report (UserPromptSubmit) の直後の PostToolUse は間引かれる", async () => {
    // pane_metadata が時計を進める
    await go("UserPromptSubmit", { prompt: "hi" });
    await postTool();
    expect(fx.lines(), "UserPromptSubmit 直後の PostToolUse は間引かれる").toEqual([]);
  });

  test("SessionEnd が pane を消した後に遅れて来た PostToolUse は報告しない", async () => {
    ptDue();
    fx.setState("session-ended", SID, "");
    await postTool();
    expect(fx.lines()).toEqual([]);
  });

  test("session_id が無い PostToolUse は間引きの鍵が無いので報告しない", async () => {
    await fx.run("PostToolUse", { hook_event_name: "PostToolUse", tool_name: "exec" });
    expect(fx.lines()).toEqual([]);
  });

  // turn 中の kaneo attach を Stop を待たずに拾う (この報告の主目的)
  test("PostToolUse は kaneo attach を task/board token と navigator title と rail に出す", async () => {
    fx.kaneoAttach(SID, { number: 7, title: "タスク題", workspaceName: "ws", projectName: "pj", projectSlug: "claude-config" });
    ptDue();
    await postTool();
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync .*--token task=#7 タスク題 .*--token board=ws\/pj/), "PostToolUse は kaneo attach を task/board token に出す").toBe(true);
    expect(fx.has(/--title テストタイトル claude-config#7 📋 ws\/pj #7 タスク題/), "PostToolUse の navigator title は kaneo 参照を含む").toBe(true);
    expect(
      fx.has(/^pane report-metadata w1:p1 --source ta:devin-rail .*--token row_board=├🧩 ws\/pj .*--token row_task=├📋 #7 タスク題/),
      "PostToolUse の rail report は row_task / row_board を出す",
    ).toBe(true);
    expect(fx.gh.calls(), "kaneo 付きでも PostToolUse は gh を呼ばない").toEqual([]);
  });

  // PR 系は gh を叩かず cache file だけ読む
  test("cache hit なら PR を gh 無しで pr/prtitle/ci token と navigator title と row_pr に出す", async () => {
    const key = prCacheKey();
    const xdg = sb.path("xdg");
    fx.writeGhCache(xdg, `pr-${key}.json`, { number: 42, is_draft: false, state: "OPEN", title: "テストPRタイトル", approved: true });
    fx.writeGhCache(xdg, `ci-${key}-42.json`, "FAILURE");
    ptDue();
    await postTool({ env: { XDG_RUNTIME_DIR: xdg } });
    expect(
      fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync .*--token pr=🔀#42 .*--token prtitle=#42 テストPRタイトル .*--token ci=❌/),
      "PostToolUse は cache の PR を gh 無しで pr/prtitle/ci token に出す",
    ).toBe(true);
    expect(fx.has(/--title テストタイトル 🔀#42 テストPRタイトル/), "PostToolUse の navigator title は cache の PR を含む").toBe(true);
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-rail .*--token row_pr=└🔀 #42 テストPRタイトル/), "PostToolUse の rail report は cache の PR を row_pr に出す").toBe(true);
    expect(fx.gh.calls(), "cache hit でも PostToolUse は gh を呼ばない").toEqual([]);
  });

  // cache hit の {} は「PR 無し」の正常結果。clear 経路に乗せ、ci は触らない
  test("cache が「PR 無し」なら pr/prtitle を clear し、ci は触らず、row_pr は絵文字だけ", async () => {
    const xdg = sb.path("xdg");
    fx.writeGhCache(xdg, `pr-${prCacheKey()}.json`, {});
    ptDue();
    await postTool({ env: { XDG_RUNTIME_DIR: xdg } });
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync .*--clear-token pr .*--clear-token prtitle/), "cache が「PR 無し」なら pr/prtitle を clear する").toBe(true);
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync .*(--token|--clear-token) ci( |=|$)/), "ci の cache が無ければ ci token を触らない").toBe(false);
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-rail .*--token row_pr=└🔀( |$)/), "「PR 無し」なら row_pr は絵文字だけ").toBe(true);
  });

  // db の一時障害 (info=None) では題系を触らず、db 不要の値は更新する
  test("db の一時障害の PostToolUse は題系を触らず、repo/suuid は送る", async () => {
    const notadb = sb.write("notadb", "this is not sqlite\n");
    ptDue();
    await postTool({ env: { CHISEL_SESSION_DB: notadb } });
    expect(
      fx.has(/--title|--display-agent|--clear-title|--clear-display-agent|--token sname|--clear-token sname|--token turns|--clear-token turns|--token row_name/),
      "db 一時障害の PostToolUse は題系を触らない",
    ).toBe(false);
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync .*--token repo=cfg .*--token suuid=sid1/), "db 一時障害の PostToolUse でも pane report は出て repo/suuid は送る").toBe(true);
  });

  // label は ccx-agent の declared から publish_label が送る (全量 report と同じ 2 回呼び)
  test("PostToolUse: label があれば ta:devin-label の report で送る", async () => {
    fx.ccx.declared("fix x", "");
    await postTool();
    expectLabelSet("fix x", "PostToolUse: label があれば ta:devin-label の report で label=fix x を送る");
    expectMainNoLabel("PostToolUse (label あり)");
    expectCcxAsked(SID, "PostToolUse");
    expect(fx.reportsWithinLimit(), "PostToolUse (label あり) の report は 16 個以下").toBe(true);
  });
});

describe("label / role は ccx-agent の declared から引く", () => {
  // label は専用の source (ta:devin-label) の report だけが書き、他の report には載せない (書き手を 1 つにして、seq の
  // 違う書き手が古い label で新しい label を上書きしないため)
  test.each(["UserPromptSubmit", "Stop", "SessionStart", "SessionTitle"])("%s: label があれば ta:devin-label の report を 1 本、表示の report の後に送る", async (event) => {
    fx.ccx.declared("fix x", "");
    await go(event);
    expectLabelSet("fix x", `${event}: label があれば ta:devin-label の report で label=fix x を 1 本送る`);
    expectMainNoLabel(`${event} (label あり)`);
    expectCcxAsked(SID, event);
    expect(fx.reportsWithinLimit(), `${event} (label あり) の report は 16 個以下`).toBe(true);
    const label = firstLine(/--source ta:devin-label/);
    if (event === "SessionTitle") {
      // SessionTitle は last_active の report を送らないので、label が表示の report の後に来ることを見る
      const sync = firstLine(/--source ta:devin-sync/);
      expect(sync >= 0 && sync < label, `${event}: label は表示の report の後に送る`).toBe(true);
    } else {
      const la = firstLine(/--source ta:devin-last-active/);
      expect(la >= 0 && la < label, `${event}: label は last_active の report の後に送る`).toBe(true);
    }
  });

  // 聞けないとき (exit 1 / JSON でない / declared が無い・オブジェクトでない) は label に触らず、role の印も付けない
  test.each([
    ["ccx-agent が exit 1 (stdout に値があっても使わない)", () => {
      fx.ccx.declared("fix x", "impl");
      fx.ccx.rc(1);
    }],
    ["ccx-agent の答えが JSON でない", () => fx.ccx.out("not json")],
    ["declared が無い", () => fx.ccx.out("{}")],
    ["declared がオブジェクトでない", () => fx.ccx.out('{"declared":"impl"}')],
    ["答えがオブジェクトでない", () => fx.ccx.out("[]")],
  ] as const)("%s: label の report を送らず (良い label を消さない)、印も付けない", async (desc, setup) => {
    setup();
    await go("UserPromptSubmit");
    expectNoLabel(`${desc}: label の report を送らない (良い label を消さない)`);
    expect(fx.has(/--token sname=テストタイトル( --|$)/), `${desc}: sname は印の無い title`).toBe(true);
    expect(fx.has(/--title テストタイトル --state-label/), `${desc}: navigator title は印の無い title`).toBe(true);
    expectMainNoLabel(desc);
  });

  // 聞けて空なら label を消す。項目ごとに検証し、文字列でない項目は空として扱う (もう一方には響かない)
  test("label も role も空: label を clear し、sname は印の無い title", async () => {
    await go("UserPromptSubmit");
    expectLabelCleared("label も role も空: label を clear する");
    expect(fx.has(/--token sname=テストタイトル( --|$)/), "label も role も空: sname は印の無い title").toBe(true);
  });

  test("declared.label が文字列でない: label を clear し、role の印は付く", async () => {
    fx.ccx.out('{"declared":{"label":5,"role":"impl"}}');
    await go("UserPromptSubmit");
    expectLabelCleared("declared.label が文字列でない: label を clear する");
    expect(fx.has(/--token sname=🔧 テストタイトル( --|$)/), "declared.label が文字列でない: role の印は付く").toBe(true);
  });

  test("declared.role が文字列でない: label は送り、印は付かない", async () => {
    fx.ccx.out('{"declared":{"label":"fix x","role":null}}');
    await go("UserPromptSubmit");
    expectLabelSet("fix x", "declared.role が文字列でない: label は送る");
    expect(fx.has(/--token sname=テストタイトル( --|$)/), "declared.role が文字列でない: 印は付かない").toBe(true);
  });

  test("declared.role の key が無い: label は送る", async () => {
    fx.ccx.out('{"declared":{"label":"fix x"}}');
    await go("UserPromptSubmit");
    expectLabelSet("fix x", "declared.role の key が無い: label は送る");
  });

  test.each([
    ["空白だけの label は clear する", " \t\n ", null],
    ["label の改行・タブは空白 1 つに畳む (label=a b c)", "a\nb\t c", "a b c"],
    // 制御文字を落とした後に残る空白も畳む: 制御文字と空白だけなら clear、間に挟まった制御文字で空白が 2 つ並ばない
    ["制御文字と空白だけの label は clear する", "\u001b \u202e", null],
    ["制御文字を挟んだ空白は 1 つに畳む (label=a b)", "a \u001b b", "a b"],
  ] as const)("%s", async (_, raw, want) => {
    fx.ccx.out(JSON.stringify({ declared: { label: raw, role: "" } }));
    await go("UserPromptSubmit");
    if (want === null) expectLabelCleared(_);
    else expectLabelSet(want, _);
  });

  test("label の ESC は落として送り、role の前後の空白は落として表の印にする", async () => {
    fx.ccx.out(JSON.stringify({ declared: { label: "a\u001b[31mb", role: " impl " } }));
    await go("UserPromptSubmit");
    expectLabelSet("a[31mb", "label の ESC は落として送る");
    expect(fx.has(/--token sname=🔧 テストタイトル( --|$)/), "role の前後に空白がある: 表の印になる").toBe(true);
  });

  test("session_id が無い hook では ccx-agent を呼ばず、label の report も送らない", async () => {
    await fx.run("UserPromptSubmit", { hook_event_name: "UserPromptSubmit" });
    expect(fx.ccx.calls(), "session_id が無い hook では ccx-agent を呼ばない").toEqual([]);
    expectNoLabel("session_id が無い hook では label の report を送らない");
  });

  test("SessionEnd は ccx-agent を呼ばず、ta:devin-label の report (seq 19 桁) で label を clear する", async () => {
    await go("SessionEnd");
    expect(fx.ccx.calls(), "SessionEnd では ccx-agent を呼ばない").toEqual([]);
    expectLabelCleared("SessionEnd は ta:devin-label の report で label を clear する");
    expect(String(fx.labelReports()[0]?.seq ?? ""), "SessionEnd の label の clear は seq (19 桁) を持つ").toMatch(/^\d{19}$/);
  });

  // role の印。表の 5 つは絵文字 1 文字 (navigator title にはその語も添える)
  test.each([
    ["manager", "🧭"],
    ["impl", "🔧"],
    ["research", "🔬"],
    ["review", "🧐"],
    ["ops", "🚒"],
  ])("role %s: sname と navigator title に %s を付け、display-agent には付けない", async (role, mark) => {
    fx.ccx.declared("", role);
    await go("UserPromptSubmit");
    expect(fx.has(new RegExp(`--token sname=${mark} テストタイトル( --|$)`)), `role ${role}: sname token は ${mark} + title`).toBe(true);
    expect(fx.has(new RegExp(`--title ${mark} テストタイトル ${role} --state-label`)), `role ${role}: navigator title は ${mark} + title + role の語`).toBe(true);
    expect(fx.has(/--display-agent devin: テストタイトル --title/), `role ${role}: display-agent は印の無い title`).toBe(true);
    expectMainNoLabel(`role ${role}`);
  });

  // 表に無い値は 🎭<role> で語は添えない
  test("表に無い role foo: 🎭foo を付け、foo の語は足さない", async () => {
    fx.ccx.declared("", "foo");
    await go("UserPromptSubmit");
    expect(fx.has(/--token sname=🎭foo テストタイトル( --|$)/), "表に無い role foo: sname token は 🎭foo + title").toBe(true);
    expect(fx.has(/--title 🎭foo テストタイトル --state-label/), "表に無い role foo: navigator title は 🎭foo + title だけで foo の語を足さない").toBe(true);
    expect(fx.has(/--display-agent devin: テストタイトル --title/), "表に無い role foo: display-agent は印の無い title").toBe(true);
  });

  test("label と role が両方ある Stop: sname に印、label の report に label", async () => {
    fx.ccx.declared("fix x", "impl");
    await go("Stop");
    expect(fx.has(/--token sname=🔧 テストタイトル( --|$)/), "label と role が両方ある Stop: sname に印").toBe(true);
    expectLabelSet("fix x", "label と role が両方ある Stop: ta:devin-label の report に label");
  });

  // label は公開の直前に読み直す。hook の途中で auto-label が書いた新しい label を、hook の始めに読んだ古い値で上書きしないため。
  // 1 回目 (role 用) と 2 回目 (label 用) で違う label を返し、2 回目の値が載ることを見る
  test("Stop の途中で label が変わったら、後から読んだ label を送る", async () => {
    fx.ccx.outAt(1, JSON.stringify({ declared: { label: "old step", role: "impl" } }));
    fx.ccx.outAt(2, JSON.stringify({ declared: { label: "new step", role: "impl" } }));
    await go("Stop");
    expectLabelSet("new step", "Stop の途中で label が変わった: 後から読んだ label を送る");
    expect(fx.has(/label=old step/), "Stop の途中で label が変わった: 先に読んだ label は送らない").toBe(false);
  });

  test("title が無い session は印だけが sname になる", async () => {
    withDb(fx.db, (db) => db.run("insert into sessions values(?, ?, 1, 1)", ["sid-notitle", ""]));
    fx.ccx.declared("", "impl");
    await fx.run("UserPromptSubmit", { session_id: "sid-notitle", hook_event_name: "UserPromptSubmit" });
    expect(fx.has(/--token sname=🔧( --|$)/), "title が無く role だけある session: sname token は印だけ").toBe(true);
    expect(fx.has(/--title 🔧 impl --state-label/), "title が無く role だけある session: navigator title は印 + role の語").toBe(true);
    expect(fx.has(/--clear-display-agent/), "title が無く role だけある session: display-agent は clear").toBe(true);
  });
});

describe("`herdr _label <sid>` (bin/claude-auto-label が label を書いた後に呼ぶ)", () => {
  // herdr の pane の agent session がその sid のときだけ、ta:devin-label の report で label を送る。
  // 終了コード 0 = 送った、2 = 送らなかった (持ち主が違う・終了済み・ccx-agent に聞けない)、1 = 送りに失敗
  const paneGets = () => fx.lines().filter((l) => l === `pane get ${PANE}`).length;
  beforeEach(() => {
    fx.ccx.declared("fix x", "impl");
    fx.herdr.paneGet(paneOwnerJson(SID));
  });

  test("pane の agent session が sid なら label を送って exit 0", async () => {
    const r = await fx.runChild("_label", SID);
    expect(r.exitCode, "_label: 送ったら exit 0").toBe(0);
    expectLabelSet("fix x", "_label: pane の agent session が sid なら label を送る");
    expect(paneGets(), "_label: herdr pane get <pane> を 1 回引く").toBe(1);
    expectCcxAsked(SID, "_label", 1);
    expect(fx.paneHas(/--source ta:devin-(sync|last-active)/), "_label: 表示の report や last_active の report は送らない").toBe(false);
  });

  test.each([
    ["pane の agent session が別の id", () => fx.herdr.paneGet(paneOwnerJson("other-sid"))],
    ["herdr pane get が失敗したら、JSON が出ていても", () => fx.herdr.paneGet(paneOwnerJson(SID), 1)],
    ["pane get が JSON でなければ", () => fx.herdr.paneGet("not json")],
    ["pane に agent_session が無ければ", () => fx.herdr.paneGet('{"id":"cli:pane:get","result":{"pane":{"id":"w1:p1"}},"type":"pane_info"}')],
    ["ccx-agent に聞けなければ", () => fx.ccx.rc(1)],
  ] as const)("_label: %s 送らずに exit 2", async (_, setup) => {
    setup();
    const r = await fx.runChild("_label", SID);
    expectNoLabel(`_label: ${_} 送らない`);
    expect(r.exitCode).toBe(2);
  });

  test("_label: HERDR_PANE_ID が無ければ pane も引かずに exit 2", async () => {
    const r = await fx.runChild("_label", SID, { pane: "none" });
    expectNoLabel("_label: HERDR_PANE_ID が無ければ送らない");
    expect(r.exitCode, "_label: HERDR_PANE_ID が無ければ exit 2").toBe(2);
    expect(fx.lines().filter((l) => l.startsWith("pane get")).length, "_label: HERDR_PANE_ID が無ければ pane も引かない").toBe(0);
  });

  test("_label: HERDR_ENV が無ければ送らずに exit 2", async () => {
    const r = await fx.runChild("_label", SID, { pane: "noenv" });
    expectNoLabel("_label: HERDR_ENV が無ければ送らない");
    expect(r.exitCode).toBe(2);
  });

  // SessionEnd の後は、遅れて来た公開が消した label を戻さない。SessionStart で戻れば送れる
  test("_label: SessionEnd の後は送らず exit 2、SessionStart で終了印が外れたら送る", async () => {
    await go("SessionEnd");
    const r = await fx.runChild("_label", SID);
    expectNoLabel("_label: SessionEnd の後は送らない");
    expect(r.exitCode, "_label: SessionEnd の後は exit 2").toBe(2);
    await go("SessionStart");
    await fx.runChild("_label", SID);
    expectLabelSet("fix x", "_label: SessionStart で終了印が外れたら送る (負のコントロール)");
  });

  // 送信の失敗だけを exit 1 にする (bin/claude-auto-label がログで失敗を見分ける)
  test("_label: label の report が失敗したら exit 1", async () => {
    fx.herdr.reportRc(1);
    const r = await fx.runChild("_label", SID);
    expect(r.exitCode).toBe(1);
  });

  // SessionEnd の label の clear の seq は SessionEnd の hook の入口の seq で、同じ SessionEnd の ta:devin-sync の report の seq と
  // 同じ。その後に始まる同じ sid の SessionStart (resume) の公開は、それより大きい seq で送る (clear が再開した label を消さない)
  test("SessionEnd の label の clear の seq は入口の seq で、その後の SessionStart の公開はそれより大きい seq で送る", async () => {
    await go("SessionEnd");
    const sync = fx.reports({ source: "ta:devin-sync" })[0]?.seq;
    const clear = fx.labelReports()[0]?.seq;
    expect(
      sync !== undefined && clear === sync,
      `SessionEnd の label の clear の seq は、同じ SessionEnd の ta:devin-sync の report の seq (hook の入口の seq) と同じ (sync ${sync} / clear ${clear})`,
    ).toBe(true);
    await go("SessionStart");
    const resume = fx.labelReports().find((c) => tokenOf(c, "label") === "fix x")?.seq;
    expect(
      resume !== undefined && clear !== undefined && resume > clear,
      `SessionEnd の後に始まった SessionStart の公開は、その SessionEnd の clear より大きい seq で送る (clear ${clear} / 公開 ${resume})`,
    ).toBe(true);
  });

  // SessionEnd の入口より前に始まった公開 (ccx-agent を読んでいる間に SessionEnd が来た) の seq は、SessionEnd の clear より小さい
  // (seq は終了の確認と ccx-agent の読みの前に取る。公開が後から届いても、herdr は古い seq を捨てる)。
  // ccx-agent が答えるのを止めている間に SessionEnd を走らせ、終わってから答えさせる。ccx-agent の持ち時間は bin/devin-herdr の中で 1 秒
  test("ccx-agent を読んでいる間に SessionEnd が来た公開の seq は clear より小さい", async () => {
    fx.ccx.declared("fix x", "");
    fx.ccx.resetCalls();
    fx.resetCalls();
    fx.ccx.hold(true);
    const bg = fx.startChild("_label", SID);
    const reading = await waitFor(() => fx.ccx.calls().length > 0, 3000, 10);
    expect(reading, "公開が ccx-agent を読み始めた (前提)").toBe(true);
    // run は herdr の記録を消す。公開の pane get は消えるが、見たいのは label の report だけ
    await go("SessionEnd");
    fx.ccx.release();
    const rc = await bg.exited;
    fx.ccx.hold(false);
    expect(rc, "止めていた公開は送り終えて exit 0").toBe(0);
    const set = fx.labelReports().find((c) => tokenOf(c, "label") === "fix x")?.seq;
    const clear = fx.labelReports().find((c) => c.clears.includes("label"))?.seq;
    expect(set !== undefined && clear !== undefined && set < clear, `読んでいる間に SessionEnd が来た公開の seq は clear より小さい (公開 ${set} / clear ${clear})`).toBe(true);
  });
});

describe("`herdr _owns <sid>` (bin/claude-auto-label の入口から同期で呼ぶ。0 = この Devin の pane、2 = 違う)", () => {
  beforeEach(() => fx.herdr.paneGet(paneOwnerJson(SID)));

  test("pane の agent session が sid なら owned を出して exit 0、report は送らない", async () => {
    const r = await fx.runChild("_owns", SID);
    expect(r.exitCode, "_owns: pane の agent session が sid なら exit 0").toBe(0);
    // auto-label は exit code ではなくこれで通す
    expect(r.stdout.trimEnd(), "_owns: 自分の pane なら owned を出す").toBe("owned");
    expectNoLabel("_owns: report は何も送らない");
    expect(fx.lines(), "_owns: herdr は pane get の 1 回だけ").toEqual([`pane get ${PANE}`]);
    expect(fx.ccx.calls(), "_owns: ccx-agent も呼ばない").toEqual([]);
  });

  test("_owns: pane の agent session が別の id なら exit 2 で owned を出さない", async () => {
    fx.herdr.paneGet(paneOwnerJson("other-sid"));
    const r = await fx.runChild("_owns", SID);
    expect(r.exitCode).toBe(2);
    expect(r.stdout, "_owns: 別の id なら owned を出さない").toBe("");
  });

  test.each([
    ["herdr pane get が失敗したら (一致する JSON が出ていても)", () => fx.herdr.paneGet(paneOwnerJson(SID), 1)],
    ["pane get が JSON でなければ", () => fx.herdr.paneGet("not json")],
    ["pane に agent_session が無ければ", () => fx.herdr.paneGet('{"id":"cli:pane:get","result":{"pane":{"id":"w1:p1"}},"type":"pane_info"}')],
  ] as const)("_owns: %s exit 2", async (_, setup) => {
    setup();
    const r = await fx.runChild("_owns", SID);
    expect(r.exitCode).toBe(2);
  });

  test.each([
    ["HERDR_PANE_ID が無ければ", "none"],
    ["HERDR_ENV が無ければ", "noenv"],
  ] as const)("_owns: %s exit 2", async (_, pane) => {
    const r = await fx.runChild("_owns", SID, { pane });
    expect(r.exitCode).toBe(2);
  });

  // -p の除外はここだけが持つ。偽の devin の直接の子として走らせる (本番の同期の入口と同じ祖先の形)
  test("_owns: devin -p の子では、pane の agent session が一致していても exit 2", async () => {
    const r = await fx.runChild("_owns", SID, { prefix: [fx.fakeDevin(), "-p"] });
    expect(r.exitCode).toBe(2);
  });

  test("_owns: -p の無い devin の下では exit 0 (対照)", async () => {
    const r = await fx.runChild("_owns", SID, { prefix: [fx.fakeDevin()] });
    expect(r.exitCode).toBe(0);
  });

  // auto-label の入口が同期で待つので、待つ時間に上限がある
  test("_owns: pane get に 1.5 秒かかっても、待って owned を出す", async () => {
    sb.stub("herdr", { body: `sleep 1.5\nprintf '%s' ${shq(paneOwnerJson(SID))}` });
    const r = await fx.runChild("_owns", SID);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("owned\n");
  });

  test(
    "_owns: pane get が固まったら、4 秒以内に exit 2 で返る",
    async () => {
      sb.stub("herdr", { body: "exec sleep 30" });
      const r = await fx.runChild("_owns", SID);
      expect(r.exitCode).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.durationMs).toBeLessThan(4000);
      expect(fx.lines(), "pane get は呼んでいる").toEqual([`pane get ${PANE}`]);
    },
    15_000,
  );
});

describe("workspace の rename は、前に成功した名前と同じなら叩かない", () => {
  const renames = () => fx.lines().filter((l) => l.startsWith("workspace rename"));
  const again = (env: Record<string, string> = {}) => go("UserPromptSubmit", {}, { keepCache: true, env });

  test("同じ workspace の同じ title は 1 度だけ。workspace か title が変われば rename する", async () => {
    await go("UserPromptSubmit");
    expect(renames()).toEqual(["workspace rename w1 テストタイトル"]);
    await again();
    expect(renames()).toEqual([]);
    expect(fx.has(/^workspace report-metadata w1 /), "workspace の report は出る").toBe(true);
    await again({ HERDR_WORKSPACE_ID: "w2" });
    expect(renames()).toEqual(["workspace rename w2 テストタイトル"]);
    await again();
    expect(renames(), "w2 の後に戻っても、w1 の名前は覚えている").toEqual([]);
    withDb(fx.db, (db) => db.run("update sessions set title='別の題' where id='sid1'"));
    await again();
    expect(renames()).toEqual(["workspace rename w1 別の題"]);
  });

  test("rename に失敗した title は覚えず、次の hook でもう 1 度叩く", async () => {
    sb.stub("herdr", { body: `[ "$1 $2" = "workspace rename" ] && exit 1\nexit 0` });
    await go("UserPromptSubmit");
    expect(renames()).toEqual(["workspace rename w1 テストタイトル"]);
    await again();
    expect(renames()).toEqual(["workspace rename w1 テストタイトル"]);
  });
});

describe("done marker: flag file がある session は $flags の 2 枠目 (スコープ) に 🏁", () => {
  // flag file は ${XDG_STATE_HOME:-~/.local/state}/devin/session-done/<sid> (空ファイル)。
  // run は XDG_STATE_HOME= (空) を渡すので HOME 基準の ~/.local/state を見る
  const setDone = (sid: string, on: boolean) => fx.setState("session-done", sid, on ? "" : null);

  // UserPromptSubmit は done でも 🏃 (done の後に新しく入力した = 作業中。Claude と同じ優先)
  test("done flag あり + UserPromptSubmit: 活動は 🏃、スコープは 🏁、st=6", async () => {
    setDone(SID, true);
    await fx.run("UserPromptSubmit", { session_id: SID });
    expectFlags("workdone", "done flag あり + UserPromptSubmit: 活動は 🏃、スコープは 🏁");
    expect(fx.paneHas(/--token st=6( |$)/), "done flag あり + UserPromptSubmit: st=6").toBe(true);
    expect(fx.paneHas(/--clear-token st( |$)/), "done flag あり + UserPromptSubmit: st を clear しない").toBe(false);
  });

  test("done flag あり + Stop (理由なし): 活動は ❔、スコープは 🏁、st=7、他の token は通常どおり", async () => {
    setDone(SID, true);
    await fx.run("Stop", { session_id: SID });
    expectFlags("doneunk", "done flag あり + Stop (理由なし): 活動は ❔、スコープは 🏁");
    expect(fx.paneHas(/--token st=7( |$)/), "done flag あり + Stop: st=7 を送る").toBe(true);
    expect(fx.paneHas(/--clear-token st( |$)/), "done flag あり + Stop: st を clear しない").toBe(false);
    const n = fx.reports({ scope: "pane", source: "ta:devin-sync" }).reduce((s, c) => s + tokenCount(c), 0);
    expect(n >= 1 && n <= 16, `done でも pane report の token set+clear は 16 個以内 (実際 ${n})`).toBe(true);
    expect(
      fx.has(/--token repo=cfg .*--token branch=work .*--token sname=テストタイトル .*--token suuid=sid1 .*--token turns=💬2 .*--token flags=/),
      "done でも他 token は通常どおり",
    ).toBe(true);
  });

  test.each(["Stop", "SessionStart"])("%s でも done flag でスコープに 🏁 (活動は ❔)、st=7", async (event) => {
    setDone(SID, true);
    await go(event);
    expectFlags("doneunk", `${event} でも done flag でスコープに 🏁 (活動は ❔)`);
    expect(fx.paneHas(/--token st=7( |$)/), `${event} + done flag: st=7`).toBe(true);
  });

  // SessionEnd は flag file が残っていても flags を空に戻す (🏁 を終了した pane に残さない。flag file は resume を跨いで残り、
  // 次の report で 🏁 が送り直される)
  test("SessionEnd は done flag があっても flags を空に戻し、flag file は残す", async () => {
    setDone(SID, true);
    await go("SessionEnd");
    expectFlags("empty", "SessionEnd は done flag があっても flags を空に戻す");
    expect(existsSync(fx.statePath("session-done", SID)), "SessionEnd 後も done flag file は残る").toBe(true);
    await fx.run("UserPromptSubmit", { session_id: SID });
    expectFlags("workdone", "SessionEnd の後の次 report で 🏁 が送り直される");
  });

  // flag は session 毎: 別 sid の flag file は効かない
  test("別 session の done flag は効かない", async () => {
    setDone("sid-other", true);
    await fx.run("UserPromptSubmit", { session_id: SID });
    expectFlags("work", "別 session の done flag が無くても UserPromptSubmit は 🏃");
    for (const event of ["Stop", "SessionStart"]) {
      await fx.run(event, { session_id: SID });
      expectFlags("unk", `別 session の done flag は効かない (${event} は done でなければ ❔)`);
      expect(fx.paneHas(/--token st=3( |$)/), `${event} + done flag 無し: st=3`).toBe(true);
      expect(fx.paneHas(/--clear-token st( |$)/), `${event} + done flag 無し: st を clear しない`).toBe(false);
    }
  });

  // sid はファイル名に使うので sanitize する (devin-session-done と同じ規則)
  test("sid の / は _ に sanitize して flag を引く", async () => {
    setDone("a_b", true);
    await fx.run("Stop", { session_id: "a/b" });
    expectFlags("doneunk", "sid の / は _ に sanitize して flag を引く");
  });

  // XDG_STATE_HOME があればそちらを見る (devin-session-marker と同じ規約)
  test("XDG_STATE_HOME 配下の flag でも done", async () => {
    const xdgState = sb.path("xdgstate");
    sb.write("xdgstate/devin/session-done/sid1", "");
    expect(fx.statePath("session-done", SID, xdgState)).toBe(sb.path("xdgstate", "devin", "session-done", "sid1"));
    const r = await fx.run("Stop", { session_id: SID }, { env: { XDG_STATE_HOME: xdgState } });
    expectFlags("doneunk", "XDG_STATE_HOME 配下の flag でも done");
    expect(r.exitCode, "XDG_STATE_HOME の flag でも exit 0").toBe(0);
  });
});

describe("title が無い session: display/title/sname は clear、他は送る", () => {
  const makeNoTitleDb = () => {
    const path = sb.path("sessions2.db");
    const now = Math.floor(Date.now() / 1000);
    withDb(path, (db) => {
      db.run("create table sessions(id text primary key, title text, created_at integer, last_activity_at integer)");
      db.run("create table prompt_history(session_id text, is_shell integer)");
      db.run("insert into sessions values('notitle', '', ?, ?)", [now - 60, now]);
    });
    return path;
  };

  test("title 無しなら display-agent / title / sname を clear し、workspace rename もしない", async () => {
    const db = makeNoTitleDb();
    await fx.run("UserPromptSubmit", { session_id: "notitle" }, { env: { CHISEL_SESSION_DB: db } });
    expect(fx.has(/--clear-display-agent --clear-title/), "title 無しなら clear-display-agent/clear-title").toBe(true);
    expect(fx.has(/--clear-token sname/), "title 無しなら sname は clear-token").toBe(true);
    expect(fx.has(/^workspace rename/), "title 無しなら workspace rename も呼ばない").toBe(false);
    expect(fx.has(/--token repo=cfg .*--token branch=work .*--token suuid=notitle .*--token flags=/), "repo/branch/suuid/flags は送る").toBe(true);
    expectFlags("work", "title 無しの flags は 🏁 無し (done 未作成・prstate=🔨)");
  });

  // sid の解決は title に依存しない
  test("title が無くても done flag は読まれる", async () => {
    const db = makeNoTitleDb();
    fx.setState("session-done", "notitle", "");
    await fx.run("UserPromptSubmit", { session_id: "notitle" }, { env: { CHISEL_SESSION_DB: db } });
    expectFlags("workdone", "title 無しでも done flag で 🏁");
  });
});
