// 1 つのコマンドを箱の中で走らせ、Claude Code から見える結果 (stdout / stderr / exit code / signal) を返す。
// Claude Code は hook を `/bin/sh -c '<command>'` で走らせ、stdin に payload の JSON を流して閉じる。ここも同じ形にする。
import type { Sandbox } from "./sandbox.ts";

export type RunResult = {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  /**
   * 走らせた先は抜けたが、切り離された子が stdout / stderr を握ったままで、期限までに EOF が来なかった。
   * そのときの stdout / stderr は期限までに届いた分だけ
   */
  drainTimedOut?: boolean;
};

export type RunOptions = {
  /** stdin に流すもの。object は JSON にする。省略すると空で閉じる */
  stdin?: string | object;
  /** 箱の env に足す / 上書きする env */
  env?: Record<string, string | undefined>;
  cwd?: string;
  /**
   * 既定 30 秒。Claude Code の hook の既定 timeout より短く切って、止まった hook を早く落とす。
   * 出力を読むのもこの期限まで (抜けた後に孫が pipe を握っていても、ここで読むのをやめる)
   */
  timeoutMs?: number;
};

/** 走らせた先が抜けた後、出力の残りを読むために最低限待つ時間 */
export const DRAIN_GRACE_MS = 250;

/** 箱の env に extra を重ねたもの (undefined の key は消す) */
export function envFor(sb: Sandbox, extra: RunOptions["env"]): Record<string, string> {
  const env: Record<string, string> = { ...sb.env };
  for (const [k, v] of Object.entries(extra ?? {})) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

/** stdin に流す文字列 (object は JSON) */
export function inputOf(stdin: RunOptions["stdin"]): string {
  if (stdin === undefined) return "";
  if (typeof stdin === "string") return stdin;
  return JSON.stringify(stdin);
}

export type Drain = {
  /** deadlineAt (performance.now() の時刻) まで EOF を待ち、届いた分を返す。期限が来たら読むのをやめて pipe を閉じる */
  until(deadlineAt: number): Promise<{ bytes: Uint8Array; complete: boolean }>;
};

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/**
 * pipe を裏で読み続ける。プロセスの終わりと pipe の EOF は別物で、切り離された孫が pipe を継いでいると
 * EOF は孫が抜けるまで来ない。読むことと読み終わりを待つことを分け、待つ方に期限をつける
 */
export function drain(stream: ReadableStream<Uint8Array>): Drain {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let complete = false;
  const pump = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) chunks.push(value);
      }
      complete = true;
    } catch {
      // 期限で cancel した
    }
  })();
  return {
    async until(deadlineAt) {
      if (!complete) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const left = Math.max(0, deadlineAt - performance.now());
        await Promise.race([pump, new Promise<void>((r) => (timer = setTimeout(r, left)))]);
        clearTimeout(timer);
      }
      const ok = complete;
      // 読み手を外す。握っている孫が書けば SIGPIPE で終わる (残ったものは Sandbox.dispose が止める)
      if (!ok) reader.cancel().catch(() => {});
      return { bytes: concat(chunks), complete: ok };
    },
  };
}

export type RawResult = {
  exitCode: number | null;
  signal: string | null;
  stdout: Uint8Array;
  stderr: Uint8Array;
  durationMs: number;
  drainTimedOut: boolean;
};

/** run / runBytes の中身。出力は byte のまま */
export async function runRaw(sb: Sandbox, argv: string[], opts: RunOptions = {}): Promise<RawResult> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const started = performance.now();
  const proc = Bun.spawn(argv, {
    cwd: opts.cwd ?? sb.home,
    env: envFor(sb, opts.env),
    stdin: new Blob([inputOf(opts.stdin)]),
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  const out = drain(proc.stdout);
  const err = drain(proc.stderr);
  // プロセスの寿命は Bun の timeout が切る。pipe の読み終わりは同じ期限まで (抜けたのが期限間際なら少しの猶予)
  await proc.exited;
  const deadline = Math.max(started + timeoutMs, performance.now() + DRAIN_GRACE_MS);
  const [o, e] = await Promise.all([out.until(deadline), err.until(deadline)]);
  return {
    exitCode: proc.exitCode,
    signal: proc.signalCode === null ? null : String(proc.signalCode),
    stdout: o.bytes,
    stderr: e.bytes,
    durationMs: performance.now() - started,
    drainTimedOut: !(o.complete && e.complete),
  };
}

const decoder = new TextDecoder();

/** argv をそのまま exec する */
export async function run(sb: Sandbox, argv: string[], opts: RunOptions = {}): Promise<RunResult> {
  const r = await runRaw(sb, argv, opts);
  return { ...r, stdout: decoder.decode(r.stdout), stderr: decoder.decode(r.stderr) };
}
