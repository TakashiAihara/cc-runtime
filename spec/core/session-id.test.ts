// session id の形の判定 (src/core/session-id.ts)。Claude Code は uuid、Devin は slug。
// 中の関数を直に呼ぶテスト。CC_IMPL に依らず流す。
import { expect, test } from "bun:test";
import { isLowerUuid, isUuid } from "../../src/core/session-id.ts";

const LOWER = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
const UPPER = LOWER.toUpperCase();

test("uuid は大文字小文字を問わず uuid", () => {
  expect(isUuid(LOWER)).toBe(true);
  expect(isUuid(UPPER)).toBe(true);
});

test("小文字の uuid だけを Claude Code が作る形として認める", () => {
  expect(isLowerUuid(LOWER)).toBe(true);
  expect(isLowerUuid(UPPER)).toBe(false);
});

test("Devin の slug や崩れた形は uuid ではない", () => {
  for (const s of ["dedicated-mascara", "", `${LOWER}x`, ` ${LOWER}`, LOWER.replace(/-/g, ""), `${LOWER}\n`]) {
    expect(isUuid(s)).toBe(false);
    expect(isLowerUuid(s)).toBe(false);
  }
});
