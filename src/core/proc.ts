// 外の道具を呼ぶための小道具。shell 版が `timeout -k` / `&` / setsid / command -v でしていたことを TS で持つ。
//
// 外の道具を呼ぶ小道具は 3 つあり、それぞれ shell の別の書き方を写している (まとめると振る舞いが変わるので分けてある):
//   - ここ (core/proc.ts の runTimed)          `timeout -k <k> <n>`。TERM → k 秒後 KILL、process group ごと、期限切れは 124。
//                                             出力は pipe で受け、子が終われば孫が握っていても短い猶予で戻る。道具は名前のまま spawn に渡す
//   - core/run-cmd.ts の runCmd                `timeout <n>`。TERM だけ (KILL に上げない)、process group ごと、期限切れは 124。
//                                             出力は一時ファイルで受け (孫が pipe を握って止まらないように)、`>> file` / `2>&1` も持つ
//   - agents/claude/statusline/proc.ts の capture           perl の `alarm`。SIGALRM → 猶予の後 SIGKILL、子 1 つだけ (group ではない)
// `command -v` (which) は 3 つとも core/which.ts の commandV を通す (PATH の空の要素は ".")。
// "/" を含む名前の扱いだけ違う: ここと statusline は `command -v` と同じく実行できるファイルでなければ undefined、
// run-cmd は名前のまま spawn に任せる (shell が `./x` をそのまま exec して 126 / 127 を決めるのと同じ向き)
import { isAbsolute } from "node:path";
import { expanduser } from "./py-os.ts";
import { commandV } from "./which.ts";

type Env = Readonly<Record<string, string | undefined>>;

/** Bun.spawn に渡す env (undefined の key を落とす) */
export function spawnEnv(env: Env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  return out;
}

/**
 * PATH から name を探す (shell の `command -v`)。無ければ undefined。
 * 以前は Bun.which で、PATH の空の要素 (今のディレクトリ) を飛ばしていた。shell 版と同じく引くよう core/which.ts に揃えた
 */
export function which(name: string, env: Env): string | undefined {
  return commandV(name, env);
}

export type TimedResult = {
  /** 終了コード。起動できなかった・signal で止まったときは 0 以外 (timeout(1) と同じく成功ではない) */
  exitCode: number;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  /** 起動できなかった (PATH に無いなど) */
  notFound: boolean;
  /** 起動できなかったときの errno の名前 (ENOENT / EACCES など) */
  spawnError?: string | undefined;
};

export type TimedOptions = {
  env: Env;
  /** TERM を送るまでの秒数。undefined なら上限を掛けない */
  timeoutSec?: number;
  /** TERM の後 KILL までの秒数 (timeout -k)。既定 1 */
  killAfterSec?: number;
  /** stdin に流すもの。省略すると /dev/null */
  stdin?: string;
  captureStdout?: boolean;
  captureStderr?: boolean;
  cwd?: string;
};

/** 子が終わってから出力の EOF を待つ上限。子の書いた分は pipe に残っているので、それを読み切る間だけ置く */
const DRAIN_MS = 200;

function killGroup(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pid, sig);
  } catch {
    // group はもう居ない
  }
}

/**
 * argv を走らせて終わりを待つ。timeoutSec を渡すと `timeout -k <killAfter> <timeoutSec>` と同じく、
 * 上限で TERM、それでも残れば killAfter 秒後に KILL する。timeout(1) と同じく子を自分の process group に置き、
 * signal は group ごとに送る (上限の TERM は同じ group の孫にも届く)。子が終わった後は何も送らないので、孫が残ることがある
 * (子が自分で先に終わった、TERM で子だけが終わって無視した孫が残った)。
 * 子が終わったら、孫が出力の pipe を握っていても DRAIN_MS だけ待ち、そこまでの出力と子の終了コードで戻る
 */
export async function runTimed(argv: readonly string[], opts: TimedOptions): Promise<TimedResult> {
  const limited = opts.timeoutSec !== undefined;
  let proc: Bun.Subprocess<"pipe" | "ignore", "pipe" | "ignore", "pipe" | "ignore">;
  try {
    proc = Bun.spawn([...argv], {
      env: spawnEnv(opts.env),
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      stdin: opts.stdin === undefined ? "ignore" : "pipe",
      stdout: opts.captureStdout ? "pipe" : "ignore",
      stderr: opts.captureStderr ? "pipe" : "ignore",
      detached: limited,
    });
  } catch (e) {
    const spawnError = (e as NodeJS.ErrnoException).code;
    return { exitCode: 127, timedOut: false, stdout: "", stderr: `${argv[0] ?? ""}: command not found\n`, notFound: true, spawnError };
  }
  if (opts.stdin !== undefined && proc.stdin && typeof proc.stdin !== "number") {
    const sink = proc.stdin;
    try {
      sink.write(opts.stdin);
      await sink.end();
    } catch {
      // 子が stdin を読まずに抜けた
    }
  }
  let timedOut = false;
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const giveUp = Promise.withResolvers<undefined>();
  if (limited) {
    const termMs = (opts.timeoutSec ?? 0) * 1000;
    const killMs = termMs + (opts.killAfterSec ?? 1) * 1000;
    timers.push(
      setTimeout(() => {
        timedOut = true;
        killGroup(proc.pid, "SIGTERM");
      }, termMs),
      setTimeout(() => killGroup(proc.pid, "SIGKILL"), killMs),
    );
    void proc.exited.then(() => {
      for (const t of timers) clearTimeout(t);
      setTimeout(() => giveUp.resolve(undefined), DRAIN_MS).unref();
    });
  }
  const read = async (s: unknown): Promise<string> => {
    if (!(s instanceof ReadableStream)) return "";
    const reader = (s as ReadableStream<Uint8Array>).getReader();
    const chunks: Uint8Array[] = [];
    try {
      for (;;) {
        const r = await Promise.race([reader.read(), giveUp.promise]);
        if (r === undefined) void reader.cancel().catch(() => {});
        if (r === undefined || r.done) break;
        chunks.push(r.value);
      }
    } catch {
      return "";
    }
    return new TextDecoder().decode(Buffer.concat(chunks));
  };
  const [stdout, stderr] = await Promise.all([read(proc.stdout), read(proc.stderr), proc.exited]);
  const code = proc.exitCode ?? 128;
  return { exitCode: timedOut && code === 0 ? 124 : code, timedOut, stdout, stderr, notFound: false };
}

export type DetachOptions = {
  env: Env;
  /** setsid で別の session に置く (hook の process group への signal を受けない)。false なら shell の `&` と同じく同じ group */
  newSession: boolean;
  /** stdin に流すもの。省略すると /dev/null */
  stdin?: string;
  /** stdout と stderr を向ける fd。省略すると /dev/null */
  outFd?: number;
};

/**
 * 切り離して起こし、終わりを待たない (shell の `( ... &)`)。出力は捨てるか outFd に向けるので、
 * hook の stdout を握ったまま残らない (握ると読む側の Claude Code が EOF まで待つ)。
 * stdin は渡し終えるまで待つ (待たずに抜けると子が途中までしか読めない)。起こせなければ false
 */
export async function spawnDetached(argv: readonly string[], opts: DetachOptions): Promise<boolean> {
  let proc: Bun.Subprocess<"pipe" | "ignore", number | "ignore", number | "ignore">;
  try {
    proc = Bun.spawn([...argv], {
      env: spawnEnv(opts.env),
      stdin: opts.stdin === undefined ? "ignore" : "pipe",
      stdout: opts.outFd ?? "ignore",
      stderr: opts.outFd ?? "ignore",
      detached: opts.newSession,
    });
  } catch {
    return false;
  }
  if (opts.stdin !== undefined && proc.stdin && typeof proc.stdin !== "number") {
    const sink = proc.stdin;
    try {
      sink.write(opts.stdin);
      await sink.end();
    } catch {
      // 子が stdin を読まずに抜けた
    }
  }
  proc.unref();
  return true;
}

/** 自分 (cc-runtime) を呼び直す argv の頭。実体は core/self.ts の 1 つ */
export { selfCommand } from "./self.ts";

/**
 * Python の os.path.expanduser("~") の起点: HOME が無ければ passwd の home、空なら "/"。passwd に居なければ (Python は "~") "/"。
 * 値がある HOME はそのまま返す。空の文字列を返すと join した先が cwd の相対になり、cwd を読み書きする
 */
export function homeOf(env: Env): string {
  return env.HOME || (absoluteHome(expanduser("~", env)) ?? "/");
}

/**
 * ファイルを実行したり配線の起点にしたりする home (か CLAUDE_CONFIG_DIR)。相対パスは cwd (どこかの repo) を指すので undefined にし、
 * 呼び手は「そこにファイルが無い」と同じに扱う
 */
export function absoluteHome(home: string): string | undefined {
  return isAbsolute(home) ? home : undefined;
}
