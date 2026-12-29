// hook herdr が session ごとに残す状態 (${XDG_STATE_HOME:-~/.local/state}/devin/<kind>/<sid>)。どれも失敗しても hook は止めない。
//   session-stopped/<sid>  Stop が判定した止まった理由 (user / unexpected / reported / external。改行なし)。無い = 理由なし (❔)
//   session-ended/<sid>    SessionEnd が置き、SessionStart が外す空のファイル。切り離した子や遅れて来た報告が、消した表示を戻さないため
//   session-done/<sid>     bin/devin-session-done の flag file (🏁)。ここは読むだけ
//   last-active/<sid>      最後の動作の UTC (herdr は server の再起動で token を捨てるので持っておき、SessionStart で送り直す)
//   posttool-report/<sid>  PostToolUse の間引きの時計 (最後に報告した時刻)
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isFile } from "../../../core/fsx.ts";
import { pyFloat, pyStrip } from "../../../core/text.ts";
import { devinStateFile } from "../paths.ts";
import type { Hk } from "./hk.ts";

/** PostToolUse の報告間隔 (秒)。tool の呼び出しのたびに hook が起きるので、最後の報告からこの秒数が経つまで次を送らない */
export const POSTTOOL_INTERVAL = 60;

/** 止まった理由の値 (理由ファイルに書く値)。🏃 は UserPromptSubmit だけが決め、❔ はファイルを置かないことで表すので、ここには無い */
export const STOP_REASONS: readonly string[] = ["user", "unexpected", "reported", "external"];

function writeFile(p: string, data: string): void {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, data);
}

/** bin/devin-session-done の flag file があるか */
export function sessionDone(hk: Hk, sid: string): boolean {
  return isFile(devinStateFile(hk.env, "session-done", sid));
}

/** Stop が残した止まった理由 (前後の空白を落とす)。無い・読めない (UTF-8 でないものも) なら空。知らない値を ❔ に落とすのは呼び手 */
export function sessionStopped(hk: Hk, sid: string): string {
  try {
    // 置換文字で読むと中身があることになり、SessionStart が判定し直さない
    const bytes = readFileSync(devinStateFile(hk.env, "session-stopped", sid));
    return pyStrip(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    return "";
  }
}

/** reason が undefined なら理由ファイルを消す */
export function writeStopped(hk: Hk, sid: string, reason: string | undefined): void {
  if (sid === "") return;
  const p = devinStateFile(hk.env, "session-stopped", sid);
  try {
    if (reason === undefined) unlinkSync(p);
    else writeFile(p, reason);
  } catch {
    // 書けなくても hook は止めない
  }
}

/** SessionEnd が来て、その後の SessionStart がまだ無いか */
export function sessionEnded(hk: Hk, sid: string): boolean {
  return isFile(devinStateFile(hk.env, "session-ended", sid));
}

export function setEnded(hk: Hk, sid: string, ended: boolean): void {
  const p = devinStateFile(hk.env, "session-ended", sid);
  try {
    if (ended) writeFile(p, "");
    else unlinkSync(p);
  } catch {
    // 書けなくても hook は止めない
  }
}

/** PostToolUse の間引きの時計を進める。全量の report (paneMetadata) の最後でも呼ぶ (全量を送った直後の PostToolUse は間引かれる) */
export function posttoolMark(hk: Hk, sid: string): void {
  if (sid === "") return;
  try {
    writeFile(devinStateFile(hk.env, "posttool-report", sid), `${Date.now() / 1000}\n`);
  } catch {
    // 書けなくても次の PostToolUse が送り直すだけ
  }
}

/**
 * PostToolUse を送るか。最後の報告から POSTTOOL_INTERVAL 秒未満なら false。送るなら先に時計を進めて true を返す
 * (送信の成否に関わらず次の間引きはここから数える。失敗しても interval 後に送り直されるだけで、tool の呼び出しのたびに送り直さない)。
 * 連打されても file の読み書きだけなので、抜ける経路は軽い
 */
export function posttoolDue(hk: Hk, sid: string): boolean {
  if (sid === "") return false;
  let last = 0;
  try {
    last = pyFloat(readFileSync(devinStateFile(hk.env, "posttool-report", sid), "utf8")) ?? 0;
  } catch {
    last = 0;
  }
  if (Date.now() / 1000 - last < POSTTOOL_INTERVAL) return false;
  posttoolMark(hk, sid);
  return true;
}

const UTC_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;

/**
 * last_active の token の引数。event が動作 (UserPromptSubmit / Stop / PostToolUse) なら hook の開始時刻 (seq) を保持して送り、
 * それ以外 (SessionStart) は保持した値を読んで送る。保持した値が無い・壊れている SessionStart は token を clear する
 * (pane を使い回した新しいセッションが前の時刻を引き継がないため)。
 * 止まった理由の判定の前に呼ぶ: 待っている間に次の prompt が書いた新しい時刻を、遅れて終わった Stop が古い値で上書きしないため。
 * 時刻を seq から取るのは、herdr が古い report を捨てる順番 (seq) と値の順番を揃えるため
 */
export function lastActiveArgs(hk: Hk, sid: string, event: string, seq: bigint): string[] {
  const p = devinStateFile(hk.env, "last-active", sid);
  if (event === "UserPromptSubmit" || event === "Stop" || event === "PostToolUse") {
    const value = new Date(Number(seq / 1_000_000_000n) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    if (sid !== "") {
      try {
        writeFile(p, `${value}\n`);
      } catch {
        // 保持できなくても送る
      }
    }
    return ["--token", `last_active=${value}`];
  }
  let value = "";
  try {
    value = pyStrip(readFileSync(p, "utf8"));
  } catch {
    value = "";
  }
  return UTC_RE.test(value) ? ["--token", `last_active=${value}`] : ["--clear-token", "last_active"];
}
