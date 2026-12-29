// ccx-collect: payload を ccx-agent に渡すだけ。ccx は全マシンには居ないので、居なければ何もしない。
// 収集は観測であって関門ではないので、何があっても exit 0 で何も出さない。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { payload, preToolUseBash } from "../../lib/payload.ts";
import { run } from "../../lib/run.ts";
import { Sandbox } from "../../lib/sandbox.ts";
import { hookCommand } from "../../lib/targets.ts";

let sb: Sandbox;
beforeEach(() => {
  sb = new Sandbox();
});
afterEach(() => sb.dispose());

const collect = (stdin: string | object) => run(sb, hookCommand(sb, "ccx-collect"), { stdin });

describe("ccx-collect", () => {
  test("ccx-agent hook に payload を一字違わず流す", async () => {
    sb.stub("ccx-agent");
    // 末尾の改行まで含めて、受け取ったバイト列をそのまま渡す
    const stdin = `${JSON.stringify(preToolUseBash("ls -la"))}\n`;
    const r = await collect(stdin);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(sb.calls("ccx-agent")).toEqual([{ argv: ["hook"], stdin, cwd: sb.home }]);
  });

  test("ccx-agent の出力は hook の stdout / stderr に漏らさない", async () => {
    sb.stub("ccx-agent", { stdout: "spooled\n", stderr: "warn\n" });
    const r = await collect(payload("Stop"));
    // 呼ばれて出力したうえで漏れていないこと (呼ばない版で通らないように)
    expect(sb.calls("ccx-agent")).toHaveLength(1);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
  });

  test("ccx-agent が失敗しても exit 0 (PreToolUse では tool 呼び出しを止めうる)", async () => {
    sb.stub("ccx-agent", { stderr: "center unreachable\n", exit: 3 });
    const r = await collect(payload("PreToolUse"));
    expect(sb.calls("ccx-agent")).toHaveLength(1);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
  });

  test.each([
    ["payload あり", JSON.stringify(payload("Stop"))],
    ["空の stdin", ""],
  ])("ccx-agent が入っていない機械では何もせず exit 0 (%s)", async (_label, stdin) => {
    // 前提: 箱の PATH に ccx-agent が無い
    expect(Bun.which("ccx-agent", { PATH: sb.env.PATH ?? "" })).toBeNull();
    const r = await collect(stdin);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
  });
});
