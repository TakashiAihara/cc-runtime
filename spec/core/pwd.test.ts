// src/core/pwd.ts を直に呼ぶ。期待値は Python の pwd.getpwnam / getpwuid と同じ passwd の引き方
import { expect, test } from "bun:test";
import { pyExcText } from "../../src/core/py-error.ts";
import { getpwnamDir, getpwuidDir } from "../../src/core/pwd.ts";

/** getent の 6 番目の欄 */
const getent = (key: string) => Bun.spawnSync(["getent", "passwd", key]).stdout.toString().trim().split(":")[5];

test("getpwnamDir / getpwuidDir: passwd の home。居なければ undefined", () => {
  expect(getpwnamDir("root")).toBe("/root");
  expect(getpwuidDir(0)).toBe("/root");
  const uid = process.getuid!();
  expect(getent(String(uid))).toStartWith("/");
  expect(getpwuidDir(uid)).toBe(getent(String(uid))!);
  expect(getpwnamDir("no_such_user_zz")).toBeUndefined();
  expect(getpwuidDir(4294967000)).toBeUndefined();
});

test("getpwnamDir: name の NUL は ValueError", () => {
  let text = "投げなかった";
  try {
    getpwnamDir("a\0b");
  } catch (e) {
    text = pyExcText(e);
  }
  expect(text).toStartWith("ValueError: ");
});
