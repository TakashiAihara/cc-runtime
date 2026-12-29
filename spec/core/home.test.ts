// homeOf / absoluteHome (src/core/proc.ts) と isOsError (src/core/fsx.ts) を直に呼ぶテスト。CC_IMPL に依らず流す
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isOsError } from "../../src/core/fsx.ts";
import { absoluteHome, homeOf } from "../../src/core/proc.ts";

/** passwd の自分の home (getent の 6 番目の欄) */
const passwdHome = Bun.spawnSync(["getent", "passwd", String(process.getuid?.())]).stdout.toString().trim().split(":")[5];

// Python の os.path.expanduser と同じ起点
test("homeOf: HOME が無ければ passwd の home、空なら /、それ以外はそのまま", () => {
  expect(passwdHome).toStartWith("/");
  expect(homeOf({})).toBe(passwdHome!);
  expect(homeOf({ HOME: "" })).toBe("/");
  expect(homeOf({ HOME: "/h/x/" })).toBe("/h/x/");
  expect(homeOf({ HOME: "rel" })).toBe("rel");
});

// passwd に居ない uid には chuid でしかなれない。root 以外の実行では飛ばす
test.skipIf(process.getuid?.() !== 0)("homeOf: HOME が無く passwd にも居なければ /", () => {
  expect(Bun.spawnSync(["getent", "passwd", "54321"]).exitCode, "前提: passwd に居ない").toBe(2);
  const proc = JSON.stringify(join(import.meta.dir, "../../src/core/proc.ts"));
  const r = Bun.spawnSync([process.execPath, "-e", `const { homeOf } = require(${proc}); process.setuid(54321); console.log(JSON.stringify([process.getuid(), homeOf({})]));`], { env: {} });
  expect(r.stdout.toString()).toBe('[54321,"/"]\n');
});

test("absoluteHome: 絶対パスだけを返す", () => {
  expect(absoluteHome("/h")).toBe("/h");
  expect(absoluteHome("/")).toBe("/");
  expect(absoluteHome("")).toBeUndefined();
  expect(absoluteHome("rel")).toBeUndefined();
  expect(absoluteHome("./h")).toBeUndefined();
  expect(absoluteHome("~")).toBeUndefined();
});

test("isOsError: errno と syscall を持つ失敗だけ。code を持つだけの引数の誤りは含めない", () => {
  const thrown = (path: string): unknown => {
    try {
      readFileSync(path);
    } catch (e) {
      return e;
    }
    return undefined;
  };
  expect(isOsError(thrown("/nonexistent/x"))).toBe(true);
  const bad = thrown("a\0b");
  expect((bad as { code?: unknown }).code).toBe("ERR_INVALID_ARG_VALUE");
  expect(isOsError(bad)).toBe(false);
  expect(isOsError(Object.assign(new Error("x"), { errno: -5 }))).toBe(false);
  expect(isOsError(Object.assign(new Error("x"), { syscall: "read" }))).toBe(false);
  expect(isOsError({ errno: -5, syscall: "read" })).toBe(false);
});
