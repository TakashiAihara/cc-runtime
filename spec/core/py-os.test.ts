// src/core/py-os.ts を直に呼ぶ。期待値は Python 3.12.13 の os / os.path の結果
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pyExcText } from "../../src/core/py-error.ts";
import { basename, charge, dirname, expanduser, fsDecode, fsEncode, GlobBudgetExceeded, isabs, isdir, lexists, listdir, normpath, pathJoin, pathSplit, realpath } from "../../src/core/py-os.ts";

let d: string;
beforeAll(() => {
  d = realpathSync(mkdtempSync(join(tmpdir(), "py-os-")));
  mkdirSync(join(d, "a", "x"), { recursive: true });
  mkdirSync(join(d, "b"));
  writeFileSync(join(d, "a", "f.txt"), "");
  writeFileSync(join(d, "b", "f.txt"), "");
  writeFileSync(join(d, "c"), "");
  symlinkSync("a", join(d, "la"));
  symlinkSync("loop2", join(d, "loop1"));
  symlinkSync("loop1", join(d, "loop2"));
  symlinkSync("nowhere", join(d, "dangling"));
  symlinkSync(join(d, "b"), join(d, "a", "x", "abs"));
});
afterAll(() => rmSync(d, { recursive: true, force: true }));

const thrown = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    return pyExcText(e);
  }
  return "投げなかった";
};

test("normpath: 字面だけで畳み、先頭のちょうど 2 つの / は残す", () => {
  expect(["", ".", "/", "//a", "///a", "a/./b//c/", "a/../..", "/..", "../a/..", "a/b/../../.."].map(normpath)).toEqual([".", ".", "/", "//a", "/a", "a/b/c", "..", "/", "..", ".."]);
});

test("pathJoin: 絶対パスが来たら前を捨てる", () => {
  expect([pathJoin("a", "b"), pathJoin("a", "/b", "c"), pathJoin("", "b"), pathJoin("a/", "b"), pathJoin("a", "")]).toEqual(["a/b", "/b/c", "b", "a/b", "a/"]);
});

test("pathSplit / dirname / basename: head の末尾の / は落とし、/ だけの head は残す", () => {
  expect(["a/b", "a/b/", "/", "//", "//a", "a", "a//b", ""].map(pathSplit)).toEqual([["a", "b"], ["a/b", ""], ["/", ""], ["//", ""], ["//", "a"], ["", "a"], ["a", "b"], ["", ""]]);
  expect([dirname("a//b"), basename("a//b"), basename("a/b/")]).toEqual(["a", "b", ""]);
  expect([isabs("/a"), isabs("a"), isabs("")]).toEqual([true, false, false]);
});

test("expanduser: ~ は HOME の末尾の / を落として使い、空になれば /。引けない ~user はそのまま", () => {
  const all = (HOME: string) => ["~", "~/x", "a~", "~no_such_user_zz/x"].map((p) => expanduser(p, { HOME }));
  expect(all("/h/")).toEqual(["/h", "/h/x", "a~", "~no_such_user_zz/x"]);
  expect(all("/")).toEqual(["/", "/x", "a~", "~no_such_user_zz/x"]);
  expect(all("")).toEqual(["/", "/x", "a~", "~no_such_user_zz/x"]);
  expect(all("rel")).toEqual(["rel", "rel/x", "a~", "~no_such_user_zz/x"]);
  // ~root は HOME ではなく passwd を引く
  expect(expanduser("~root/x", { HOME: "/h" })).toBe("/root/x");
});

test("fsEncode: U+DC80〜U+DCFF は元の 1 バイトに戻し、他の片割れは UnicodeEncodeError、NUL は ValueError", () => {
  expect([...fsEncode("a\udcffb")]).toEqual([0x61, 0xff, 0x62]);
  expect(thrown(() => fsEncode("a\ud800"))).toBe("UnicodeEncodeError: 'utf-8' codec can't encode character '\\ud800' in position 1: surrogates not allowed");
  expect(thrown(() => fsEncode("ab\ud800\udbfffc"))).toBe("UnicodeEncodeError: 'utf-8' codec can't encode characters in position 2-3: surrogates not allowed");
  // 位置は code point で数える
  expect(thrown(() => fsEncode("😀\ud800"))).toBe("UnicodeEncodeError: 'utf-8' codec can't encode character '\\ud800' in position 1: surrogates not allowed");
  // NUL の文言は Python でも呼ぶ口ごとに違うので、型名だけを見る
  expect(thrown(() => fsEncode("a\0"))).toStartWith("ValueError: ");
});

test("fsDecode: UTF-8 として読めないバイトは 1 つずつ U+DC80〜U+DCFF にする", () => {
  const dec = (...b: number[]) => fsDecode(Uint8Array.from(b));
  expect(dec(0x61, 0xff, 0x62)).toBe("a\udcffb");
  expect(dec(0xc0, 0xaf)).toBe("\udcc0\udcaf");
  expect(dec(0xe0, 0x9f, 0x80)).toBe("\udce0\udc9f\udc80");
  expect(dec(0xed, 0xa0, 0x80)).toBe("\udced\udca0\udc80");
  expect(dec(0xf0, 0x8f, 0x80, 0x80)).toBe("\udcf0\udc8f\udc80\udc80");
  expect(dec(0xf4, 0x90, 0x80, 0x80)).toBe("\udcf4\udc90\udc80\udc80");
  expect(dec(0xc3)).toBe("\udcc3");
  expect(dec(0xe3, 0x81, 0x82, 0xf0, 0x9f, 0x98, 0x80)).toBe("あ😀");
});

test("realpath: symlink を辿った後で .. を上がり、輪と無い部分は字面のまま残す", () => {
  const real = (p: string) => realpath(p, () => d).replace(d, "$D");
  expect(["la/f.txt", "a/x/abs/..", "a/x/abs/f.txt", "loop1", "loop1/z", "dangling/q", "nope/../c", "c/..", "./a//x/..", "nope/q/../../la/f.txt", "nope/la/f.txt", "dangling/../la/f.txt"].map(real)).toEqual([
    "$D/a/f.txt",
    "$D",
    "$D/b/f.txt",
    "$D/loop1",
    "$D/loop1/z",
    "$D/nowhere/q",
    "$D/c",
    "$D",
    "$D/a",
    "$D/a/f.txt",
    "$D/nope/la/f.txt",
    "$D/a/f.txt",
  ]);
  for (const p of ["/a\0", "/nope/b/c\0"]) expect(thrown(() => realpath(p))).toStartWith("ValueError: ");
  expect(thrown(() => realpath("/nope/b/c\ud800"))).toStartWith("UnicodeEncodeError: ");
});

test("realpath: links を渡しても結果は同じで、在る要素だけを覚える", () => {
  const ps = ["la/f.txt", "a/x/abs/..", "a/x/abs/f.txt", "loop1", "loop1/z", "dangling/q", "nope/../c", "nope/q/../../la/f.txt", "nope/la/f.txt", "dangling/../la/f.txt"];
  const links = new Map<string, string | false | null>();
  const want = ps.map((p) => realpath(p, () => d));
  // 2 周目は表を引く側を通る
  for (let i = 0; i < 2; i++) expect(ps.map((p) => realpath(p, () => d, undefined, links))).toEqual(want);
  expect(links.get(`${d}/la`)).toBe("a");
  expect(links.get(`${d}/a`)).toBe(false);
  expect([...links.values()]).not.toContain(null);
  expect([...links.keys()].filter((k) => k.includes("nope") || k.endsWith("/q"))).toEqual([]);
  // 覚えた結果は fs より先に引く (c は symlink ではないが、表では a を指す symlink)
  expect(realpath("c", () => d, undefined, new Map([[`${d}/c`, "a"]]))).toBe(`${d}/a`);
});

test("realpath: 期限を過ぎていれば、要素の多いパスの途中で投げる", () => {
  const p = `${d}/${"a/../".repeat(200)}b/f.txt`;
  const at = (now: number) => () => realpath(p, () => d, { entries: 1, until: 5, now: () => now });
  expect(at(0)()).toBe(`${d}/b/f.txt`);
  expect(at(10)).toThrow(GlobBudgetExceeded);
  // 無い dir の下は fs に聞かないので、要素が多くても時計を読まない (絵文字の名前も)
  for (const name of ["a", "😀"]) {
    const deep = `${d}/nope${`/${name}`.repeat(200)}`;
    expect(realpath(deep, () => d, { entries: 1, until: 5, now: () => 10 })).toBe(deep);
  }
});

test("lexists / isdir: lexists は切れた symlink も数え、isdir は symlink を辿る。NUL は false", () => {
  expect([lexists(join(d, "dangling")), lexists(join(d, "nope")), lexists("a\0")]).toEqual([true, false, false]);
  expect([isdir(join(d, "la")), isdir(join(d, "c")), isdir(join(d, "dangling")), isdir("a\0")]).toEqual([true, false, false, false]);
});

test("listdir: dironly は dir と dir への symlink だけ。開けない dir は空", () => {
  expect(listdir(d, false).sort()).toEqual(["a", "b", "c", "dangling", "la", "loop1", "loop2"]);
  expect(listdir(d, true).sort()).toEqual(["a", "b", "la"]);
  expect(listdir(join(d, "nope"), false)).toEqual([]);
  expect(listdir(join(d, "c"), false)).toEqual([]);
});

test("charge: 残りが 0 になるまでは通し、下回るか期限を過ぎたら GlobBudgetExceeded。budget が無ければ数えない", () => {
  const budget = { entries: 3, until: 100, now: () => 100 };
  charge(budget, 3);
  expect(budget.entries).toBe(0);
  expect(() => charge(budget, 1)).toThrow(GlobBudgetExceeded);
  expect(() => charge({ entries: 3, until: 100, now: () => 101 }, 0)).toThrow(GlobBudgetExceeded);
  expect(() => charge(undefined, 1_000_000)).not.toThrow();
});
