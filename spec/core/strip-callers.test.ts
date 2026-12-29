// 前後の文字を落としてから判定する関数を直に呼ぶテスト。落とし損ねると、伏せる・伏せないの判定が変わる
import { expect, test } from "bun:test";
import { hasNonAlpha, isPlaceholder } from "../../src/agents/claude/hooks/collect-redact.ts";
import { readSessionTitle } from "../../src/agents/claude/session-title.ts";
import { trimSpace } from "../../src/agents/claude/statusline/sh.ts";
import { Sandbox } from "../lib/sandbox.ts";

test("isPlaceholder: 前後の空白 (Python の isspace) を落としてから見る", () => {
  expect(isPlaceholder("\u3000 ${TOKEN}\x1f\n")).toBe(true);
  expect(isPlaceholder("x ${TOKEN}")).toBe(false);
});

test("hasNonAlpha: 末尾の , ) ] } を落とすと識別子の形なら伏せない", () => {
  expect(hasNonAlpha("my-secret-name)]},")).toBe(false);
  expect(hasNonAlpha("my-secret-name;")).toBe(true);
  expect(hasNonAlpha(")my-secret-name")).toBe(true);
});

test("trimSpace: 前後の [[:space:]] だけを落とす", () => {
  expect(trimSpace("\v\f \t\na b\r\n ")).toBe("a b");
  expect(trimSpace("\u3000a")).toBe("\u3000a");
});

test("readSessionTitle: 制御文字を空白にし、前後の空白を落とす", () => {
  const sb = new Sandbox({ linkClaude: false });
  try {
    const p = sb.write("t.jsonl", `${JSON.stringify({ type: "custom-title", customTitle: "\n  a\tb  \n" })}\n`);
    expect(readSessionTitle(p)).toBe("a b");
    // U+007F は空白にし、落とすのは半角の空白だけなので U+3000 は残る
    sb.write("t.jsonl", `${JSON.stringify({ type: "custom-title", customTitle: "\u3000a\u007fb\u3000" })}\n`);
    expect(readSessionTitle(p)).toBe("\u3000a b\u3000");
  } finally {
    sb.dispose();
  }
});
