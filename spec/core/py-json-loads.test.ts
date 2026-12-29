// Python の json.loads と同じ値で読むこと (src/core/py-json-loads.ts)。
// 期待値は python3 (3.12.13) の json.loads で確かめた。深さの上限だけは Python の版で違うので、この読み手の約束 (9998 段まで) を見る
import { describe, expect, test } from "bun:test";
import { PyJsonError, pyLoads, pyTryLoads } from "../../src/core/py-json-loads.ts";
import { hasLoneSurrogate, PyNum, pyPlain, type PyVal, pyRepr, pyStr } from "../../src/core/py-value.ts";

const num = (text: string, isFloat: boolean) => expect.objectContaining({ text, isFloat });
const bytes = (...b: number[]) => new Uint8Array(b);
const utf8 = (s: string) => new TextEncoder().encode(s);
const arrays = (n: number) => `${"[".repeat(n)}${"]".repeat(n)}`;
const objects = (n: number) => `${'{"a":'.repeat(n)}1${"}".repeat(n)}`;

describe("数", () => {
  test.each([
    ["-0", "0", false],
    ["-0.0", "-0.0", true],
    ["1.0", "1.0", true],
    ["100.0", "100.0", true],
    ["1e16", "1e+16", true],
    ["-1e16", "-1e+16", true],
    ["9999999999999998.0", "9999999999999998.0", true],
    ["1e-4", "0.0001", true],
    ["1e-5", "1e-05", true],
    ["1.5e-7", "1.5e-07", true],
    ["1e100", "1e+100", true],
    ["9007199254740993", "9007199254740993", false],
    ["NaN", "NaN", true],
    ["Infinity", "Infinity", true],
    ["-Infinity", "-Infinity", true],
  ] as const)("%s は Python が書く %s になる", (src, text, isFloat) => {
    expect(pyLoads(src)).toEqual(num(text, isFloat));
  });

  test("PyNum は number の値を持ち、-0 は 0、-0.0 は -0", () => {
    const [int, float, big, frac] = pyLoads("[-0, -0.0, 12345678901234567890, 1.5]") as PyNum[];
    expect([int, float, big, frac].every((n) => n instanceof PyNum)).toBe(true);
    expect(Object.is(int!.value, 0)).toBe(true);
    expect(Object.is(float!.value, -0)).toBe(true);
    expect(big!.value).toBe(12345678901234567000);
    expect(frac!.value).toBe(1.5);
  });

  test("digits で桁の上限を外せる", () => {
    expect(pyLoads("1".repeat(4301), { digits: Number.POSITIVE_INFINITY })).toEqual(num("1".repeat(4301), false));
    expect(pyTryLoads("111", { digits: 2 })).toBeUndefined();
  });

  test("4300 桁の整数は桁を落とさず読み、4301 桁は読めない (符号は数えない)", () => {
    expect(pyLoads("9".repeat(4300))).toEqual(num("9".repeat(4300), false));
    expect(pyLoads(`-${"9".repeat(4300)}`)).toEqual(num(`-${"9".repeat(4300)}`, false));
    expect(() => pyLoads("1".repeat(4301))).toThrow(PyJsonError);
    expect(() => pyLoads(`-${"1".repeat(4301)}`)).toThrow(PyJsonError);
  });

  test("4300 桁を越えても小数と指数の形は読む", () => {
    expect(pyLoads(`0.${"1".repeat(5000)}`)).toEqual(num("0.1111111111111111", true));
    expect(pyLoads(`${"1".repeat(4301)}.0`)).toEqual(num("Infinity", true));
    expect(pyLoads(`${"1".repeat(4301)}e0`)).toEqual(num("Infinity", true));
  });
});

describe("文字列", () => {
  test("片割れの surrogate はそのまま持ち、対は 1 文字になる", () => {
    expect(pyLoads('"\\ud800"')).toBe("\ud800");
    expect(pyLoads('"a\\udcffb"')).toBe("a\udcffb");
    expect(pyLoads('"\\ud83d\\ude00"')).toBe("😀");
  });

  test("escape の前後の文字の並びを落とさない", () => {
    expect(pyLoads('"ab\\ncd\\/\\b\\f\\"ef"')).toBe('ab\ncd/\b\f"ef');
  });

  test.each([
    ["\\x の escape", '"\\x41"'],
    ["16 進でない \\u", '"\\u12g4"'],
    ["\\U の escape", '"\\U0041"'],
    ["生の tab", '"a\tb"'],
    ["escape の後の生の tab", '"\\n\t"'],
    ["閉じていない", '"abc'],
    ["\\ で終わる", '"abc\\'],
    ["配列の中で \\ で終わる", '["a","b\\'],
  ])("%s は読めない", (_name, src) => {
    expect(() => pyLoads(src)).toThrow(PyJsonError);
  });

  test("末尾の \\ は、閉じていない文字列として読めない", () => {
    expect(() => pyLoads('["a","b\\')).toThrow("unterminated string");
  });
});

describe("object", () => {
  test("重複した key は最初の位置に最後の値", () => {
    expect([...(pyLoads('{"a":1,"b":2,"a":3}') as Map<string, PyVal>)]).toEqual([
      ["a", num("3", false)],
      ["b", num("2", false)],
    ]);
  });

  test("整数に見える key を先頭に並べ替えない", () => {
    expect([...(pyLoads('{"b":1,"10":2,"2":3}') as Map<string, PyVal>).keys()]).toEqual(["b", "10", "2"]);
  });
});

describe("BOM と UTF-8", () => {
  test("bytes の先頭の BOM は外す", () => {
    expect(pyLoads(bytes(0xef, 0xbb, 0xbf, 0x31))).toEqual(num("1", false));
  });

  test("bytes の先頭に BOM が 2 つあれば読めない", () => {
    expect(() => pyLoads(bytes(0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf, 0x31))).toThrow(PyJsonError);
  });

  test("str の先頭の BOM は受けない", () => {
    expect(() => pyLoads("\ufeff1")).toThrow(PyJsonError);
  });

  test("壊れた UTF-8 は読めない", () => {
    expect(() => pyLoads(bytes(0x22, 0xff, 0x22))).toThrow(PyJsonError);
    expect(pyLoads(utf8('"é"'))).toBe("é");
  });
});

describe("深さ", () => {
  test("9998 段は読み、9999 段は読めない (配列と object)", () => {
    expect(pyTryLoads(arrays(9998))).toBeDefined();
    expect(pyTryLoads(objects(9998))).toBeDefined();
    expect(() => pyLoads(arrays(9999))).toThrow(PyJsonError);
    expect(() => pyLoads(objects(9999))).toThrow(PyJsonError);
  });

  test("depth で段数を下げられる", () => {
    expect(pyTryLoads(arrays(3), { depth: 3 })).toBeDefined();
    expect(pyTryLoads(arrays(4), { depth: 3 })).toBeUndefined();
  });

  test("depth を 9998 より大きくすれば 9999 段も読む", () => {
    expect(pyTryLoads(arrays(9999), { depth: 9999 })).toBeDefined();
  });

  test("9998 段で読んだ値は 9998 段ある", () => {
    let v: PyVal | undefined = pyLoads(objects(9998));
    let depth = 0;
    for (; v instanceof Map; v = v.get("a")) depth++;
    expect(depth).toBe(9998);
  });

  test("200000 段でも例外が漏れない", () => {
    expect(pyTryLoads(arrays(200000))).toBeUndefined();
    expect(pyTryLoads(objects(200000))).toBeUndefined();
  });

  test("JS の stack が溢れる深さも読めないとする", () => {
    expect(() => pyLoads(arrays(1_000_000), { depth: Number.MAX_SAFE_INTEGER })).toThrow(PyJsonError);
  });
});

describe("読めなかった理由", () => {
  const limitOf = (src: string | Uint8Array, depth?: number): unknown => {
    try {
      pyLoads(src, depth === undefined ? {} : { depth });
    } catch (e) {
      return (e as PyJsonError).limit;
    }
    return "読めた";
  };

  test("桁・深さ・stack の溢れは上限", () => {
    expect(limitOf("1".repeat(4301))).toBe(true);
    expect(limitOf(arrays(9999))).toBe(true);
    expect(limitOf(arrays(1_000_000), Number.MAX_SAFE_INTEGER)).toBe(true);
  });

  test("構文の誤り・不正な escape・壊れた UTF-8 は上限でない", () => {
    expect(limitOf(bytes(0x22, 0xff, 0x22))).toBe(false);
    expect(limitOf("{")).toBe(false);
    expect(limitOf('"\\x41"')).toBe(false);
  });
});

describe("前後", () => {
  test("JSON の空白 4 種は読み飛ばす", () => {
    expect(pyLoads(" \t\r\n1 \t\r\n")).toEqual(num("1", false));
  });

  test.each(["", "1 2", "{} x", "[1]]", "\u00a01", "\f1", "[1,]", '{"a":1,}', "{a:1}", "01", "1.", ".5", "+1", "-NaN", "tru", "nullx"])(
    "%j は読めない",
    (src) => {
      expect(() => pyLoads(src)).toThrow(PyJsonError);
    },
  );
});

describe("str() / repr()", () => {
  test("list の中の nan / inf と、表示できない文字の escape", () => {
    const v = pyLoads('[NaN, Infinity, "\\u00a0\\u200b\\u007f\\u0085", "a\'b", {"k": null, "t": true}]');
    expect(pyRepr(v)).toBe("[nan, inf, '\\xa0\\u200b\\x7f\\x85', \"a'b\", {'k': None, 't': True}]");
  });

  test.each([
    ['"it\'s \\"x\\""', "'it\\'s \"x\"'"],
    ['"\\ud800"', "'\\ud800'"],
    ['"\\ue000"', "'\\ue000'"],
    ['"\\udb40\\udc01"', "'\\U000e0001'"],
    ['"\\udbff\\udfff"', "'\\U0010ffff'"],
    ['"\\ud83d\\ude00"', "'😀'"],
  ])("%s の repr は %s", (src, want) => {
    expect(pyRepr(pyLoads(src))).toBe(want);
  });

  test("float の str()", () => {
    expect(pyStr(pyLoads("-Infinity"))).toBe("-inf");
    expect(pyStr(pyLoads("1e16"))).toBe("1e+16");
    expect(pyStr(pyLoads('{"a":[1.0]}'))).toBe("{'a': [1.0]}");
  });
});

describe("片割れの surrogate を含むか", () => {
  test.each([
    ['"a\\ud800"', true],
    ['["a",["\\udc00"]]', true],
    ['{"\\ud800":1}', true],
    ['{"a":{"b":"\\udc00"}}', true],
    ['{"a":["\\ud83d\\ude00",1,null]}', false],
  ])("%s は %p", (src, want) => {
    expect(hasLoneSurrogate(pyLoads(src))).toBe(want);
  });
});

describe("素の object への変換", () => {
  test("数は number になり、__proto__ という key は自分の property になる", () => {
    const got = pyPlain(pyLoads('{"__proto__":{"x":1},"n":[NaN,1.5,null,"s"]}')) as Record<string, unknown>;
    expect(Object.keys(got)).toEqual(["__proto__", "n"]);
    expect(Object.getPrototypeOf(got)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(got, "__proto__")?.value).toEqual({ x: 1 });
    expect(got.n).toEqual([Number.NaN, 1.5, null, "s"]);
  });

  test("num を渡すと数はその結果になる", () => {
    expect(pyPlain(pyLoads('[1.0,{"a":1}]'), (n) => n.text)).toEqual(["1.0", { a: "1" }]);
    expect(pyPlain(pyLoads("1.0"), (n) => n.text)).toBe("1.0");
  });

  test("20 万段の object でも stack が溢れない", () => {
    let v: PyVal = null;
    for (let i = 0; i < 200_000; i++) v = new Map([["a", v]]);
    let got = pyPlain(v) as { a: unknown } | null;
    let depth = 0;
    for (; got !== null; got = got.a as { a: unknown } | null) depth++;
    expect(depth).toBe(200_000);
  });
});

// 値は読み手を通さず組み立てる (読み手は 9998 段で止まる)。再帰で辿ると JS の stack が溢れる深さ
test("hasLoneSurrogate は 20 万段の入れ子でも辿りきる (list と dict)", () => {
  const deep = (leaf: PyVal): PyVal => {
    let v = leaf;
    for (let i = 0; i < 100_000; i++) v = new Map([["k", [v]]]);
    return v;
  };
  expect(hasLoneSurrogate(deep("ok"))).toBe(false);
  expect(hasLoneSurrogate(deep("\ud800"))).toBe(true);
  expect(hasLoneSurrogate(deep(new Map([["\udc00", null]])))).toBe(true);
});
