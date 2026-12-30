// 止まった理由 (あなた待ち / 相手待ちなど) の判定。claude の Stop hook が本文のある停止 (has-final-text) を分類するのと同じ判定を、
// core/stop-guard.ts (hook-scripts/stop-continuation-guard.py から移したもの) で行う。同じなのはこの分類だけで、transcript を読む
// 判定 (無言の停止・中断・heartbeat) は無い。結果は session-stopped/<sid> に残し、SessionStart (resume) はそれを読んで同じ印を送り直す。
// 理由が残っていない session (この機能の前に止まった / Stop に最終文が無かった・問いを止めていた) は、sessions.db の最後の
// message node が assistant の最終文なら、その本文で同じ判定をやり直す (本文が無ければ ❔ のまま。止まった証拠が無いので
// unexpected にはしない)。理由を決められなかった停止は user で残るので、判定し直さない。
// 判定し直しは切り離した子 (`devin hook herdr _rejudge <sid>`) が行い、hook は ❔ のまま先に報告する。
import { epochNs } from "../../../core/herdr-report.ts";
import { selfCommand, spawnDetached } from "../../../core/proc.ts";
import { acquireRejudgeLock, pendingOnUser, statusAnswer, STOPPED_VALUE } from "../../../core/stop-guard.ts";
import { pyStrip } from "../../../core/text.ts";
import { generation, lastAssistantText, lastPrompt, sessionInfo } from "./db.ts";
import { type Hk, PROMPT_WAIT, REPORT_RESERVE } from "./hk.ts";
import { declaredRole, publishLabel } from "./label.ts";
import { paneMetadata, reportLastActive } from "./report.ts";
import { lastActiveArgs, sessionEnded, sessionStopped, STOP_REASONS, writeStopped } from "./state.ts";

/** 判定し直しの子の持ち時間 (秒)。hook の予算 (8 秒) は継がない。この中で走るのは、問いの前の db の読み 2 回 (人の入力と最後の本文。
 * lock の待ちはそれぞれ REJUDGE_DB_WAIT まで)、問い、問いの後の世代の読み 1 回。問いは持ち時間から pane report の取り分を残した
 * 時刻で切れるので、読みが遅いと 15 秒より短くなる。ホスト 1 本の排他の待ち (既定 120 秒) は持ち時間の外 (acquire の上限が持つ) */
const REJUDGE_BUDGET = 20;
/** 子の db の読みが lock を待つ上限 (秒)。hook の PROMPT_WAIT (1 秒) は hook を止めないための短さで、子には当てはまらない */
const REJUDGE_DB_WAIT = 5;
/** 子の壁時計の上限 (秒)。排他の待ち 120 秒 + 持ち時間 20 秒 + 余裕。どこかで固まっても必ず終わり、ホストの排他を放す */
const REJUDGE_LIMIT = 180;
/** 問いを始めるのに要る残り時間 (秒)。これより少なければ聞かない */
const MIN_ASK_SEC = 3;

/**
 * Stop の止まった理由 (STOP_REASONS の値か unknown)。送る入力は payload の last_assistant_message と prompt_history の最後の入力。
 * unknown は最終文が無いときと CLAUDE_STOP_GUARD_DISABLE=1 (claude の Stop hook と同じく問いを止める) だけ。最終文があって
 * 理由を決められないとき (時間が足りない・入力が無い・答えが無い) は user。
 * prompt を渡されたら (切り離した子が自分で読んだ入力) 読み直さない
 */
export async function judgeStop(hk: Hk, sid: string, lastAssistant: unknown, prompt?: string): Promise<string> {
  if (typeof lastAssistant !== "string" || pyStrip(lastAssistant) === "") return "unknown";
  const text = pyStrip(lastAssistant);
  if (hk.env.CLAUDE_STOP_GUARD_DISABLE === "1") return "unknown";
  try {
    // 入力の読み込み (PROMPT_WAIT) と問いの待ち (MIN_ASK_SEC) を引くと pane の report の取り分 (REPORT_RESERVE) を割るなら、
    // 読みも問いもしない (sessionInfo が db の lock 待ちで持ち時間を使った後の Stop)。問いの上限は下で statusAnswer に渡す
    // deadline (持ち時間から REPORT_RESERVE を残した時刻) が持つ
    if (hk.remaining() < PROMPT_WAIT + MIN_ASK_SEC + REPORT_RESERVE) return "user";
    const p = prompt ?? lastPrompt(hk, sid);
    // 入力が取れないときは問わない。入力なしで判定し直すと過去の停止 38 件中 6 件で結果が変わり、短い返答 (DONE だけ) を予期せぬ停止に、
    // 作業途中の停止を報告済みに読んだ (2026-11-29 実測)
    if (pyStrip(p) === "") return "user";
    // 問いを、pane の report の取り分を残した持ち時間で区切る
    const { choice } = await statusAnswer(p, text, hk.env, hk.now() + hk.remaining() - REPORT_RESERVE);
    if ((choice === "waiting_other" || choice === "none") && pendingOnUser(text)) return "user";
    return STOPPED_VALUE[choice] ?? "user";
  } catch (e) {
    hk.log(`judge_stop: ${e instanceof Error ? `${e.name}: ${e.message}` : "Error"}`);
    return "user";
  }
}

/**
 * 判定し直し (SessionStart で理由が無い session) を切り離した子に任せる。判断モデルへの問いを hook の中で待つと、
 * Devin の起動を止める。子の出力は捨て、hook の pipe を握らせない。子は別の session で起こす (hook の process group への signal を受けない)
 */
export async function spawnRejudge(hk: Hk, sid: string): Promise<void> {
  const ok = await spawnDetached([...selfCommand(), "devin", "hook", "herdr", "_rejudge", sid], { env: hk.env, newSession: true });
  if (!ok) hk.log("spawn_rejudge: spawn failed");
}

/**
 * 子の本体。最後の assistant の本文で止まった理由を判定し、理由ファイルを書いて pane に報告し直す。Claude 側の再判定と同じホスト 1 本の
 * 排他を取る (待ち切れなければ黙って諦める)。判定している間に Stop / UserPromptSubmit が動いたら書かない: 理由ファイルが判定の前と同じ
 * (無い) こと、db の世代が進んでいないことを書く直前に確かめる。世代で見るのは、UserPromptSubmit が理由ファイルを消す (起動前と
 * 区別できない) うえ、同じ文面の入力の出し直し (「続けて」) は文面の比較では見えないため。この確認と書き込みの間は残る
 * (ここの読み書きは 1 操作にできない)。SessionEnd が来ていたら報告し直さない (消した pane の表示が戻る)
 */
export async function rejudge(hk: Hk, sid: string): Promise<number> {
  // どこかで固まっても必ず終わる (仕事が先に終われば待たせない)。python 版の signal.alarm と同じく SIGALRM で終わる
  setTimeout(() => {
    process.kill(process.pid, "SIGALRM");
    // 起こし元が SIGALRM を無視していると継いで死なないので、shell から見て同じ値で抜ける
    process.exit(142);
  }, REJUDGE_LIMIT * 1000).unref();
  if (sessionStopped(hk, sid) !== "") return 0;
  // 世代は排他を待つ前に取る。待っている間 (最長 120 秒) に来た入力を「前からあった」と読まないため
  hk.dbWait = REJUDGE_DB_WAIT;
  const gen = generation(hk, sid);
  let lock: Awaited<ReturnType<typeof acquireRejudgeLock>>;
  try {
    lock = await acquireRejudgeLock(hk.env);
  } catch (e) {
    hk.log(`rejudge: ${e instanceof Error ? e.name : "Error"}`);
    return 0;
  }
  if (lock === null) return 0;
  let reason: string;
  try {
    // 子の持ち時間は排他を取ってから数える (待った分で判定が飛ばない)
    hk.budget(REJUDGE_BUDGET);
    if (sessionStopped(hk, sid) !== "") return 0;
    const prompt = lastPrompt(hk, sid);
    if (gen === undefined) return 0;
    reason = await judgeStop(hk, sid, lastAssistantText(hk, sid), prompt);
  } finally {
    // 排他は判定の間だけ持つ (書き込みと pane の報告まで持つと、一斉の再開で後ろが待ち切れない)
    lock.release();
  }
  if (!STOP_REASONS.includes(reason)) return 0;
  if (sessionStopped(hk, sid) !== "" || generation(hk, sid) !== gen) return 0;
  writeStopped(hk, sid, reason);
  // 判定で使った持ち時間は残っていないので、報告し直しの分を取り直す
  hk.budget(8);
  const pane = hk.env.HERDR_PANE_ID || "";
  if (pane !== "" && !sessionEnded(hk, sid)) {
    const seq = epochNs();
    const info = sessionInfo(hk, sid);
    await paneMetadata(hk, pane, sid, info, seq, "SessionStart", await declaredRole(hk, sid));
    // 掃除は last_active の report が持つので、ここでも送る (SessionStart と同じ形を保つ)
    await reportLastActive(hk, pane, seq, lastActiveArgs(hk, sid, "SessionStart", seq), "SessionStart");
    await publishLabel(hk, pane, sid);
  }
  return 0;
}
