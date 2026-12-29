// 止まった理由の判定。claude-config の hook-scripts/stop-continuation-guard.py のうち、本文のある停止を分類する関数と、
// SessionStart の判定し直しのホスト 1 本の排他を移したもの。どの主体の hook も使えるよう core に置く
// (呼び手は Devin の hook herdr と、Claude Code の hook stop-continuation-guard (Stop と session-start))。
// 排他のファイルと flock(2) の掛け方は python と同じにして互いに待たせる: claude-config の shell 版への切り戻し (CC_RUNTIME=shell) と
// Devin の herdr の Python 版 (bin/devin-herdr) は Python 側の排他を使う。
//
// 止まった理由の値と印 (🤔 / 🚨 / 📭 / ✋) の表は core/herdr.ts の activityOf。ここは問いと、その答えを理由の値に直す表を持つ。
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { ask, type Attempt, lastError, LONG_RUN, monotonic, type Provider, secretLike } from "./decider.ts";
import { LOCK_EX, LOCK_NB, LOCK_UN, loadFlock } from "./flock.ts";
import type { Json } from "./payload.ts";
import { homeOf } from "./proc.ts";
import { PY_WS, pyFloat, pyRstrip, pyStrip, pyTail, splitLines } from "./text.ts";

type Env = Readonly<Record<string, string | undefined>>;

/** stop guard / retro-metrics / agent-pick は jev-1.13.0 のまま。しきい値と問いの文面を測ったのがこの版 */
export const JEV_MODEL = "jev-1.13.0";
/** 1 provider に聞く上限 (秒) */
export const JEV_TIMEOUT_SEC = 3;
/** free → local → jev を順に聞くときの全体の上限 (秒。1 回の上限は JEV_TIMEOUT_SEC) */
export const JUDGE_DEADLINE_SEC = 8;

/** 判断キューの見出し (Decision / Approval / Question / Request) もユーザーの番 */
const USER_PENDING_HEADINGS = ["判断待ち", "依頼", "Decision", "Approval", "Question", "Request"];

/** 人の入力に明示的な秘密の形があるか (あれば問いを送らない) */
export function promptSecretLike(prompt: string): boolean {
  return secretLike(prompt);
}

/** 応答文を問いに送らない理由 (明示的な秘密の形があれば secret-like)。無ければ空 */
export function jevSkipReason(_cwd: string, text: string): string {
  return secretLike(text) ? "secret-like" : "";
}

/**
 * 止まった理由の問い。文面を変えたら測り直す (python 版の STATUS_QUESTION と同じ文面。測った経緯は python 版のコメント)。
 * 待っていないものを置く見出しは global CLAUDE.md の報告の書式が決めていて、Jev は知らないので選択肢の説明に書く
 */
export const STATUS_QUESTION = {
  status: {
    type: "choice",
    instructions:
      "You see the user's prompt that started this turn and the assistant's final message when it stopped. Pick the one status that tells the user why this session is stopped now.",
    criteria: {
      waiting_other:
        "It stopped to wait for something other than the user: another session, a background job, CI, a code review, or an external service. It will resume when that finishes. Not this: work filed for later or handed to another session that does not report back, such as items under the headings 保留 (on hold), 展開セッション (launched sessions) or 申し送り (handover notes)",
      waiting_user: "It stopped because it needs the user: a question, a decision, an approval, or an action the user has to take",
      unexpected:
        "It stopped in an unexpected state: it hit an error, failure, or limit it could not get past, or it stopped without finishing and without saying what it waits for",
      none: "None of the above: the requested work is finished and nothing is pending. Items filed for later or handed to another session that does not report back are not pending",
    },
  },
} as const;

/** 問いの答え → 止まった理由の値 (user / unexpected / reported / external) */
export const STOPPED_VALUE: Readonly<Record<string, string>> = {
  waiting_other: "external",
  waiting_user: "user",
  unexpected: "unexpected",
  none: "reported",
};
const PROMPT_CHARS = 1500;
const STATUS_TEXT_CHARS = 2500;

/** 誰も答えなかった (attempts に試行を持つ) */
export class NoAnswer extends Error {
  constructor(
    message: string,
    readonly attempts: readonly Attempt[],
  ) {
    super(message);
    this.name = "NoAnswer";
  }
}

/**
 * 止まった理由の choice (waiting_other / waiting_user / unexpected / none)。誰も答えなければ NoAnswer を投げる。
 * prompt / text は生のものを渡す。deadline は monotonic() の値で、無ければ今から JUDGE_DEADLINE_SEC
 */
export async function jevStatus(prompt: string, text: string, env: Env, deadline?: number): Promise<string> {
  return (await statusAnswer(prompt, text, env, deadline)).choice;
}

/** 止まった理由の問いの答え: choice と、答えた provider と、試行の記録 (ログの `none@jev[free:no-key]` の材料) */
export type StatusAnswer = { choice: string; provider: Provider; attempts: Attempt[] };

/**
 * python 版の status_answer。jevStatus と同じ問いで、答えた provider と試行も返す。誰も答えなければ NoAnswer を投げる
 */
export async function statusAnswer(prompt: string, text: string, env: Env, deadline?: number): Promise<StatusAnswer> {
  // 長い英数字の連続は切る前に伏せる (jevSkipReason は明示的な秘密の形だけを止める)。
  // 生の入力は inspect で decider に渡す (切った後ろの秘密や業務の語も見るため)
  const maskedPrompt = prompt.replace(LONG_RUN, "[long]");
  const maskedText = text.replace(LONG_RUN, "[long]");
  const state = `USER PROMPT:\n${pyTail(maskedPrompt, PROMPT_CHARS)}\n\nASSISTANT FINAL MESSAGE:\n${pyTail(maskedText, STATUS_TEXT_CHARS)}`;
  const criteria = STATUS_QUESTION.status.criteria;
  const r = await ask(state, STATUS_QUESTION as unknown as Json, {
    env,
    order: ["free", "local", "jev"],
    timeout: JEV_TIMEOUT_SEC,
    deadline: deadline ?? monotonic() + JUDGE_DEADLINE_SEC,
    jevModel: JEV_MODEL,
    inspect: `${prompt}\n${text}`,
    accept: (a) => Object.hasOwn(criteria, choiceOf(a) ?? ""),
  });
  if (r.answers === undefined || r.provider === undefined) throw new NoAnswer(lastError(r.attempts), r.attempts);
  return { choice: choiceOf(r.answers) ?? "", provider: r.provider, attempts: r.attempts };
}

/** 答えなかった試行 (飛ばした理由か失敗) を `[free:no-key,local:URLError]` の形にする。無ければ空 */
export function attemptsNote(attempts: readonly Attempt[]): string {
  const trail = attempts
    .filter((a) => a.skip !== undefined || a.error !== undefined)
    .map((a) => `${a.provider}:${(a.error || a.skip || "").replaceAll(" ", "")}`);
  return trail.length > 0 ? `[${trail.join(",")}]` : "";
}

/** answers.status.choice。形が違えば投げる (python 版の a["status"]["choice"] と同じく、受け取りの検査で bad-answer にする) */
function choiceOf(answers: Record<string, unknown>): string | undefined {
  const status = answers.status;
  if (status === null || typeof status !== "object" || Array.isArray(status)) throw new TypeError("status");
  const choice = (status as Record<string, unknown>).choice;
  if (!Object.hasOwn(status, "choice")) throw new TypeError("choice");
  return typeof choice === "string" ? choice : undefined;
}

const WS = `[${PY_WS}]`;
const RULE_LINE = new RegExp(`^${WS}*([-*_]${WS}*){3,}$`, "u");
const PARENS = new RegExp(`(${WS}*(\\([^)]*\\)|（[^）]*）))+${WS}*$`, "u");
const LIST_HEAD = new RegExp(`^${WS}*(\\p{Nd}+\\.|[-*]|[A-Za-z]\\.)${WS}*(\\[[ xX]\\]${WS}*)?`, "u");

/** s の両端から chars の文字を落とす (python の s.strip(chars)) */
function stripChars(s: string, chars: string, left = true): string {
  let a = 0;
  let b = s.length;
  if (left) while (a < b && chars.includes(s[a] ?? "")) a++;
  while (b > a && chars.includes(s[b - 1] ?? "")) b--;
  return s.slice(a, b);
}

/**
 * 「判断待ち」「依頼」の見出しに中身があるか。global CLAUDE.md が決めている報告の見出しで、
 * 書き手が明示した構造なので文面の推定ではない。「なし」だけの節は空と見る
 */
export function pendingOnUser(text0: string): boolean {
  let section: boolean | undefined;
  let level = 0;
  // 「なし」と書いた節の下の ### は中身ではない
  let empty = false;
  // コードブロックの中の見出しは例示なので数えない。中身は 1 行に置き換える (依頼の節がコマンドだけのとき、空に見えないように)
  const text = text0.replace(/(```|~~~)[\s\S]*?\1/g, "\n[code]\n");
  for (const line of splitLines(text)) {
    // 区切り線は中身ではない。H1 は節を閉じる
    if (RULE_LINE.test(line)) continue;
    if (line.startsWith("# ")) {
      section = false;
      continue;
    }
    // ## 判断待ちの下の小見出し (### D-01) は中身。それ以外の ### は ## と同じく節を名乗る
    if (line.startsWith("### ") && section && level === 2 && !empty) return true;
    if (line.startsWith("## ") || line.startsWith("### ")) {
      level = line.startsWith("### ") ? 3 : 2;
      empty = false;
      // 末尾の (D-01) / （2 件） / : は見出しの名前ではないので外して照合する
      const name = (pyRstrip(line).replace(PARENS, "").split(/[:：]/)[0] ?? "").replace(PARENS, "");
      section = USER_PENDING_HEADINGS.some((h) => name.endsWith(h));
      continue;
    }
    const body = stripChars(stripChars(pyStrip(line.replace(LIST_HEAD, "")), "*_`"), "。", false);
    if (section && body !== "" && (body.startsWith("なし") || ["none", "n/a"].includes(stripChars(body.toLowerCase(), ".", false)))) empty = true;
    else if (section && body !== "") return true;
  }
  return false;
}

/** SessionStart の判定し直しのホスト 1 本の排他のファイル (python 版の acquire_rejudge_lock と同じ置き場) */
export function rejudgeLockPath(env: Env): string {
  return join(homeOf(env), ".cache", "claude-config", "stop-guard-rejudge.lock");
}

/** 取れた排他 (release で放す)。排他の仕組みが使えない環境は none (排他なしで進む) */
export type RejudgeLock = { release(): void };

/**
 * ホスト 1 本の再判定の排他。取れたら RejudgeLock (release するか process が終わるまで持つ)、上限まで待っても取れなければ null。
 * ロックファイルが作れない / flock が使えない環境は排他なしで進む (排他は負荷の平準化で、判定の正しさには要らない)。
 * 待ちの上限は STOP_GUARD_REJUDGE_LOCK_WAIT 秒 (既定 120)。0.2 秒ごとに試す (python 版と同じ)
 */
export async function acquireRejudgeLock(env: Env): Promise<RejudgeLock | null> {
  const none: RejudgeLock = { release() {} };
  const flock = loadFlock();
  if (flock === null) return none;
  const path = rejudgeLockPath(env);
  let fd: number;
  try {
    mkdirSync(dirname(path), { recursive: true });
    fd = openSync(path, "a");
  } catch {
    return none;
  }
  const raw = env.STOP_GUARD_REJUDGE_LOCK_WAIT;
  const wait = (raw ? pyFloat(raw) : undefined) ?? 120;
  const deadline = monotonic() + wait;
  for (;;) {
    if (flock(fd, LOCK_EX | LOCK_NB) === 0) {
      let held = true;
      return {
        release() {
          if (!held) return;
          held = false;
          flock(fd, LOCK_UN);
          closeSync(fd);
        },
      };
    }
    if (monotonic() >= deadline) {
      closeSync(fd);
      return null;
    }
    await Bun.sleep(200);
  }
}
