// 外の道具の呼び方。shell 版が呼んでいた道具 (git / gh / ccx-agent / herdr など) は同じ argv で呼ぶ。
// 描画は毎回走るので、道具の有無は PATH を自分で引いて確かめ、無い道具は spawn しない (shell 版は command -v で確かめていた)。
import { spawnEnv } from "../../../core/proc.ts";
import { commandV } from "../../../core/which.ts";

export type Env = Readonly<Record<string, string | undefined>>;

/** spawn に渡す env (undefined の key を落とす)。hook と同じく core/proc.ts の spawnEnv の 1 つを使う */
const envRecord = spawnEnv;

/**
 * `command -v <name>` の代わり: PATH の中の実行できるファイル。無ければ undefined。
 * 実体は core/which.ts の commandV (hook の core/proc.ts・core/run-cmd.ts の which と同じ引き方。PATH の空の要素は ".")
 */
export function which(name: string, env: Env): string | undefined {
  return commandV(name, env);
}

/** SIGALRM の後、SIGKILL までの猶予 (ALRM を trap して居座る子だけがここまで残る) */
const KILL_GRACE_MS = 1000;

export type Captured = {
  /** 起動できなかったときは 127 */
  code: number;
  stdout: string;
};

/**
 * 道具を走らせて stdout を取る (stderr は捨てる。shell 版の 2>/dev/null)。起動できなければ code 127。
 *
 * timeoutMs は shell 版の `perl -e 'alarm shift; exec @ARGV' 15 cr usage` の代わり (macOS に timeout(1) が無いので
 * shell 版は perl の alarm を使っていた)。alarm と同じく timeoutMs で子 1 つ (group ではない) に SIGALRM を送る。
 * shell 版はそこで終わりで、ALRM を trap する子は止まらなかった。ここではさらに KILL_GRACE_MS 後も残っていれば
 * SIGKILL を送る: 普通の子は ALRM の既定の動作 (終了) で先に抜けるので結果は変わらず、trap する子だけが
 * 裏の更新を握り続けなくなる。孫は撃たないので、孫が stdout を握ったまま残れば読み終わりはその孫次第
 * (shell 版の $(...) も同じ)。使っているのは裏で走る cr usage の 15 秒だけで、描画そのものは待たない。
 *
 * 外の道具を呼ぶ小道具は 3 つあり、それぞれ shell の別の書き方を写している (まとめると振る舞いが変わるので分けてある):
 *   - ここ (agents/claude/statusline/proc.ts の capture)  perl alarm。SIGALRM → 猶予の後 SIGKILL、子 1 つだけ
 *   - core/proc.ts の runTimed               `timeout -k <k> <n>`。TERM → k 秒後 KILL、process group ごと、期限切れは 124
 *   - core/run-cmd.ts の runCmd              `timeout <n>`。TERM だけ、process group ごと、期限切れは 124。出力は一時ファイルで受ける
 * `command -v` の代わりの which もそれぞれにあり、違いは which のコメントに書いた
 */
export async function capture(argv: string[], env: Env, opts: { cwd?: string; timeoutMs?: number } = {}): Promise<Captured> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(argv, {
      env: envRecord(env),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    });
  } catch {
    return { code: 127, stdout: "" };
  }
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  if (opts.timeoutMs !== undefined) {
    const send = (sig: NodeJS.Signals) => () => {
      try {
        proc.kill(sig);
      } catch {
        // もう終わった
      }
    };
    timers.push(setTimeout(send("SIGALRM"), opts.timeoutMs), setTimeout(send("SIGKILL"), opts.timeoutMs + KILL_GRACE_MS));
  }
  try {
    const stdout = await new Response(proc.stdout as ReadableStream<Uint8Array>).text();
    const code = await proc.exited;
    return { code, stdout };
  } catch {
    return { code: 1, stdout: "" };
  } finally {
    for (const t of timers) clearTimeout(t);
  }
}

/**
 * 描画の終わりを待たずに走らせて置いていく (shell 版の `cmd >/dev/null 2>&1 & disown`)。
 * 入出力は捨てる (描画の stdout を握らせると Claude Code が EOF を待ち続ける)
 */
export function detach(argv: string[], env: Env, cwd?: string): void {
  try {
    const p = Bun.spawn(argv, {
      env: envRecord(env),
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      ...(cwd !== undefined ? { cwd } : {}),
    });
    p.unref();
  } catch {
    // 起動できなくても描画は止めない
  }
}

/** 自分 (cc-runtime) を呼び直す argv の頭。実体は core/self.ts の 1 つ */
export { selfCommand } from "../../../core/self.ts";
