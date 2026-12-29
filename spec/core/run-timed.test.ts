// 外の道具を上限つきで走らせる runTimed (src/core/proc.ts) の、孫が出力の pipe を握ったまま残るとき。
// 孫は別の process group に移るので、group への signal が届かない
import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runTimed } from "../../src/core/proc.ts";
import { ROOT } from "../lib/repo.ts";
import { Sandbox } from "../lib/sandbox.ts";
import { waitFor } from "../lib/wait.ts";

let sb: Sandbox;
let pidFile: string;

beforeEach(() => {
  sb = new Sandbox({ linkClaude: false });
  pidFile = sb.path("grandchild");
});
afterEach(() => {
  try {
    process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
  } catch {
    // 起きていない・もう居ない
  }
  sb.dispose();
});

const sh = (script: string, timeoutSec: number) =>
  runTimed(["/bin/sh", "-c", script], { env: { PATH: process.env.PATH, F: pidFile }, timeoutSec, killAfterSec: 0.2, captureStdout: true, captureStderr: true });
/** 8 秒だけ残る孫。pipe は継いだまま */
const HOLDER = `setsid sh -c 'echo $$ > "$F"; exec sleep 8' & while [ ! -s "$F" ]; do sleep 0.02; done;`;

const alive = (): boolean => {
  try {
    process.kill(Number(readFileSync(pidFile, "utf8")), 0);
    return true;
  } catch {
    return false;
  }
};

test.each([
  ["stdout", ""],
  ["stderr", " >&2"],
] as const)("別の group の孫が %s を握っていても、子が終われば上限を待たず、子の出力と終了コードを返す", async (stream, to) => {
  const start = performance.now();
  const r = await sh(`echo あ${to}; ${HOLDER} exit 3`, 5);
  const ms = performance.now() - start;
  expect(alive(), "前提: 孫はまだ居て pipe を握っている").toBe(true);
  expect(r[stream]).toBe("あ\n");
  expect([r.exitCode, r.timedOut]).toEqual([3, false]);
  expect(ms).toBeLessThan(1500);
});

test("TERM を無視する子は KILL で止め、孫が pipe を握っていてもそこまでの出力で戻る", async () => {
  const start = performance.now();
  const r = await sh(`trap '' TERM; echo あ; ${HOLDER} i=0; while [ $i -lt 80 ]; do sleep 0.1; i=$((i+1)); done`, 1);
  const ms = performance.now() - start;
  expect(alive(), "前提: 孫はまだ居て pipe を握っている").toBe(true);
  expect(r.stdout).toBe("あ\n");
  expect(r.timedOut).toBe(true);
  expect(r.exitCode).not.toBe(0);
  expect(ms, "TERM の 0.2 秒後の KILL までは待つ").toBeGreaterThan(1190);
  expect(ms).toBeLessThan(2500);
});

test("上限に達したら、同じ group の孫も止める", async () => {
  const r = await sh(`sleep 8 & echo $! > "$F"; wait`, 0.5);
  expect(r.timedOut).toBe(true);
  expect(await waitFor(() => !alive(), 2000)).toBe(true);
});

test("終わった子の出力は、pipe の容量を超えても全部返す", async () => {
  const r = await sh("head -c 300000 /dev/zero | tr '\\0' x", 5);
  expect([r.exitCode, r.timedOut, r.stdout.length]).toEqual([0, false, 300000]);
});

test("戻った後に上限の timer も孫の握る pipe も残さない (呼んだプロセスがすぐ終われる)", async () => {
  const script = sb.write(
    "quick.ts",
    `import { runTimed } from ${JSON.stringify(join(ROOT, "src/core/proc.ts"))};\nconst r = await runTimed(["/bin/sh", "-c", process.env.HOLD], { env: process.env, timeoutSec: 8, captureStdout: true });\nconsole.log(r.exitCode);\n`,
  );
  const start = performance.now();
  const p = Bun.spawnSync([process.execPath, script], { env: { PATH: process.env.PATH, HOME: sb.home, F: pidFile, HOLD: HOLDER }, stdout: "pipe", stderr: "inherit" });
  expect(p.stdout.toString()).toBe("0\n");
  expect(performance.now() - start).toBeLessThan(4000);
  expect(alive(), "前提: 孫はまだ居る").toBe(true);
});
