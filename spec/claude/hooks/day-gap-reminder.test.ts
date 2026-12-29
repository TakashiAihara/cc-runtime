// day-gap-reminder: 直前の人のプロンプトから 1 日以上空いた最初の人のプロンプトでだけ 1 行出す。
// claude-config の tests/day-gap-reminder.sh を外から叩く形に移したもの。最後の 1 件 (settings.json の UserPromptSubmit に
// 1 本だけ配線されていること) は hook の外の確かめなので移していない (配線は wiring.test.ts が見る)。
// それに加えて、時刻の読み (TZ による時差の無い timestamp の読み・時差つきの timestamp) と状態ファイルの書き方を見る。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { nested } from "../../lib/py-gate.ts";
import { run } from "../../lib/run.ts";
import { Sandbox } from "../../lib/sandbox.ts";
import { bunOnly, hookCommand } from "../../lib/targets.ts";

let sb: Sandbox;
let sid = 0;
beforeEach(() => {
  sb = new Sandbox();
});
afterEach(() => sb.dispose());

const stateHome = () => sb.path("state");
const sdir = () => sb.path("state", "claude-day-gap");
const tPath = () => sb.path("t.jsonl");
const newsid = () => {
  sid++;
};
const statePathOf = (n = sid) => `${sdir()}/s${n}`;

/** 現在から h 時間前の ISO 時刻 (UTC, Z) */
const ago = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
/** 現在から h 時間前の UTC の壁時計を、時差を付けずに書いたもの */
const agoNaive = (h: number) => ago(h).replace(/\.\d{3}Z$/, "");
const nowSec = () => Date.now() / 1000;
const line = (o: unknown) => `${JSON.stringify(o)}\n`;
const human = (ts: string | undefined, content: unknown = "前の質問", extra: Record<string, unknown> = {}) =>
  line({ type: "user", ...(ts === undefined ? {} : { timestamp: ts }), ...extra, message: { role: "user", content } });

/** 直前の人の発言から h 時間。間に人でない記録を、新しい時刻で挟む (day-gap-reminder.sh の mk) */
function mk(h: number, ts = ago(h)): void {
  const recent = ago(0.1);
  writeFileSync(
    tPath(),
    human(ts) +
      line({ type: "assistant", timestamp: recent, message: { content: [{ type: "text", text: "答え" }] } }) +
      human(recent, [{ type: "tool_result", content: "ok" }]) +
      human(recent, "meta", { isMeta: true }) +
      human(recent, "sub", { isSidechain: true }) +
      human(recent, "summary", { isCompactSummary: true }) +
      human(recent, "<task-notification>done</task-notification>", { origin: { kind: "task-notification" } }) +
      human(recent, "heartbeat", { origin: { kind: "channel" } }) +
      human(recent, "from peer", { origin: { kind: "peer" } }),
  );
}

const hookRaw = (stdin: string | object, env: Record<string, string | undefined> = {}) =>
  run(sb, hookCommand(sb, "day-gap-reminder"), { stdin, env: { XDG_STATE_HOME: stateHome(), ...env } });
/** prompt は JSON の値 (省略時は人の入力) */
const go = (prompt: unknown = "今の質問", env: Record<string, string | undefined> = {}) =>
  hookRaw({ session_id: `s${sid}`, transcript_path: tPath(), prompt }, env);
const has = (out: string) => out.includes("[day-gap]");
const writeState = (value: string, n = sid) => {
  mkdirSync(sdir(), { recursive: true });
  writeFileSync(statePathOf(n), value);
};

const HB = '<channel source="ccx" kind="heartbeat">\nheartbeat\n</channel>';
const TN = "<task-notification>\n<task-id>x</task-id>\n</task-notification>";

const MSG = (days: number, stall: boolean) =>
  `[day-gap] 直前のユーザー発言から ${days} 日以上空いている (再開扱い)。` +
  "最初の報告の前に `retro-metrics` を流して `behind` と開始後の変更を読み、保留項目は「変化なし」に畳まず全文出す。" +
  (stall ? "2 週間以上止まった作業なので、このセッションで続けず、範囲を issue / kaneo に書き直して新しいセッションで始める案を推奨にする (USER.md)。" : "") +
  "\n";

describe("day-gap-reminder: transcript を読む最初の 1 回", () => {
  test("30 時間空くと出す (文面まで)", async () => {
    newsid();
    mk(30);
    const r = await go();
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, MSG(1, false), ""]);
  });

  // 外側の object が 1 段なので、payload 全体で 9998 段
  bunOnly("9998 段の入れ子を含む payload でも出す", async () => {
    newsid();
    mk(30);
    const head = JSON.stringify({ session_id: `s${sid}`, transcript_path: tPath(), prompt: "今の質問" }).slice(0, -1);
    expect((await hookRaw(`${head},"x":${nested(9997)}}`)).stdout).toBe(MSG(1, false));
  });

  test("日数を数える", async () => {
    newsid();
    mk(80);
    expect((await go()).stdout).toBe(MSG(3, false));
  });

  test("23 時間なら黙る", async () => {
    newsid();
    mk(23);
    expect((await go()).stdout).toBe("");
  });

  test("24 時間を少し超えたら出す", async () => {
    newsid();
    mk(25);
    expect(has((await go()).stdout)).toBe(true);
  });

  test("14 日を超えたら新しいセッションを勧める", async () => {
    newsid();
    mk(337);
    expect((await go()).stdout).toBe(MSG(14, true));
  });

  test("14 日未満は新しいセッションを勧めない", async () => {
    newsid();
    mk(335);
    expect((await go()).stdout).toBe(MSG(13, false));
  });

  test("書き込み済みの今回プロンプトは飛ばす", async () => {
    newsid();
    mk(30);
    appendFileSync(tPath(), human(ago(0), "新しい質問"));
    expect(has((await go("新しい質問")).stdout)).toBe(true);
  });

  test("書き込み済みで前の発言と同じ文面でも出す", async () => {
    newsid();
    writeFileSync(tPath(), human(ago(30), "続き") + human(ago(0), "続き"));
    expect(has((await go("続き")).stdout)).toBe(true);
  });

  test("未書き込みで前の発言と同じ文面でも前の発言を読む", async () => {
    newsid();
    writeFileSync(tPath(), human(ago(30), "続き"));
    expect(has((await go("続き")).stdout)).toBe(true);
  });

  test("未書き込みで直前の発言が近ければ黙る", async () => {
    newsid();
    writeFileSync(tPath(), human(ago(31), "古い") + human(ago(1), "続き"));
    expect((await go("続き")).stdout).toBe("");
  });

  test("書き込み済みのスラッシュコマンドも今回として飛ばす", async () => {
    newsid();
    mk(30);
    appendFileSync(tPath(), human(ago(0), "<command-name>/foo</command-name>\n<command-args>a</command-args>"));
    expect(has((await go("/foo a")).stdout)).toBe(true);
  });

  test("origin が human でない記録は人の発言に数えない", async () => {
    newsid();
    mk(30);
    expect(has((await go()).stdout)).toBe(true);
  });

  test("origin.kind が human の記録は人の発言に数える", async () => {
    newsid();
    writeFileSync(tPath(), human(ago(1), "人", { origin: { kind: "human" } }));
    expect((await go()).stdout).toBe("");
  });

  test("大きい transcript でも遠い発言を拾う (2.4 MB)", async () => {
    newsid();
    mk(30);
    const pad = line({ type: "assistant", timestamp: ago(0.1), message: { content: [{ type: "text", text: "x".repeat(4000) }] } });
    appendFileSync(tPath(), pad.repeat(600));
    expect(has((await go()).stdout)).toBe(true);
  });

  test("読む範囲の上限 (16 MiB) を超えた先の発言は読まず黙る", async () => {
    newsid();
    mk(30);
    const pad = line({ type: "assistant", timestamp: ago(0.1), message: { content: [{ type: "text", text: "x".repeat(4000) }] } });
    appendFileSync(tPath(), pad.repeat(4400));
    expect((await go()).stdout).toBe("");
  });

  test("時刻の無い発言は飛ばす", async () => {
    newsid();
    mk(30);
    appendFileSync(tPath(), human(undefined, "時刻なし"));
    expect(has((await go()).stdout)).toBe(true);
  });

  test("飛ばすのは今回の 1 件だけ", async () => {
    newsid();
    mk(30);
    appendFileSync(tPath(), human(ago(0.01), "直前") + human(ago(0), "今回"));
    expect((await go("今回")).stdout).toBe("");
  });

  test("session_id のパス区切りは状態ディレクトリの外に出ない", async () => {
    mk(30);
    await hookRaw({ session_id: "../esc", transcript_path: tPath(), prompt: "x" });
    expect(existsSync(sb.path("state", "esc"))).toBe(false);
    expect(existsSync(`${sdir()}/___esc`)).toBe(true);
  });

  test("記録でない行は飛ばす", async () => {
    newsid();
    mk(30);
    appendFileSync(tPath(), '123\n[1]\n"str"\nnull\n');
    expect(has((await go()).stdout)).toBe(true);
  });

  test("前の発言が無ければ黙る", async () => {
    newsid();
    writeFileSync(tPath(), line({ type: "assistant", timestamp: ago(50), message: { content: [{ type: "text", text: "x" }] } }));
    expect((await go()).stdout).toBe("");
  });
});

describe("day-gap-reminder: 状態ファイル", () => {
  test("出した次のプロンプトでは黙る", async () => {
    newsid();
    mk(30);
    await go();
    expect((await go()).stdout).toBe("");
  });

  test("状態ファイルが 30 時間前なら、transcript が無くても出す", async () => {
    newsid();
    rmSync(tPath(), { force: true });
    writeState(`${nowSec() - 30 * 3600}`);
    expect(has((await go()).stdout)).toBe(true);
  });

  test("状態ファイルが 1 時間前なら、transcript に古い発言しか無くても黙る", async () => {
    newsid();
    mk(30);
    writeState(`${nowSec() - 3600}`);
    expect((await go()).stdout).toBe("");
  });

  test("壊れた状態ファイルは transcript にフォールバック", async () => {
    newsid();
    mk(30);
    writeState("garbage");
    expect(has((await go()).stdout)).toBe(true);
  });

  test("状態ファイルが書けなくても出す", async () => {
    newsid();
    mk(30);
    writeFileSync(stateHome(), "");
    const r = await go();
    expect([r.exitCode, has(r.stdout)]).toEqual([0, true]);
  });

  test("古い状態ファイルでも新しい transcript なら黙る (別ホストで進んだ分)", async () => {
    newsid();
    mk(1);
    writeState(`${nowSec() - 30 * 3600}`);
    expect((await go()).stdout).toBe("");
  });

  test("状態ファイルと transcript は新しい方を採る", async () => {
    newsid();
    mk(80);
    writeState(`${nowSec() - 50 * 3600}`);
    expect((await go()).stdout).toBe(MSG(2, false));
  });

  test("直前が 60 秒前でも状態ファイルがあれば黙る", async () => {
    newsid();
    mk(30);
    await go();
    appendFileSync(tPath(), human(ago(0.017), "直前"));
    expect((await go()).stdout).toBe("");
  });

  test("状態ファイルが無いときの 60 秒前の取り違えは既知の誤りとして出す", async () => {
    newsid();
    mk(30);
    appendFileSync(tPath(), human(ago(0.017), "直前"));
    expect(has((await go()).stdout)).toBe(true);
  });

  test("状態ファイルが書けなくても繰り返し出さない (transcript の直前の発言を読む)", async () => {
    const notadir = sb.path("notadir");
    writeFileSync(notadir, "");
    newsid();
    mk(30);
    expect(has((await go("今の質問", { XDG_STATE_HOME: notadir })).stdout)).toBe(true);
    appendFileSync(tPath(), human(ago(0.5), "次"));
    expect((await go("今の質問", { XDG_STATE_HOME: notadir })).stdout).toBe("");
  });

  test("90 日以上触られていない状態ファイルだけ消し、tmp の残骸を残さない", async () => {
    mkdirSync(sdir(), { recursive: true });
    writeFileSync(`${sdir()}/old`, "");
    writeFileSync(`${sdir()}/fresh`, "");
    const old = new Date(Date.now() - 100 * 86400_000);
    utimesSync(`${sdir()}/old`, old, old);
    newsid();
    mk(1);
    await go();
    expect(readdirSync(sdir()).sort()).toEqual(["fresh", `s${sid}`].sort());
  });

  test("1970 年の状態ファイルでは出さない", async () => {
    newsid();
    rmSync(tPath(), { force: true });
    writeState("0");
    expect((await go()).stdout).toBe("");
  });

  test("未来の状態ファイルは無視して transcript を読む", async () => {
    newsid();
    mk(30);
    writeState(`${nowSec() + 10 * 86400}`);
    expect(has((await go()).stdout)).toBe(true);
  });

  test("空の session_id は何もしない", async () => {
    mk(30);
    const r = await hookRaw({ session_id: "", transcript_path: tPath(), prompt: "x" });
    expect([r.exitCode, r.stdout]).toEqual([0, ""]);
    expect(existsSync(sdir())).toBe(false);
  });

  test(".. の session_id は無害化される", async () => {
    mk(30);
    await hookRaw({ session_id: "..", transcript_path: tPath(), prompt: "x" });
    expect(existsSync(`${sdir()}/__`)).toBe(true);
    expect(existsSync(sb.path("state", "claude-day-gap.tmp"))).toBe(false);
  });

  test("状態ファイルには repr(float) の秒 (今) を書く", async () => {
    newsid();
    mk(30);
    const before = nowSec();
    await go();
    const text = readFileSync(statePathOf(), "utf8");
    expect(text).toMatch(/^\d+\.\d+$/);
    expect(Math.abs(Number(text) - before)).toBeLessThan(30);
  });

  test("状態ファイルは前後の空白・_ の区切り・全角の数字も float() と同じく読む", async () => {
    newsid();
    mk(30);
    const v = Math.floor(nowSec() - 3600).toString();
    writeState(` ${v.slice(0, 3)}_${v.slice(3)}\n`);
    expect((await go()).stdout).toBe("");
    newsid();
    mk(30);
    writeState(Math.floor(nowSec() - 3600).toString().replace(/\d/g, (d) => String.fromCharCode(0xff10 + Number(d))));
    expect((await go()).stdout).toBe("");
  });

  test("状態ファイルが nan / inf なら無いものとして読む", async () => {
    for (const v of ["nan", "inf"]) {
      newsid();
      mk(30);
      writeState(v);
      expect(has((await go()).stdout)).toBe(true);
    }
  });
});

describe("day-gap-reminder: 通知・heartbeat", () => {
  test.each([
    ["HB", HB],
    ["TN", TN],
  ])("%s のプロンプトでは出さず、時刻も進めない。その後の人のプロンプトで出す", async (_name, prompt) => {
    newsid();
    mk(30);
    const before = `${nowSec() - 30 * 3600}`;
    writeState(before);
    expect((await go(prompt)).stdout).toBe("");
    expect(readFileSync(statePathOf(), "utf8")).toBe(before);
    expect(has((await go()).stdout)).toBe(true);
  });

  test("配列形の heartbeat でも出さない", async () => {
    newsid();
    mk(30);
    expect((await go([{ type: "text", text: HB }])).stdout).toBe("");
  });

  test("先頭の空白 (全角も) の後ろの <channel でも出さない。<channelx は人のプロンプト", async () => {
    newsid();
    mk(30);
    expect((await go("\u3000\n<channel x>")).stdout).toBe("");
    newsid();
    mk(30);
    expect(has((await go("<channelx>")).stdout)).toBe(true);
  });
});

describe("day-gap-reminder: 壊れた入力", () => {
  test.each([
    ["JSON でない", "not json"],
    ["session_id が無い", JSON.stringify({ prompt: "x", transcript_path: "/nonexistent" })],
    ["payload が dict でない", "[1]"],
    ["session_id が数", JSON.stringify({ session_id: 5, prompt: "x", transcript_path: "/nonexistent" })],
    ["prompt の text が数", JSON.stringify({ session_id: "s", prompt: [{ text: 1 }] })],
  ])("%s は黙って exit 0", async (_name, stdin) => {
    const r = await hookRaw(stdin);
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", ""]);
  });

  test("transcript が無くても黙って exit 0", async () => {
    newsid();
    const r = await hookRaw({ session_id: `s${sid}`, prompt: "x", transcript_path: sb.path("none.jsonl") });
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", ""]);
  });

  test("壊れた timestamp は黙って exit 0", async () => {
    newsid();
    writeFileSync(tPath(), human("broken", "x"));
    const r = await go();
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", ""]);
  });

  test("transcript_path が無いときは状態ファイルも書かずに抜ける (KeyError)", async () => {
    newsid();
    const r = await hookRaw({ session_id: `s${sid}`, prompt: "x" });
    expect([r.exitCode, r.stdout]).toEqual([0, ""]);
    expect(existsSync(statePathOf())).toBe(false);
  });

  test("人の記録の content が数なら、状態ファイルも書かずに黙って抜ける (TypeError)", async () => {
    newsid();
    mk(30);
    appendFileSync(tPath(), line({ type: "user", timestamp: ago(0.5), message: { content: 7 } }));
    const r = await go();
    expect([r.exitCode, r.stdout]).toEqual([0, ""]);
    expect(existsSync(statePathOf())).toBe(false);
  });

  test("人の記録の text が null なら、状態ファイルも書かずに黙って抜ける (join の TypeError)", async () => {
    newsid();
    mk(30);
    appendFileSync(tPath(), line({ type: "user", timestamp: ago(0.5), message: { content: [{ type: "text", text: null }] } }));
    const r = await go();
    expect([r.exitCode, r.stdout]).toEqual([0, ""]);
    expect(existsSync(statePathOf())).toBe(false);
  });

  test("origin や message が dict でない記録は飛ばす", async () => {
    newsid();
    mk(30);
    appendFileSync(tPath(), human(ago(0.5), "x", { origin: "human" }) + line({ type: "user", timestamp: ago(0.5), message: "str" }));
    expect(has((await go()).stdout)).toBe(true);
  });

  test("timestamp が文字列でない記録は飛ばす", async () => {
    newsid();
    mk(30);
    appendFileSync(tPath(), human(undefined, "x", { timestamp: 1766000000 }));
    expect(has((await go()).stdout)).toBe(true);
  });
});

describe("day-gap-reminder: 時刻の読み (datetime.fromisoformat と timestamp())", () => {
  test("時差の無い timestamp は TZ の現地時刻として読む", async () => {
    // UTC の壁時計で 30 時間前。UTC なら 30 時間、東京 (+9) なら 39 時間、ロサンゼルス (-8 / -7) なら 22〜23 時間前
    const ts = agoNaive(30);
    for (const [tz, out] of [
      ["UTC", MSG(1, false)],
      ["Asia/Tokyo", MSG(1, false)],
      ["America/Los_Angeles", ""],
    ] as const) {
      newsid();
      mk(30, ts);
      expect({ tz, out: (await go("今の質問", { TZ: tz })).stdout }).toEqual({ tz, out });
    }
  });

  test("TZ で日数が変わる (UTC の壁時計で 40 時間前: UTC は 1 日、東京は 2 日)", async () => {
    const ts = agoNaive(40);
    newsid();
    mk(30, ts);
    expect((await go("今の質問", { TZ: "UTC" })).stdout).toBe(MSG(1, false));
    newsid();
    mk(30, ts);
    expect((await go("今の質問", { TZ: "Asia/Tokyo" })).stdout).toBe(MSG(2, false));
  });

  test("時差つきの timestamp は TZ に依らない", async () => {
    const d = new Date(Date.now() - 30 * 3600_000 + 9 * 3600_000);
    const ts = `${d.toISOString().slice(0, 19)}+09:00`;
    for (const tz of ["UTC", "America/Los_Angeles"]) {
      newsid();
      mk(30, ts);
      expect((await go("今の質問", { TZ: tz })).stdout).toBe(MSG(1, false));
    }
  });

  test("区切りが空白・小数が , ・日付が週の形 (Python の fromisoformat が受ける形) も読む", async () => {
    const d = new Date(Date.now() - 30 * 3600_000);
    const iso = d.toISOString();
    for (const ts of [`${iso.slice(0, 10)} ${iso.slice(11, 19)},5+00:00`, `${iso.slice(0, 10).replaceAll("-", "")}T${iso.slice(11, 19).replaceAll(":", "")}Z`]) {
      newsid();
      mk(30, ts);
      expect({ ts, out: (await go()).stdout }).toEqual({ ts, out: MSG(1, false) });
    }
  });

  test("Python が受けない形 (24 時・時差 24 時間) の記録は飛ばして、その前の発言を読む", async () => {
    newsid();
    mk(30);
    appendFileSync(tPath(), human("2026-01-01T24:00:00Z", "x") + human("2026-01-01T10:00:00+24:00", "y"));
    expect(has((await go()).stdout)).toBe(true);
  });
});
