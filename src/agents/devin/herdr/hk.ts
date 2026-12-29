// hook herdr の 1 回の実行の持ち物: env、持ち時間 (deadline)、db の lock を待つ上限、外の道具の呼び方、stderr への 1 行。
//
// hook の timeout は 10 秒。入口で 8 秒の deadline を敷き、個々の外の道具は残り時間で打ち切る。これで db のロックや
// herdr の socket のハングがあっても、全部の呼び出しの合計が 10 秒を超えない。
// 切り離した子 (_rejudge) と auto-label の入口 (_label / _owns) は、それぞれ自分の持ち時間で deadline を敷き直す。
import type { Ctx } from "../../../core/io.ts";
import { runTimed, spawnEnv, which } from "../../../core/proc.ts";

type Env = Ctx["env"];

/** gh の区間と止まった理由の問いが deadline から残す秒数 (後続の herdr 呼び出しで最も重要な pane の report を守る) */
export const REPORT_RESERVE = 2.5;

/** 止まった理由の判定が人の入力を引くときに db の lock を待つ上限 (秒)。待ち切ると pane の report の持ち時間が残らないので短く切る */
export const PROMPT_WAIT = 1.0;

/** 外の道具の結果。起動できなかった・時間切れのときは返さない (python 版の run() が None を返したのと同じ) */
export type RunOut = { code: number; stdout: string; stderr: string };

export class Hk {
  /** 持ち時間の終わり (秒。performance.now() の時計) */
  deadline = Number.POSITIVE_INFINITY;
  /** sessions.db の lock を待つ上限 (秒) の今の値。hook は PROMPT_WAIT、切り離した子 (_rejudge) は長くする */
  dbWait = PROMPT_WAIT;

  constructor(
    readonly env: Env,
    private readonly errOut: (s: string) => void,
  ) {}

  /** 今 (秒、単調) */
  now(): number {
    return performance.now() / 1000;
  }

  /** 今から sec 秒の持ち時間を敷く */
  budget(sec: number): void {
    this.deadline = this.now() + sec;
  }

  /** 残りの持ち時間 (秒、0 以上) */
  remaining(): number {
    return Math.max(0, this.deadline - this.now());
  }

  /** stderr に 1 行 (hook の stdout は使わない) */
  log(msg: string): void {
    this.errOut(`devin-herdr: ${msg}\n`);
  }

  /**
   * 外の道具を走らせ、出力を受け取る。上限は timeoutSec と残りの持ち時間の短い方。残りが無い・起動できない・時間切れなら undefined。
   * 道具は env の PATH で引く
   */
  async run(argv: readonly string[], timeoutSec = 2, env: Env = this.env): Promise<RunOut | undefined> {
    const t = Math.min(timeoutSec, this.remaining());
    if (t <= 0) return undefined;
    const [name, ...args] = argv;
    if (name === undefined) return undefined;
    const bin = which(name, env);
    if (bin === undefined) return undefined;
    const r = await runTimed([bin, ...args], { env: spawnEnv(env), timeoutSec: t, killAfterSec: 0.5, captureStdout: true, captureStderr: true });
    if (r.notFound || r.timedOut) return undefined;
    return { code: r.exitCode, stdout: r.stdout, stderr: r.stderr };
  }

  /** 失敗の 1 行に添える stderr の頭 (python 版の (r.stderr if r else 'timeout/error')[:200]) */
  static why(r: RunOut | undefined): string {
    return r === undefined ? "timeout/error" : Array.from(r.stderr).slice(0, 200).join("");
  }
}
