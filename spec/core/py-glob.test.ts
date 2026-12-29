// src/core/py-glob.ts を直に呼ぶ。期待値は Python 3.12.13 の fnmatch.fnmatchcase / glob.glob の結果
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fnmatchcase, globEscape, hasMagic, pyGlob } from "../../src/core/py-glob.ts";

test("fnmatchcase: * と ? は / と改行にも当たり、大小は区別し、code point で数える", () => {
  const yes: [string, string][] = [["a/b", "a*b"], ["a\nb", "a?b"], ["😀", "?"], ["ab", "*?b"], ["aXbXc", "a*X*c"], ["a.c", "a.c"]];
  const no: [string, string][] = [["abc", "a.c"], ["A", "a"]];
  expect(yes.filter(([n, p]) => !fnmatchcase(n, p))).toEqual([]);
  expect(no.filter(([n, p]) => fnmatchcase(n, p))).toEqual([]);
});

test("fnmatchcase: [...] は Python の読み方 (! の否定、先頭の ]、空の範囲、- の扱い、閉じない [)", () => {
  const yes: [string, string][] = [
    ["aXc", "a[!b]c"],
    ["]", "[]]"],
    ["a", "[!]]"],
    ["-", "[a-]"],
    ["b", "[a-c]"],
    ["x", "[!z-a]"],
    ["[", "["],
    ["[a", "[a"],
    ["^", "[^]"],
    ["a", "[^a]"],
    ["&", "[&&]"],
    ["\\", "[\\]"],
    ["-", "[--0]"],
    [".", "[--0]"],
    ["[", "[[]"],
    ["a]", "[[:alpha:]]"],
    ["-", "[a-c-e]"],
    ["e", "[a-c-e]"],
  ];
  const no: [string, string][] = [
    ["abc", "a[!b]c"],
    ["d", "[a-c]"],
    ["b", "[z-a]"],
    ["x", "[z-a]"],
    ["a", "[[:alpha:]]"],
    ["z", "[a-c-e]"],
    ["d", "[a-c-e]"],
  ];
  expect(yes.filter(([n, p]) => !fnmatchcase(n, p))).toEqual([]);
  expect(no.filter(([n, p]) => fnmatchcase(n, p))).toEqual([]);
});

test("fnmatchcase: pattern が文字列でなければ TypeError", () => {
  let name: unknown;
  try {
    fnmatchcase("a", 1);
  } catch (e) {
    name = (e as Error).name;
  }
  expect(name).toBe("TypeError");
});

test("globEscape / hasMagic: * ? [ だけを magic と見る", () => {
  expect(globEscape("a*b?c[d]")).toBe("a[*]b[?]c[[]d]");
  expect(["a*", "a?", "a[", "a]{}"].map(hasMagic)).toEqual([true, true, true, false]);
});

let d: string;
beforeAll(() => {
  d = mkdtempSync(join(tmpdir(), "py-glob-"));
  mkdirSync(join(d, "a", "x"), { recursive: true });
  mkdirSync(join(d, "b"));
  writeFileSync(join(d, "a", "f.txt"), "");
  writeFileSync(join(d, "a", ".h"), "");
  writeFileSync(join(d, "b", "f.txt"), "");
  writeFileSync(join(d, "c"), "");
  symlinkSync("a", join(d, "la"));
  symlinkSync("nowhere", join(d, "dangling"));
});
afterAll(() => rmSync(d, { recursive: true, force: true }));

test("pyGlob: . で始まる名前は pattern も . のときだけ、末尾の / は dir だけ、切れた symlink は当たる", () => {
  const glob = (p: string) => pyGlob(`${d}/${p}`).map((x) => x.slice(d.length + 1)).sort();
  const cases: Record<string, string[]> = {
    "*": ["a", "b", "c", "dangling", "la"],
    "**": ["a", "b", "c", "dangling", "la"],
    "a/*": ["a/f.txt", "a/x"],
    "a/.*": ["a/.h"],
    "*/f.txt": ["a/f.txt", "b/f.txt", "la/f.txt"],
    "[ab]/f.txt": ["a/f.txt", "b/f.txt"],
    "*/x": ["a/x", "la/x"],
    "*/": ["a/", "b/", "la/"],
    "a/": ["a/"],
    "c/": [],
    "a/nope": [],
    "nope/*": [],
    dangling: ["dangling"],
  };
  expect(Object.fromEntries(Object.keys(cases).map((p) => [p, glob(p)]))).toEqual(cases);
  expect(pyGlob("")).toEqual([]);
});
