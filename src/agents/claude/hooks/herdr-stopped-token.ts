// herdr sidebar の agents 1 行目の $flags (セッションの状態 + 状態フラグを連結した 1 token) の書き手。
// Claude pane 側はここが唯一 (Devin pane は bin/devin-herdr が書く)。並べ替え用の st (状態の数字 1 桁) も同じ呼び出しで送る。
// 使い方: cc-runtime hook herdr-stopped-token <session_id> [--if-changed]
//
// $flags = <活動><スコープ><statusline の 5 枠>。どの枠も幅 2 桁。活動は meta (~/.claude/sessions/<sid>/meta/stopped) で決める:
//   working 🏃 6 / user 🤔 1 / unexpected 🚨 2 / reported 📭 4 / external ✋ 5 / それ以外 (unknown・空・無い) ❔ 3
// スコープは done marker (archived) があれば 🏁。done で reported / external / ❔ のときだけ st を 7 に沈める
// (人が今見る必要の無いもの。作業中・あなた待ち・予期せぬ停止は沈めない)。同じ表を statusline の L0 と bin/devin-herdr も持つ。
//
// 送る値は引数ではなく、pane ごとのロックを取った後に読む meta・archived・5 枠で決める。呼び手は hook と statusline の描画の
// 2 系統あり、描画は Stop と並走して古い値を読むことがある。送信をロックで直列にし、後から取った側が最新を読めば、
// どちらの向きの上書きも起きない。ロックを持つのはここだけで、呼び手は自前で取らない。
// ロックの待ちは 3 秒まで (取れなければ送らずに抜ける。抜けた分は statusline が次の描画で直す)。herdr の上限は 2 秒
// (TERM を無視されたら KILL まで 1 秒足す)。合計の上限は 6 秒で、呼び手の上限はこれに余裕を足して決めている。
//
// --if-changed は statusline 用で、ロックの中で読んだ「meta・archived・5 枠」が差分キャッシュと同じなら送らない。
// キャッシュには送った印ではなく元の値を書く (herdr-paths.ts の flagsCacheText)。
//
// 対話セッション (CLAUDE_CODE_ENTRYPOINT=cli) のときだけ送る。HERDR_PANE_ID は env なので、pane 内のセッションが起動した
// claude -p の子 (sdk-cli) も継ぎ、子が送ると親の印を上書きする。
// Devin のセッション (slug の id) でも送らない: meta を持たない id を ❔ と読んで devin-herdr の報告を上書きする。
// env (DEVIN_TRACEPARENT 等) では判定しない: env は子に継がれ、devin の shell から起きた正規の Claude セッションまで黙る。
import { readFileSync, writeFileSync } from "node:fs";
import { acquireLock } from "../../../core/flock.ts";
import { readShellText } from "../../../core/fsx.ts";
import { activityOf, BLANK_SLOTS5, scopeOf } from "../../../core/herdr.ts";
import { reportHead, tokenArgs } from "../../../core/herdr-report.ts";
import {
  flagsCacheText,
  herdrSlotsFile,
  herdrStoppedCache,
  herdrStoppedLock,
  isArchived,
  readStoppedMeta,
} from "../herdr-paths.ts";
import type { Ctx, Handler } from "../../../core/io.ts";
import { homeOf, runTimed } from "../../../core/proc.ts";
import { isUuid } from "../../../core/session-id.ts";


/** ロックの待ちの上限 (ミリ秒) */
const LOCK_WAIT_MS = 3000;

/**
 * 印を送る本体。stopped-marker-clear からも同じプロセスの中で呼ぶ。
 * 送らなかった・送れなかったときも何も出さずに返る (呼び手を止めない)
 */
export async function sendStoppedToken(
  env: Ctx["env"],
  sessionId: string | undefined,
  mode: string | undefined,
): Promise<void> {
  const pane = env.HERDR_PANE_ID ?? "";
  if (!sessionId || pane === "" || env.CLAUDE_CODE_ENTRYPOINT !== "cli") return;
  if (!isUuid(sessionId)) return;

  const lock = await acquireLock(herdrStoppedLock(sessionId, pane), LOCK_WAIT_MS);
  // 生きている持ち主に 3 秒待っても譲られなければ、送らずに黙って抜ける
  if (lock === null) return;
  try {
    const home = homeOf(env);
    const meta = readStoppedMeta(home, sessionId);
    const archived = isArchived(home, sessionId);
    let slots = readShellText(herdrSlotsFile(sessionId, pane));
    // statusline がまだ描いていない pane は空きで埋める (先頭の枠も含め、枠を空けると後ろの列がずれる)
    if (slots === "") slots = BLANK_SLOTS5;
    const state = flagsCacheText(meta, archived, slots);
    const cache = herdrStoppedCache(sessionId, pane);
    if (mode === "--if-changed" && readCache(cache) === state) return;
    // 活動とスコープの表は core/herdr.ts の 1 つ (statusline の L0 と Devin の hook も同じ表を使う)
    const act = activityOf(meta);
    const { scope, st } = scopeOf(act, archived);
    const icon = act.icon;
    // ロックを持ったまま待つ上限はここの 2 秒 (+ KILL までの 1 秒)
    const r = await runTimed(
      [...reportHead("pane", pane, "flags"), ...tokenArgs("flags", `${icon}${scope}${slots}`), ...tokenArgs("st", String(st))],
      { env, timeoutSec: 2, killAfterSec: 1 },
    );
    // 送れなかった値はキャッシュに書かない (次の描画で送り直す)
    if (r.exitCode !== 0) return;
    try {
      writeFileSync(cache, state);
    } catch {
      // 書けなくても次の描画が送り直すだけ
    }
  } finally {
    lock.release();
  }
}

/** キャッシュの中身 (shell の `$(<cache)`)。無い・読めないときは undefined で、どの state とも違う */
function readCache(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8").replace(/\n+$/, "");
  } catch {
    return undefined;
  }
}

export const herdrStoppedToken: Handler = async (ctx) => {
  const [sessionId, mode] = ctx.argv;
  await sendStoppedToken(ctx.env, sessionId, mode);
  return 0;
};
