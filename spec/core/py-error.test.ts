// src/core/py-error.ts を直に呼ぶ。期待値は Python 3.12.13 が投げる例外の型名と str(e)
import { expect, test } from "bun:test";
import { pyDictGet, PyError, pyExcText, pyGetItem, pyIter, pyTypeName } from "../../src/core/py-error.ts";

/** 投げた例外を `型名: 文言` にする */
const thrown = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    return pyExcText(e);
  }
  return "投げなかった";
};

test("pyTypeName: JSON の値の型名。小数点の付いた整数は int", () => {
  expect([null, undefined, true, 1, 1.0, 1.5, "s", [], {}].map(pyTypeName)).toEqual(["NoneType", "NoneType", "bool", "int", "int", "float", "str", "list", "dict"]);
});

test("pyGetItem: 無い key は KeyError で、文言は key の repr", () => {
  expect(pyGetItem({ a: 0 }, "a")).toBe(0);
  expect(thrown(() => pyGetItem({}, "guard"))).toBe("KeyError: 'guard'");
  expect(thrown(() => pyGetItem({}, "a'b\n"))).toBe(`KeyError: "a'b\\n"`);
  expect(thrown(() => pyGetItem({}, `a"'b`))).toBe(`KeyError: 'a"\\'b'`);
  expect(thrown(() => pyGetItem({}, "a\\b"))).toBe("KeyError: 'a\\\\b'");
  expect(thrown(() => pyGetItem({}, "\u200b"))).toBe("KeyError: '\\u200b'");
  // object の prototype にある名前は key ではない
  expect(thrown(() => pyGetItem({}, "toString"))).toBe("KeyError: 'toString'");
});

test("pyGetItem: dict でないものは TypeError で、型ごとに文言が違う", () => {
  expect(thrown(() => pyGetItem([1], "k"))).toBe("TypeError: list indices must be integers or slices, not str");
  expect(thrown(() => pyGetItem("s", "k"))).toBe("TypeError: string indices must be integers, not 'str'");
  expect(thrown(() => pyGetItem(1, "k"))).toBe("TypeError: 'int' object is not subscriptable");
  expect(thrown(() => pyGetItem(null, "k"))).toBe("TypeError: 'NoneType' object is not subscriptable");
});

test("pyDictGet: dict の無い key は undefined、dict でなければ AttributeError", () => {
  expect(pyDictGet({ a: 1 }, "a")).toBe(1);
  expect(pyDictGet({}, "toString")).toBeUndefined();
  expect(thrown(() => pyDictGet([], "k"))).toBe("AttributeError: 'list' object has no attribute 'get'");
});

test("pyIter: list は要素、str は code point ごと、dict は key。他は TypeError", () => {
  expect(pyIter([1, 2])).toEqual([1, 2]);
  expect(pyIter("a😀")).toEqual(["a", "😀"]);
  expect(pyIter({ b: 1, a: 2 })).toEqual(["b", "a"]);
  expect(thrown(() => pyIter(3))).toBe("TypeError: 'int' object is not iterable");
  expect(thrown(() => pyIter(null))).toBe("TypeError: 'NoneType' object is not iterable");
});

test("pyExcText: Error は `型名: 文言`、他の値は Exception", () => {
  expect(pyExcText(new PyError("ValueError", "bad"))).toBe("ValueError: bad");
  expect(pyExcText("boom")).toBe("Exception: boom");
});
