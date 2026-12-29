// herdr の sidebar への metadata。描画の外に出る副作用なので、偽の herdr が受けた引数と /tmp の枠のファイルを見る
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Sandbox, shq, type StubCall } from "../../lib/sandbox.ts";
import { Box, type StatuslineInput } from "../../lib/statusline-helpers.ts";

// pane はテストごとに変える。/tmp の枠のファイルと差分キャッシュは pane の名前を含むので、決め打ちにすると
// テスト同士・並走する spec の実行・本物の pane (w1:p2 など) と取り合う。本物の pane の形と同じく : を含める
const newPaneId = (): string => `spec:${randomUUID().slice(0, 12)}`;
/** /tmp の名前に入る pane の部分 (英数字以外を _ に) */
const paneKey = (pane: string): string => pane.replace(/[^A-Za-z0-9]/g, "_");

let box: Box;
let PANE: string;
let env: { HERDR_PANE_ID: string };
beforeEach(() => {
  box = new Box(new Sandbox());
  PANE = newPaneId();
  env = { HERDR_PANE_ID: PANE };
  // pane の名前で /tmp に置かれたもの (枠・差分キャッシュ・ロック) も dispose で消す
  box.track(paneKey(PANE));
});
afterEach(() => box.dispose());

const reports = (source: string): StubCall[] =>
  box.sb.calls("herdr").filter((c) => c.argv[0] === "pane" && c.argv[1] === "report-metadata" && c.argv[c.argv.indexOf("--source") + 1] === source);
/** --token k=v を { k: v } に、--clear-token k を { k: null } にする */
const tokens = (c: StubCall | undefined): Record<string, string | null> => {
  const out: Record<string, string | null> = {};
  const a = c?.argv ?? [];
  for (let i = 0; i < a.length; i++) {
    const v = a[i + 1] ?? "";
    if (a[i] === "--token") out[v.slice(0, v.indexOf("="))] = v.slice(v.indexOf("=") + 1);
    if (a[i] === "--clear-token") out[v] = null;
  }
  return out;
};
/**
 * 描画をまたいで report の数を数えるテスト用の入力。transcript が無いと prompt cache の期限 (🔥→HH:MM) が
 * 描画時刻から決まり、2 回の描画が分の境目をまたぐと値が変わって送り直す。最後のリクエストの時刻を固定して止める
 */
const steadyInput = (fields: StatuslineInput = {}) => {
  const t = box.sb.path(`t-${randomUUID().slice(0, 8)}.jsonl`);
  writeFileSync(t, `${JSON.stringify({ type: "user", timestamp: new Date(Date.now() - 60_000).toISOString() })}\n`);
  return box.input({ transcript_path: t, ...fields });
};
const titleOf = (c: StubCall | undefined): string | undefined => {
  const a = c?.argv ?? [];
  const i = a.indexOf("--title");
  return i < 0 ? undefined : a[i + 1];
};

describe("statusline の report", () => {
  test("自分の pane に session の値を token で送り、空の値は clear する", async () => {
    box.sb.stub("herdr");
    const i = box.input({ session_name: "nm", context_window: { used_percentage: 42 } });
    writeFileSync(`/tmp/claude-session-${i.session_id}-turns`, "7");
    await box.render(i, { env });
    const [c] = reports("statusline");
    expect(c?.argv.slice(0, 3)).toEqual(["pane", "report-metadata", PANE]);
    const t = tokens(c);
    expect(t).toMatchObject({
      suuid: i.session_id,
      sname: "nm",
      ctx: "🫙42%",
      turns_n: "000007",
      elapsed_n: "00000000",
      pr: null,
      ci: null,
      branch: null,
      prtitle: null,
      task: null,
      board: null,
      label: null,
    });
    expect(t.turns).toMatch(/^💬7 ⏱-?\d+s$/);
    expect(t.cache).toMatch(/^🔥→\d+\/\d+ \d\d:\d\d$/);
    expect(titleOf(c)).toBe("nm");
  });

  test("1 回の report は 16 token まで (超えると herdr が丸ごと拒む)", async () => {
    box.sb.stub("herdr");
    await box.render(box.input({ session_name: "nm" }), { env });
    // 呼ばれなければ下の loop は何も見ない。statusline の 1 回と statusline-rail の 2 回 (rail_* の clear と row_*)
    expect(reports("statusline").length).toBe(1);
    expect(reports("statusline-rail").length).toBe(2);
    expect(box.sb.calls("herdr").length).toBe(3);
    for (const c of box.sb.calls("herdr")) {
      expect(c.argv.filter((a) => a === "--token" || a === "--clear-token").length).toBeLessThanOrEqual(16);
    }
  });

  test("値が変わらなければ送り直さない。名前が変われば送る", async () => {
    box.sb.stub("herdr");
    const i = steadyInput({ session_name: "a" });
    await box.render(i, { env });
    await box.render(i, { env });
    expect(reports("statusline").length).toBe(1);
    await box.render({ ...i, session_name: "b" }, { env });
    expect(reports("statusline").length).toBe(2);
    expect(tokens(reports("statusline")[1]).sname).toBe("b");
  });

  test("title は role + 名前 / role の語 / kaneo の slug#番号 / タスク の順", async () => {
    box.sb.stub("herdr");
    box.sb.stub("ccx-agent", { stdout: JSON.stringify({ declared: { role: "impl", label: "doing" } }) });
    const i = box.input({ session_name: "nm" });
    const store = join(box.sb.home, ".config", "kaneo", "sessions");
    mkdirSync(store, { recursive: true });
    writeFileSync(join(store, `${i.session_id}.json`), JSON.stringify({ number: 12, title: "T", workspaceName: "W", projectName: "P", projectSlug: "p" }));
    await box.render(i, { env });
    const c = reports("statusline")[0];
    expect(titleOf(c)).toBe("🔧 nm impl p#12 📋 W/P #12 T");
    expect(tokens(c)).toMatchObject({ sname: "🔧 nm", task: "#12 T", board: "W/P", label: "doing" });
  });

  test("HERDR_PANE_ID が無ければ herdr を呼ばない", async () => {
    box.sb.stub("herdr");
    await box.render(box.input());
    expect(box.sb.calls("herdr")).toEqual([]);
  });
});

describe("statusline-rail の report (row_*)", () => {
  test("旧 rail_* を消してから row_* を送る", async () => {
    box.sb.stub("herdr");
    const i = box.input({ session_name: "nm" });
    await box.render(i, { env });
    const rail = reports("statusline-rail");
    expect(rail.length).toBe(2);
    expect(Object.keys(tokens(rail[0])).sort()).toEqual(
      ["rail_agent", "rail_board", "rail_git", "rail_label", "rail_name", "rail_pr", "rail_task", "rail_uuid"].sort(),
    );
    expect(tokens(rail[1])).toEqual({
      row_agent: "├💻 claude",
      row_git: "├🐙 nonexistent",
      row_board: "├🧩",
      row_task: "├📋",
      row_name: "├📝 nm",
      row_label: "├👉",
      row_uuid: `├🆔 ${i.session_id}`,
      row_pr: "└🔀",
      mid: "├",
      last: "└",
    });
  });

  test("row_git は project_dir の名前を短くしたもの (claude-config → cfg)", async () => {
    box.sb.stub("herdr");
    await box.render(box.input({ workspace: { current_dir: "/x/claude-config2/sub", project_dir: "/x/claude-config2/" } }), { env });
    expect(tokens(reports("statusline-rail")[1]).row_git).toBe("├🐙 cfg2");
  });

  test("rail_* を消せなければ row_* を送らず、次の描画で送り直す", async () => {
    // rail_agent を消す report を 1 回目だけ失敗させる (2 回目からは通す)
    const failed = box.sb.path("rail-failed-once");
    box.sb.stub("herdr", {
      body: `case " $* " in *" rail_agent "*) [ -e ${shq(failed)} ] || { : > ${shq(failed)}; exit 1; } ;; esac; exit 0`,
    });
    const i = steadyInput({ session_name: "nm" });
    await box.render(i, { env });
    // 1 回目: clear が失敗したので row_* は送らない
    expect(reports("statusline-rail").length).toBe(1);
    expect(Object.keys(tokens(reports("statusline-rail")[0]))).toContain("rail_agent");
    expect(reports("statusline-rail").some((c) => "row_agent" in tokens(c))).toBe(false);
    // 2 回目: 値は変わっていないが、届かなかった分を送り直す (statusline も rail の clear も row_* も)
    await box.render(i, { env });
    expect(reports("statusline").length).toBe(2);
    const rail = reports("statusline-rail");
    expect(rail.length).toBe(3);
    expect(Object.keys(tokens(rail[1])).sort()).toEqual(
      ["rail_agent", "rail_board", "rail_git", "rail_label", "rail_name", "rail_pr", "rail_task", "rail_uuid"].sort(),
    );
    expect(tokens(rail[2])).toMatchObject({ row_agent: "├💻 claude", row_name: "├📝 nm", row_uuid: `├🆔 ${i.session_id}` });
    // 届いた後は、値が変わらなければもう送らない
    await box.render(i, { env });
    expect(reports("statusline-rail").length).toBe(3);
  });
});

describe("$flags の枠のファイル (/tmp/claude-herdr-slots-<id>-<pane>)", () => {
  const slots = (sid: string) => readFileSync(`/tmp/claude-herdr-slots-${sid}-${paneKey(PANE)}`, "utf8");
  const EMPTY = "⠀⠀";

  test("agent に聞けないと 📡 と ？ (pin / retro が分からない)、RC が無ければ ？", async () => {
    box.sb.stub("herdr");
    const i = box.input();
    await box.render(i, { env });
    expect(slots(i.session_id)).toBe("📡？？🔨？");
  });

  test("立っていない枠は空き (U+2800 x2)、pin は 📌、retro は 1 字の絵文字", async () => {
    box.sb.stub("herdr");
    box.sb.stub("ccx-agent", { stdout: JSON.stringify({ declared: { metadata: { pinned: "1", "retro-fork": "partial" } } }) });
    const i = box.input();
    await box.render(i, { env });
    expect(slots(i.session_id)).toBe(`${EMPTY}📌📙🔨？`);
  });

  test.each([
    ["🔗", "🔗"],
    ["-", "🔌"],
    ["off", EMPTY],
  ])("rc-status %s → 末尾の枠 %s", async (rc, slot) => {
    box.sb.stub("herdr");
    box.sb.stub("ccx-agent", { stdout: JSON.stringify({ declared: {} }) });
    box.sb.stub("rc-status", { stdout: rc });
    const i = box.input();
    // RC の値は裏で取るので、枠が埋まるまで描き直す
    await box.renderUntil(i, () => slots(i.session_id).endsWith(slot), { env });
    expect(slots(i.session_id)).toBe(`${EMPTY}${EMPTY}${EMPTY}🔨${slot}`);
  });

  test("herdr が無い機械では枠のファイルも作らない", async () => {
    const i = box.input();
    await box.render(i, { env });
    expect(() => slots(i.session_id)).toThrow();
  });
});
