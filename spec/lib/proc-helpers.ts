// run.ts で足りないところを埋める道具。
//   - runBytes: stdout / stderr を byte のまま受ける (run は UTF-8 の文字列にするので NUL や不正な byte が化ける)
//   - runInOwnGroup: Claude Code と同じく hook を自分の process group で起こし、group ごと signal を送る
//   - pathWithout: system の道具の一部を抜いた PATH (timeout / flock の無い macOS の素の環境などを作る)
//   - waitFor: 切り離された後始末を短い期限つきで待つ
import { existsSync, mkdirSync, readdirSync, symlinkSync } from "node:fs";
import { delimiter, join } from "node:path";
import { drain, envFor, inputOf, type RunOptions, runRaw } from "./run.ts";
import { type Sandbox, sysbin } from "./sandbox.ts";
import { waitFor } from "./wait.ts";

export type BytesResult = {
  exitCode: number | null;
  signal: string | null;
  stdout: Uint8Array;
  stderr: Uint8Array;
  durationMs: number;
  /** 抜けた後も切り離された子が pipe を握っていて、期限までに EOF が来なかった (RunResult と同じ) */
  drainTimedOut?: boolean;
};

/** run と同じ形で走らせ、出力を byte のまま返す */
export function runBytes(sb: Sandbox, argv: string[], opts: RunOptions = {}): Promise<BytesResult> {
  return runRaw(sb, argv, opts);
}

export type GroupRunResult = {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  /** signal を送ってから終わるまで */
  afterSignalMs: number;
  /** group の頭が抜けた後も、group の外に逃げた子が pipe を握っていて EOF が来なかった */
  drainTimedOut?: boolean;
};

/** group の頭が抜けた後に、出力の残りを待つ長さ。group の中の子は同じ signal を受けているので、これより残るのは外に逃げた子 */
const GROUP_DRAIN_MS = 1000;
/** signal を送っても止まらなければ group ごと KILL するまで */
const GROUP_KILL_MS = 8000;

function killGroup(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pid, sig);
  } catch {
    // group はもう居ない
  }
}

/**
 * `/bin/sh -c <command>` を自分の process group (session) の頭として起こし、readyPath ができたら
 * group ごと signal を送る。Claude Code が hook を止めるときと同じ形 (group に TERM)。
 * readyPath が 3 秒でできなければ投げる。止まらなければ 8 秒で KILL する。
 * 頭が抜けた後、出力の残りは 1 秒まで待つ (group の外に逃げた子が pipe を握っていても返る)
 */
export async function runInOwnGroup(
  sb: Sandbox,
  command: string,
  sig: NodeJS.Signals,
  readyPath: string,
  opts: RunOptions = {},
): Promise<GroupRunResult> {
  const proc = Bun.spawn(["/bin/sh", "-c", command], {
    cwd: opts.cwd ?? sb.home,
    env: envFor(sb, opts.env),
    stdin: new Blob([inputOf(opts.stdin)]),
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  const out = drain(proc.stdout);
  const err = drain(proc.stderr);
  const decoder = new TextDecoder();
  const ready = await waitFor(() => existsSync(readyPath), 3000);
  if (!ready) {
    // 先に抜けていると group はもう無い (ESRCH)。それで投げると「ready ができなかった」が隠れる
    const exited = proc.exitCode !== null || proc.signalCode !== null;
    killGroup(proc.pid, "SIGKILL");
    await proc.exited;
    const how = exited ? ` (待つ間に抜けた: exit ${proc.exitCode} signal ${proc.signalCode})` : "";
    const { bytes } = await err.until(performance.now() + GROUP_DRAIN_MS);
    await out.until(performance.now());
    const stderr = decoder.decode(bytes).trim();
    throw new Error(`ready file did not appear: ${readyPath}${how}${stderr ? `\nstderr: ${stderr}` : ""}`);
  }
  const t0 = performance.now();
  killGroup(proc.pid, sig);
  const guard = setTimeout(() => killGroup(proc.pid, "SIGKILL"), GROUP_KILL_MS);
  await proc.exited;
  clearTimeout(guard);
  const deadline = performance.now() + GROUP_DRAIN_MS;
  const [o, e] = await Promise.all([out.until(deadline), err.until(deadline)]);
  return {
    exitCode: proc.exitCode,
    signal: proc.signalCode === null ? null : String(proc.signalCode),
    stdout: decoder.decode(o.bytes),
    stderr: decoder.decode(e.bytes),
    afterSignalMs: performance.now() - t0,
    drainTimedOut: !(o.complete && e.complete),
  };
}

/** 箱の PATH から system の道具 names を抜いたもの。偽物の bin (sb.bin) は先頭に残す */
export function pathWithout(sb: Sandbox, names: string[]): string {
  const deny = new Set(names);
  const dir = join(sb.root, `sysbin-without-${names.join("-")}`);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
    const src = sysbin();
    for (const name of readdirSync(src)) {
      if (deny.has(name)) continue;
      symlinkSync(join(src, name), join(dir, name));
    }
  }
  return `${sb.bin}${delimiter}${dir}`;
}

/** pred が真になるまで見る (既定 3 秒)。期限内に真になれば true。実体は wait.ts */
export { waitFor };
