// src/core/py-shlex.ts を直に呼ぶ。期待値は Python 3.12.13 の list(shlex.shlex(s, posix=True, ...)) の結果
import { expect, test } from "bun:test";
import { pyExcText } from "../../src/core/py-error.ts";
import { type ShlexOptions, shlexTokens } from "../../src/core/py-shlex.ts";

test("shlexTokens: 引用符とエスケープ、空の引用符は空の token", () => {
  expect(shlexTokens(`a 'b c' "d\\"e\\x" f\\ g`)).toEqual(["a", "b c", 'd"e\\x', "f g"]);
  expect(shlexTokens(`'' ""`)).toEqual(["", ""]);
  expect(shlexTokens("a''b")).toEqual(["ab"]);
  expect(shlexTokens("  ")).toEqual([]);
  expect(shlexTokens("été ß")).toEqual(["été", "ß"]);
});

test("shlexTokens: 語の字の範囲は punctuationChars / whitespaceSplit で変わる", () => {
  const cases: [string, ShlexOptions, string[]][] = [
    ["a-b.c=d", {}, ["a", "-", "b", ".", "c", "=", "d"]],
    ["x;y", {}, ["x", ";", "y"]],
    ["a-b.c=d;e", { punctuationChars: true }, ["a-b.c=d", ";", "e"]],
    ["a=~/x*?y", { punctuationChars: true }, ["a=~/x*?y"]],
    ["a-b.c", { whitespaceSplit: true }, ["a-b.c"]],
    ["a&&b|(c)", { punctuationChars: true }, ["a", "&&", "b", "|(", "c", ")"]],
    ["a&&b", { punctuationChars: "&" }, ["a", "&&", "b"]],
    ["'&&' \\; x", { punctuationChars: true }, ["&&", ";", "x"]],
    // 空白は ' \t\r\n' だけ
    ["a\u3000b\fc", { whitespaceSplit: true }, ["a\u3000b\fc"]],
    ["a\nb c", { whitespace: " \t" }, ["a", "\n", "b", "c"]],
  ];
  expect(cases.map(([s, o]) => shlexTokens(s, o))).toEqual(cases.map((c) => c[2]));
});

test("shlexTokens: commenters の後ろは行末まで捨てる。空にすれば字として読む", () => {
  expect(shlexTokens("a #x y\nb")).toEqual(["a", "b"]);
  expect(shlexTokens("a#x y\nb")).toEqual(["a", "b"]);
  expect(shlexTokens("a;#c\nd", { punctuationChars: true })).toEqual(["a", ";", "d"]);
  expect(shlexTokens("a#x y\nb", { commenters: "" })).toEqual(["a", "#", "x", "y", "b"]);
});

test("shlexTokens: 閉じない引用符と末尾の \\ は ValueError", () => {
  const thrown = (s: string): string => {
    try {
      shlexTokens(s);
    } catch (e) {
      return pyExcText(e);
    }
    return "投げなかった";
  };
  expect(thrown("'a")).toBe("ValueError: No closing quotation");
  expect(thrown("a\\")).toBe("ValueError: No escaped character");
  expect(thrown('"a\\')).toBe("ValueError: No escaped character");
  expect(thrown("\\")).toBe("ValueError: No escaped character");
});
