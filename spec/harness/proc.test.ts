// spec/lib の道具そのもののテスト。hook ではなく、テストを走らせる側が約束どおりに動くかを見る。
//   - 走らせた先が切り離した子に stdout / stderr を握らせたまま抜けても、期限で返る (pipe の drain に期限がある)
//   - dispose() が箱から切り離されて残ったプロセスを止める
//   - sysbin の置き場を、自分のものでない / 他人が書ける dir なら使わない
//   - sentPayloads が body を stdin で受け取った送信も読める
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sentPayloads } from "../lib/collect-helpers.ts";
import { runBytes, runInOwnGroup } from "../lib/proc-helpers.ts";
import { run } from "../lib/run.ts";
import { isSafeCacheDir, pidsWithHome, Sandbox } from "../lib/sandbox.ts";

const hasProc = existsSync("/proc/self/environ");
const environOf = (pid: number): string => {
  try {
    return readFileSync(`/proc/${pid}/environ`, "latin1");
  } catch {
    return "";
  }
};
const linuxOnly = test.skipIf(!hasProc);

let sb: Sandbox;
beforeEach(() => {
  sb = new Sandbox({ linkClaude: false });
});
afterEach(() => sb.dispose());

describe("pipe を握ったまま残る孫がいても期限で返る", () => {
  // 孫 (sleep 20) が stdout / stderr を継いだまま残る。EOF を待つと 20 秒止まる
  const leak = "echo out; echo err >&2; sleep 20 &";

  test(
    "run: 親が抜けた後は timeoutMs で読むのをやめ、それまでに出たものは返す",
    async () => {
      const r = await run(sb, ["/bin/sh", "-c", leak], { timeoutMs: 300 });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toBe("out\n");
      expect(r.stderr).toBe("err\n");
      expect(r.durationMs).toBeLessThan(3000);
      expect(r.drainTimedOut).toBe(true);
    },
    10_000,
  );

  test(
    "runBytes も同じ",
    async () => {
      const r = await runBytes(sb, ["/bin/sh", "-c", leak], { timeoutMs: 300 });
      expect(r.exitCode).toBe(0);
      expect(Buffer.from(r.stdout).toString()).toBe("out\n");
      expect(Buffer.from(r.stderr).toString()).toBe("err\n");
      expect(r.durationMs).toBeLessThan(3000);
      expect(r.drainTimedOut).toBe(true);
    },
    10_000,
  );

  test(
    "pipe を握る孫がいなければ最後まで読む (期限で切らない)",
    async () => {
      const r = await run(sb, ["/bin/sh", "-c", "sleep 0.3; echo late"], { timeoutMs: 5000 });
      expect(r.stdout).toBe("late\n");
      expect(r.drainTimedOut).toBe(false);
    },
    10_000,
  );

  test(
    "runInOwnGroup: group の外 (別 session) に逃げた子が pipe を握っていても返る",
    async () => {
      const ready = sb.path("ready");
      // ready は逃げた子が別 session に移ってから書く。親が書くと、子が setsid する前に group ごと TERM が届き、
      // pipe を握る孫が残らないまま返ることがある (CI で 1 度起きた)
      const r = await runInOwnGroup(
        sb,
        `echo out; setsid sh -c ': > ${ready}; exec sleep 20' & exec sleep 30`,
        "SIGTERM",
        ready,
      );
      expect(r.signal).toBe("SIGTERM");
      expect(r.stdout).toBe("out\n");
      expect(r.afterSignalMs).toBeLessThan(5000);
      expect(r.drainTimedOut).toBe(true);
    },
    15_000,
  );

  test(
    "runInOwnGroup: ready を待つ間に抜けていたら、ESRCH ではなく ready が無いことで落ちる",
    async () => {
      await expect(runInOwnGroup(sb, "exit 3", "SIGTERM", sb.path("never"))).rejects.toThrow(/ready file did not appear/);
    },
    10_000,
  );
});

describe("dispose は箱から切り離されて残ったプロセスを止める", () => {
  linuxOnly(
    "HOME が箱のものを env に持つプロセスは dispose の後に残らない",
    async () => {
      const own = new Sandbox({ linkClaude: false });
      const home = own.home;
      const pidFile = own.path("stray.pid");
      let stray = 0;
      try {
        const r = await run(own, ["/bin/sh", "-c", `setsid sh -c 'echo $$ > ${pidFile}; exec sleep 30' > /dev/null 2>&1 < /dev/null &`]);
        expect(r.exitCode).toBe(0);
        const end = performance.now() + 3000;
        while (!(existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n")) && performance.now() < end) await Bun.sleep(20);
        stray = Number(readFileSync(pidFile, "utf8"));
        expect({ stray, alive: existsSync(`/proc/${stray}`), found: pidsWithHome(home).includes(stray) }).toEqual({
          stray,
          alive: true,
          found: true,
        });
      } finally {
        own.dispose();
      }
      expect(pidsWithHome(home)).toEqual([]);
      // 居ないか、KILL されて回収待ち (environ が空)
      expect(environOf(stray)).toBe("");
      expect(existsSync(own.root)).toBe(false);
    },
    10_000,
  );
});

describe("sysbin の置き場の確かめ", () => {
  let base: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "cc-spec-harness-"));
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  const make = (name: string, mode: number): string => {
    const d = join(base, name);
    mkdirSync(d);
    chmodSync(d, mode);
    writeFileSync(join(d, ".ready"), "");
    return d;
  };

  test("自分の dir で group / other が書けなければ使う", () => {
    expect(isSafeCacheDir(make("ok", 0o700))).toBe(true);
    expect(isSafeCacheDir(make("ok-read", 0o755))).toBe(true);
  });

  test("group か other が書ける dir は使わない", () => {
    expect(isSafeCacheDir(make("gw", 0o770))).toBe(false);
    expect(isSafeCacheDir(make("ow", 0o707))).toBe(false);
    expect(isSafeCacheDir(make("sticky", 0o1777))).toBe(false);
  });

  test("symlink は (先が良い dir でも) 使わない", () => {
    const target = make("target", 0o700);
    const link = join(base, "link");
    symlinkSync(target, link);
    expect(isSafeCacheDir(link)).toBe(false);
  });

  test(".ready が無い dir や、dir でないものは使わない", () => {
    const d = join(base, "noready");
    mkdirSync(d, { mode: 0o700 });
    expect(isSafeCacheDir(d)).toBe(false);
    writeFileSync(join(base, "file"), "");
    expect(isSafeCacheDir(join(base, "file"))).toBe(false);
    expect(isSafeCacheDir(join(base, "missing"))).toBe(false);
  });
});

describe("sysbin の置き場の使い回し", () => {
  let base: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "cc-spec-harness-"));
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  // 別の bun で sysbin() を呼び、返った置き場を見る (sysbin はプロセスの中で 1 度しか決めないので)
  const probe = (): string => {
    const script = `import { sysbin } from ${JSON.stringify(join(import.meta.dir, "..", "lib", "sandbox.ts"))}; console.log(sysbin());`;
    const r = Bun.spawnSync([process.execPath, "-e", script], {
      env: { PATH: process.env.PATH ?? "", TMPDIR: base },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    return r.stdout.toString().trim();
  };

  test(
    "2 度目は同じ置き場を使い、他人が書ける置き場は使わずにこの実行だけの置き場を作って終わりに消す",
    () => {
      const first = probe();
      expect(first.startsWith(join(base, "cc-spec-sysbin-"))).toBe(true);
      expect(existsSync(join(first, "sh"))).toBe(true);
      expect(probe()).toBe(first);
      chmodSync(first, 0o777);
      const other = probe();
      expect(other).not.toBe(first);
      expect(other.startsWith(`${first}.work-`)).toBe(true);
      expect(existsSync(other)).toBe(false);
    },
    30_000,
  );
});

describe("sentPayloads は body の渡し方を問わない", () => {
  const send = (args: string, stdin: string) =>
    run(sb, ["/bin/sh", "-c", `printf '%s' "$BODY" | curl ${args}`], { env: { BODY: stdin } });

  test("--data-raw の値", async () => {
    sb.stub("curl");
    await send(`-H @- --data-raw '{"a":1}'`, "Authorization: Bearer x");
    expect(sentPayloads(sb)).toEqual([{ a: 1 }]);
  });

  test.each([["--data-binary @-"], ["--data @-"], ["-d @-"], ["-d@-"], ["--json @-"]])("%s で stdin から", async (opt) => {
    sb.stub("curl");
    await send(`-X POST http://x ${opt}`, '{"b":2}');
    expect(sentPayloads(sb)).toEqual([{ b: 2 }]);
  });

  test("body が見つからなければ投げる (送ったことにしない)", async () => {
    sb.stub("curl");
    await send("-X POST http://x", "Authorization: Bearer x");
    expect(() => sentPayloads(sb)).toThrow(/body/);
  });
});

describe("dispose は HOME を差し替えて起こしたプロセスも止める", () => {
  linuxOnly(
    "HOME が相対でも dispose の後に残らない",
    async () => {
      const own = new Sandbox({ linkClaude: false });
      const pidFile = own.path("stray.pid");
      let stray = 0;
      try {
        const r = await run(own, ["/bin/sh", "-c", `setsid sh -c 'echo $$ > ${pidFile}; exec sleep 30' > /dev/null 2>&1 < /dev/null &`], {
          env: { HOME: "." },
        });
        expect(r.exitCode).toBe(0);
        const end = performance.now() + 3000;
        while (!(existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n")) && performance.now() < end) await Bun.sleep(20);
        stray = Number(readFileSync(pidFile, "utf8"));
        // pid を書いてから exec が済むまでの間、environ が空に見えることがある。読み直すとまた空に当たりうるので、読めた値を見る
        let environ = environOf(stray);
        while (environ === "" && performance.now() < end) {
          await Bun.sleep(20);
          environ = environOf(stray);
        }
        expect(environ.split("\0")).toContain("HOME=.");
      } finally {
        own.dispose();
      }
      // 居ないか、KILL されて回収待ち (environ が空)
      expect(environOf(stray)).toBe("");
    },
    10_000,
  );
});
