// 壊れた入力でも落ちずに 1 つの描画を返す。statusline が落ちると Claude Code の下段が空になり、何も読めなくなる
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Sandbox } from "../../lib/sandbox.ts";
import { Box, C, cleanupIfNew, type StatuslineInput } from "../../lib/statusline-helpers.ts";

let box: Box;
beforeEach(() => {
  box = new Box(new Sandbox());
  // session id が取れない描画は /tmp の共有の名前に書く (下の todo)。元から無かったものだけ消す
  for (const sid of ["", "unknown"]) {
    for (const suf of ["", "-renders"]) cleanupIfNew(box.sb, `/tmp/claude-session-${sid}${suf}`);
  }
});
afterEach(() => box.dispose());

const coherent = (stdout: string) => {
  expect(stdout.startsWith(C.base)).toBe(true);
  expect(stdout.endsWith(C.off)).toBe(true);
  // 環境の行は入力に依らず必ず出る
  expect(stdout).toContain("🖥");
};

describe("壊れた stdin", () => {
  test.each([
    ["空", ""],
    ["JSON でない", "not json"],
    ["JSON の配列", "[1,2]"],
    ["途中で切れた JSON", '{"session_id": "abc", "model": {'],
  ])("%s でも exit 0 で描画を返す", async (_l, stdin) => {
    const r = await box.render(stdin);
    expect(r.exitCode).toBe(0);
    coherent(r.stdout);
  });

  test("空の object でも exit 0", async () => {
    const r = await box.render({});
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toBe("");
    coherent(r.stdout);
  });

  // 疑わしい: workspace.current_dir も cwd も無いと jq の null が文字列になり 🐙 null と出る
  test.todo("dir が無い入力で 🐙 null を出さない");
  // 疑わしい: model が無いと 🤖 の行が空白で始まる (" 📡 ?")
  test.todo("model が無くても設定の行を空白で始めない");
  // 疑わしい: session id が無い / 読めない入力は /tmp/claude-session- や -unknown を全セッションで共有し、経過と 🖼 が混ざる
  test.todo("session id の無い描画同士で経過時間と描画回数を共有しない");
});

describe("型の違う値", () => {
  test.each([
    ["context が文字列", { context_window: { used_percentage: "abc" } }],
    ["rate limit が文字列", { rate_limits: { five_hour: { used_percentage: "x", resets_at: "y" } } }],
    ["cost が文字列", { cost: { total_duration_ms: "a", total_api_duration_ms: "b" } }],
    ["fast_mode / thinking が文字列", { fast_mode: "yes", thinking: { enabled: "maybe" } }],
    ["pr の番号が文字列", { pr: { number: "x", review_state: 3 } }],
  ])("%s でも exit 0 で描画を返す", async (_l, fields) => {
    const r = await box.render(box.input(fields as unknown as StatuslineInput));
    expect(r.exitCode).toBe(0);
    coherent(r.stdout);
    expect(r.line("🆔")).toBeDefined();
  });

  test("model が文字列でも exit 0 で描画を返す", async () => {
    const r = await box.render(box.input({ model: "opus" } as unknown as StatuslineInput));
    expect(r.exitCode).toBe(0);
    coherent(r.stdout);
  });

  // 疑わしい: 1 つの項目の型違いで抽出の jq ごと落ち、session id や context まで全部消える
  test.todo("1 つの項目の型が違っても他の項目 (🆔 / 🫙 など) は出す");
});

describe("session_name の任意文字列", () => {
  test("タブと改行は空白に潰し、📝 の 1 行に収める", async () => {
    const i = box.input({ session_name: "a\tb\nc\rd" });
    const r = await box.render(i);
    expect(r.line("📝")).toBe("📝 a b c d");
    // 行の数は名前の無い描画より 1 つ多いだけ
    const base = await box.render(box.input());
    expect(r.lines.length).toBe(base.lines.length + 1);
  });

  test("% や printf の書式は文字どおり", async () => {
    const r = await box.render(box.input({ session_name: "100% %s %d" }));
    expect(r.line("📝")).toBe("📝 100% %s %d");
  });

  // 疑わしい: role / label は [[:cntrl:]] を潰すが、session_name はタブ・改行だけで ESC がそのまま端末に届く
  test.todo("session_name の ESC などの制御文字を端末に流さない");
});

describe("触れない環境", () => {
  test("HOME の .claude が空でも描く", async () => {
    const home = box.sb.path("empty-home");
    box.track(home.replaceAll("/", "_"));
    const r = await box.render(box.input(), { env: { HOME: home } });
    expect(r.exitCode).toBe(0);
    coherent(r.stdout);
  });

  test("cwd が消えた dir を指していても描く", async () => {
    const r = await box.render(box.input({ workspace: { current_dir: "/nonexistent/deleted", project_dir: "/nonexistent/deleted" } }));
    expect(r.exitCode).toBe(0);
    expect(r.line("🐙")).toBe("🐙 deleted");
  });
});
