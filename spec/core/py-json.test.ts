// Python の json.dumps (既定) と同じ文字列を書くこと (src/core/py-json.ts)。Python で書かれていた hook の出力を、
// 移した後も同じバイト列にするためのもの。期待値は python3 -c 'import json; print(json.dumps(...))' の出力。
import { expect, test } from "bun:test";
import { pyDumpsAscii, pyDumpsVal } from "../../src/core/py-json.ts";

test("区切りは ', ' と ': '、ASCII 以外と制御文字は \\uXXXX (surrogate は対のまま 2 つ)", () => {
  expect(pyDumpsAscii({ a: "あ\u007f\u0001\"\\/😀", b: [1, null, true] })).toBe(
    '{"a": "\\u3042\\u007f\\u0001\\"\\\\/\\ud83d\\ude00", "b": [1, null, true]}',
  );
});

test("改行とタブは短い形 (\\n \\t)", () => {
  expect(pyDumpsAscii(["x\ny\tz\r"])).toBe('["x\\ny\\tz\\r"]');
});

// 期待値は python3 -c 'import json; print(ascii(json.dumps(s, ensure_ascii=False)))'
test("ensure_ascii=False は ASCII 以外と U+007F をそのまま、制御文字は escape し、片割れの surrogate もそのまま書く", () => {
  expect(pyDumpsVal("あ\u007f\u0001\n\"", false)).toBe('"あ\u007f\\u0001\\n\\""');
  expect(pyDumpsVal("a\ud800\n", false)).toBe('"a\ud800\\n"');
});
