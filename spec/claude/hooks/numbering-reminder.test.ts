// numbering-reminder: UserPromptSubmit で、直前の応答の番号付きリストが 1 に戻っていたら 1 行出す。
// claude-config の tests/numbering-reminder.sh を外から叩く形に移したもの (6 件) と、Python と JS で読みが分かれうる所。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { run } from "../../lib/run.ts";
import { Sandbox } from "../../lib/sandbox.ts";
import { hookCommand } from "../../lib/targets.ts";

let sb: Sandbox;
beforeEach(() => {
  sb = new Sandbox();
});
afterEach(() => sb.dispose());

const tPath = () => sb.path("t.jsonl");
const hook = (stdin: string | object) => run(sb, hookCommand(sb, "numbering-reminder"), { stdin });
const line = (o: unknown) => `${JSON.stringify(o)}\n`;
const assistantText = (text: string) => line({ type: "assistant", message: { content: [{ type: "text", text }] } });

/** 直前ターンの assistant text。前ターンは常に違反を入れておき、数えないことも見る (numbering-reminder.sh の mk) */
function mk(text: string): void {
  writeFileSync(
    tPath(),
    line({ type: "user", message: { role: "user", content: "前の質問" } }) +
      assistantText("## A\n1. x\n## B\n1. y") +
      line({ type: "user", message: { role: "user", content: [{ type: "text", text: "今の質問" }] } }) +
      line({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: {} }] } }) +
      line({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } }) +
      assistantText(text),
  );
}

const MSG = (n: number) =>
  `[numbering] 直前の応答で行頭の \`1.\` が ${n} 回出ていた (番号が見出しごとに 1 に戻っている)。` +
  "今回の応答は 1 本の連番にする: 見出しの下でリストを始める前に直前の番号を見て +1 から書く。\n";

describe("numbering-reminder (numbering-reminder.sh)", () => {
  test("見出しごとに 1 に戻ると出す", async () => {
    mk("## 報告\n1. a\n2. b\n## 判断\n1. c");
    const r = await hook({ transcript_path: tPath() });
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, MSG(2), ""]);
  });

  test("連番なら黙る (字下げした子の 1. は数えない)", async () => {
    mk("## 報告\n1. a\n2. b\n## 判断\n3. c\n   1. 子");
    expect((await hook({ transcript_path: tPath() })).stdout).toBe("");
  });

  test("コードブロックの中は数えない", async () => {
    mk("1. a\n```text\n1. コード\n```");
    expect((await hook({ transcript_path: tPath() })).stdout).toBe("");
  });

  test("前のターンの違反は数えない", async () => {
    mk("番号なし");
    expect((await hook({ transcript_path: tPath() })).stdout).toBe("");
  });

  test("書き込み済みの今回プロンプトは飛ばす", async () => {
    mk("## 報告\n1. a\n## 判断\n1. c");
    appendFileSync(tPath(), line({ type: "user", message: { role: "user", content: "新しい質問" } }));
    const r = await hook({ transcript_path: tPath(), prompt: "新しい質問" });
    expect(r.stdout).toBe(MSG(2));
  });

  test("壊れた入力は黙って exit 0", async () => {
    const r = await hook("not json");
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", ""]);
  });
});

describe("numbering-reminder: 読みの細部", () => {
  test("3 回以上も数える。複数の text block と assistant の記録をまたいで数える", async () => {
    writeFileSync(
      tPath(),
      line({ type: "user", message: { content: "q" } }) +
        assistantText("1. a") +
        line({ type: "assistant", message: { content: [{ type: "text", text: "x\n1. b" }, { type: "text", text: "1. c" }] } }),
    );
    expect((await hook({ transcript_path: tPath() })).stdout).toBe(MSG(3));
  });

  test("行頭は \\n の後だけ (\\r の後や行の途中の 1. は数えない)", async () => {
    mk("1. a\r1. b x 1. c");
    expect((await hook({ transcript_path: tPath() })).stdout).toBe("");
  });

  test("閉じていないコードブロックの後ろは数える", async () => {
    mk("1. a\n```\n1. b");
    expect((await hook({ transcript_path: tPath() })).stdout).toBe(MSG(2));
  });

  test("今回プロンプトとの比較は前後の空白 (全角空白も) を落として見る", async () => {
    mk("1. a\n1. c");
    appendFileSync(tPath(), line({ type: "user", message: { content: "\u3000新しい質問\n" } }));
    expect((await hook({ transcript_path: tPath(), prompt: " 新しい質問" })).stdout).toBe(MSG(2));
  });

  test("壊れた UTF-8 の行と JSON でない行は飛ばす", async () => {
    mk("1. a\n1. c");
    appendFileSync(tPath(), Buffer.from([0xff, 0xfe, 0x0a]));
    appendFileSync(tPath(), "{broken\n");
    expect((await hook({ transcript_path: tPath() })).stdout).toBe(MSG(2));
  });

  test("dict でない JSON の行に当たると、そこで黙って抜ける (Python の AttributeError)", async () => {
    mk("1. a\n1. c");
    appendFileSync(tPath(), "123\n");
    expect((await hook({ transcript_path: tPath() })).stdout).toBe("");
  });

  test("content が数の assistant の記録に当たると黙って抜ける (TypeError)", async () => {
    mk("1. a\n1. c");
    appendFileSync(tPath(), line({ type: "assistant", message: { content: 5 } }));
    expect((await hook({ transcript_path: tPath() })).stdout).toBe("");
  });

  test('text が null の block は d.get("text", "") でも null のままで、つなぐ所で黙って抜ける', async () => {
    mk("1. a\n1. c");
    appendFileSync(tPath(), line({ type: "assistant", message: { content: [{ type: "text", text: null }] } }));
    expect((await hook({ transcript_path: tPath() })).stdout).toBe("");
  });

  test("text の無い block は空の文字列として数える", async () => {
    mk("1. a\n1. c");
    appendFileSync(tPath(), line({ type: "assistant", message: { content: [{ type: "text" }] } }));
    expect((await hook({ transcript_path: tPath() })).stdout).toBe(MSG(2));
  });

  test("message が偽 (空の文字列) なら {} として読む", async () => {
    mk("1. a\n1. c");
    appendFileSync(tPath(), line({ type: "assistant", message: "" }));
    expect((await hook({ transcript_path: tPath() })).stdout).toBe(MSG(2));
  });

  test("prompt が文字列でなく真なら、比べる所で黙って抜ける", async () => {
    mk("1. a\n1. c");
    appendFileSync(tPath(), line({ type: "user", message: { content: "q" } }));
    expect((await hook({ transcript_path: tPath(), prompt: ["q"] })).stdout).toBe("");
  });

  test.each([
    ["transcript_path が無い", {}],
    ["transcript が無い", { transcript_path: "/nonexistent/t.jsonl" }],
    ["transcript_path が数", { transcript_path: 1 }],
    ["transcript_path が dir", { transcript_path: "/" }],
  ])("%s は黙って exit 0", async (_name, p) => {
    const r = await hook(p);
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", ""]);
  });

  test("payload が dict でなくても黙って exit 0", async () => {
    const r = await hook("[1]");
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", ""]);
  });

  test("読むのは末尾 4 MiB だけ (その前の人の発言は見えず、assistant の text をさかのぼって数え続ける)", async () => {
    writeFileSync(tPath(), assistantText("1. old") + line({ type: "user", message: { content: "q" } }));
    const pad = assistantText("x".repeat(4000));
    appendFileSync(tPath(), pad.repeat(1100));
    appendFileSync(tPath(), assistantText("1. a\n1. b"));
    // 人の発言は 4 MiB の外なので、old の 1. も含めずに、範囲の中の 2 回だけ
    expect((await hook({ transcript_path: tPath() })).stdout).toBe(MSG(2));
  });
});
