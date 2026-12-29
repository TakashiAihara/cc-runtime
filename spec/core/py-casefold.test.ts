// Python の str.casefold() と同じ文字列にすること (src/core/py-casefold.ts)。
// 個別の例の期待値は python3 -c 'print(ascii(s.casefold()))' の出力 (Python 3.13、Unicode 15.1)。
// 全 code point の期待値は spec/fixtures/py-casefold-3.12.txt (Python 3.12、Unicode 15.0。作り方はファイルの冒頭)。
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pyCasefold } from "../../src/core/py-casefold.ts";

test("ASCII は小文字にする", () => {
  expect(pyCasefold("ABC xyz 019 -_./")).toBe("abc xyz 019 -_./");
});

test("toLowerCase と違う文字: ß → ss、ﬁ → fi、ſ → s、K (U+212A) → k、ς → σ、ẞ → ss", () => {
  expect(pyCasefold("Straße ﬁle ſ \u212a ς ẞ")).toBe("strasse file s k σ ss");
});

test("ı (U+0131) はそのまま、İ (U+0130) は i + U+0307 (toLowerCase と同じ)", () => {
  expect(pyCasefold("ı")).toBe("ı");
  expect(pyCasefold("İ")).toBe("i\u0307");
});

test("Cherokee の小文字は大文字に畳む (casefold だけの向き)", () => {
  expect(pyCasefold("\uab70")).toBe("\u13a0");
});

test("astral の文字と片割れの surrogate", () => {
  expect(pyCasefold("\u{10400}")).toBe("\u{10428}");
  expect(pyCasefold("a\ud800B\udcff")).toBe("a\ud800b\udcff");
});

test("surrogate を除く全 code point で Python 3.12 の str.casefold() と同じ", () => {
  const want = new Map<number, string>();
  for (const line of readFileSync(join(import.meta.dir, "..", "fixtures", "py-casefold-3.12.txt"), "utf8").split("\n")) {
    if (line === "" || line.startsWith("#")) continue;
    const [c, ...folded] = line.split(" ").map((h) => Number.parseInt(h, 16));
    want.set(c!, String.fromCodePoint(...folded));
  }
  expect(want.size).toBe(1530);
  const diff: string[] = [];
  for (let c = 0; c <= 0x10ffff; c++) {
    if (c >= 0xd800 && c <= 0xdfff) continue;
    const ch = String.fromCodePoint(c);
    if (pyCasefold(ch) !== (want.get(c) ?? ch)) diff.push(c.toString(16));
  }
  expect(diff).toEqual([]);
});
