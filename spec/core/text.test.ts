// Python の str.strip() / rstrip() (src/core/text.ts)。中の関数を直に呼ぶテスト。CC_IMPL に依らず流す。
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readShellText } from "../../src/core/fsx.ts";
import { chompAll } from "../../src/core/shell-env.ts";
import { cpLen, pyRstrip, pyStrip } from "../../src/core/text.ts";

test("cpLen は Python の len と同じく code point で数える (絵文字は 1、片割れの surrogate も 1)", () => {
  expect([cpLen(""), cpLen("a😀"), cpLen("a\ud800b")]).toEqual([0, 2, 3]);
});

// 末尾の空白を正規表現 (`[ws]+$`) で探すと、「長い空白の並び + 空白でない文字」で空白の並びの各位置から試して 2 乗の時間になる
// (4 万個で約 1 秒、20 万個で約 25 秒)。空白が末尾まで続く入力は 1 回で済むので遅くならない
test("20 万個の空白が途中にあっても strip / rstrip は 1 秒未満で、両端の空白だけを落とす", () => {
  const run = " ".repeat(200_000);
  const s = `  abc${run}x  `;
  const t0 = performance.now();
  const stripped = pyStrip(s);
  const rstripped = pyRstrip(s);
  const elapsed = performance.now() - t0;
  expect(stripped).toBe(`abc${run}x`);
  expect(stripped.length).toBe(200_004);
  expect(rstripped).toBe(`  abc${run}x`);
  expect(elapsed).toBeLessThan(1000);
});

test("20 万個の空白が末尾まで続く文字列も、先頭の長い空白も 1 秒未満で落とす", () => {
  const t0 = performance.now();
  expect(pyStrip(`abc${" ".repeat(200_000)}`)).toBe("abc");
  expect(pyRstrip(`abc${" ".repeat(200_000)}`)).toBe("abc");
  expect(pyStrip(" ".repeat(200_000))).toBe("");
  expect(pyRstrip("\t".repeat(200_000))).toBe("");
  expect(pyStrip(`${"\n".repeat(200_000)}abc`)).toBe("abc");
  expect(performance.now() - t0).toBeLessThan(1000);
});

test("strip は Python の空白 (\\x1c-\\x1f と \\x85 を含み、\\ufeff と \\u200b を含まない) だけを両端から落とす", () => {
  const ws = "\t\n\v\f\r\x1c\x1d\x1e\x1f \x85\xa0\u1680\u2000\u200a\u2028\u2029\u202f\u205f\u3000";
  expect(pyStrip(`${ws}a b${ws}`)).toBe("a b");
  expect(pyRstrip(`${ws}a b${ws}`)).toBe(`${ws}a b`);
  expect(pyStrip("\ufeffa\ufeff")).toBe("\ufeffa\ufeff");
  expect(pyStrip("\u200ba\u200b")).toBe("\u200ba\u200b");
  expect(pyRstrip("a\u200b ")).toBe("a\u200b");
  expect(pyStrip("")).toBe("");
});

// 文字の集合を渡す形。末尾を `[…]+$` で探すと、並びが途中にある入力で 2 乗になる (20 万字で約 20 秒)
test.each([
  ["改行", "\n", "\n"],
  ["[[:space:]] の 6 字", " \t\n\v\f\r", " "],
  ["閉じ括弧の類", ",)]}", ","],
])("strip / rstrip に集合を渡すと、その字だけを落とし、並びが先頭・中ほど・末尾のどこにあっても 100 ms 未満 (%s)", (_name, chars, c) => {
  const run = c.repeat(200_000);
  const t0 = performance.now();
  const head = pyStrip(`${run}x`, chars);
  const mid = pyStrip(`x${run}y`, chars);
  const tail = pyStrip(`x${run}`, chars);
  const rhead = pyRstrip(`${run}x`, chars);
  const rmid = pyRstrip(`x${run}y`, chars);
  const rtail = pyRstrip(`x${run}`, chars);
  expect(performance.now() - t0).toBeLessThan(100);
  expect([head, tail, rtail]).toEqual(["x", "x", "x"]);
  expect([mid.length, rmid.length, rhead.length]).toEqual([200_002, 200_002, 200_001]);
});

test("集合を渡すと、集合の外の空白は落とさない", () => {
  expect(pyStrip("\u3000 a \u3000", " ")).toBe("\u3000 a \u3000");
  expect(pyStrip(" \u3000a ", " ")).toBe("\u3000a");
  expect(pyRstrip("a \n\n", "\n")).toBe("a ");
});

test("chompAll と readShellText は末尾の改行だけを落とし、改行の並びが途中にあっても 100 ms 未満", () => {
  const dir = mkdtempSync(join(tmpdir(), "cc-text-"));
  const body = `a${"\n".repeat(200_000)}b `;
  const file = join(dir, "f");
  writeFileSync(file, `${body}\n\n`);
  const t0 = performance.now();
  const chomped = chompAll(`${body}\n\n`);
  const read = readShellText(file);
  const elapsed = performance.now() - t0;
  rmSync(dir, { recursive: true, force: true });
  expect(elapsed).toBeLessThan(100);
  expect(chomped).toBe(body);
  expect(read).toBe(body);
});
