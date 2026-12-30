// Devin CLI の hook → herdr の pane / workspace の metadata の報告。claude-config の bin/devin-herdr (python) を移したもの。
// 中身は ../herdr/ に分けた (hk: 持ち時間と外の道具 / state: 状態のファイル / db: sessions.db / project: dir・git・kaneo・title /
// gh: PR・CI / label: label の公開と pane の持ち主 / report: herdr への report / judge: 止まった理由の判定と判定し直しの子)。
//
// herdr の agents pane / pane の枠 / navigator に Devin の session の表示を供給する。state (working / idle / blocked) は報告しない:
// herdr の devin screen manifest (agent-detection/remote/devin.toml) が権威で、hook なしでも正しく出る。公式も「managed integration の
// 隣で動く user hook は report-agent ではなく metadata を使う」としている (integrations.mdx "Custom status labels")。
//
// 供給するもの (claude 側の herdr-state + herdr-workspace-sid-label + statusline の herdr metadata 相当):
//   pane metadata (source=ta:devin-sync, agent=devin)
//     --display-agent "devin: <title>"  pane の枠の表示名 (title が無ければ clear)
//     --title <title>                   navigator / pane の title。session の title に kaneo 参照 (slug#N) / 🔀#N / 📋 board task /
//                                       PR title を連結したもの (claude の herdr_title と同じ並び)
//     --state-label working/idle/blocked=日本語
//     tokens: repo branch sname suuid turns task board pr prtitle ci と flags / st (flags の先頭の活動枠と並べ替え用の st は
//             core/herdr.ts の activityOf の表。UserPromptSubmit は 🏃 / 6、それ以外 (SessionStart / Stop) は session-stopped/<sid> に
//             残した止まった理由 (🤔 1 / 🚨 2 / 📭 4 / ✋ 5)、それも無ければ ❔ / 3。2 枠目のスコープは session-done/<sid> の flag file が
//             あれば 🏁 (bin/devin-session-done)。done で活動が 📭 / ✋ / ❔ のときだけ st は 7。SessionTitle は活動の情報を持たないので
//             flags / st / prompt_at を送らず、前の報告の値を残す)。UserPromptSubmit では prompt_at も set する。token の数は set + clear で
//             12 個 (UserPromptSubmit は 13 個、SessionTitle は flags / st が無いので 10 個)
//   pane metadata (source=ta:devin-last-active)
//     last_active token。最後の動作 (UserPromptSubmit / Stop / PostToolUse) の UTC で、agent-sort の recent が並べる。herdr は server の
//     再起動で token を捨てるので last-active/<sid> に持ち、SessionStart で送り直す。Claude 側 (bin/herdr-state) と違い tool の呼び出しは
//     数えない (この hook が PreToolUse に張られていない)。保持した値が無い SessionStart は token を clear する。UserPromptSubmit 以外
//     (SessionStart / Stop / PostToolUse) では ctx / cache も clear する (claude 由来の残りの掃除)。SessionTitle は送らない
//   pane metadata (source=ta:devin-rail)
//     row_* token 8 個と、旧い config.toml の rows が使う mid / last。先に旧 rows の rail_* 8 個を消す report を送り、
//     続けて row_* の report を送る。SessionEnd では session の値を持つ row_* と row_agent を絵文字だけに戻す
//   pane metadata (source=ta:devin-label)
//     label と row_label。書き手は herdr/label.ts の publishLabel だけ (理由はそちらの頭)
//   workspace metadata + rename
//     repo / did / id の token、title があれば workspace の名前を title にする
//
// PR / CI / kaneo task は sessions.db と独立した情報源なので、db の障害 (info=null) でも最新を反映する (herdr/gh.ts・herdr/project.ts)。
// ctx / cache (context の使用率 / prompt cache) と flags の他の枠 (ccxdown pin retro rc) は claude 固有の情報源なので供給しない。
//
// 何もしないとき (exit 0、出力なし): herdr が無い / herdr の pane の外 / `devin -p` (--print) の非対話の実行。print の実行は pane の
// 表示を汚すので祖先のプロセスの argv で弾く (devin-delegate は env -i で HERDR_* を落とすのでそもそも来ない。pr-external-review などの
// 素の devin -p は HERDR_PANE_ID を継ぐのでここで止める)。--prompt-file は対話の TUI を開くので抑制しない。
// DEVIN_HERDR_NO_PRINT_GUARD=1 で -p の検査を外せる (test / debug 用)。
//
// ~/.config/devin/config.json の "hooks" から:
//   SessionStart / UserPromptSubmit / Stop / SessionTitle / SessionEnd / PostToolUse (matcher 無し = 全 tool)
//     → cc-runtime devin hook herdr <event>
//
// SessionTitle は新しい session で自動生成の題が出来たときに 1 回だけ来る (resume / cloud / /rename では来ない)。sessions.db への題の
// 反映を待たず、payload の title を display-agent / --title / sname / row_name に出す (題が db に載るのを Stop まで待つと、turn が長い・
// エラーで終わった session で agents pane の名前の行が空のまま残る)。この hook の report には --seq を付けず
// last_active も送らない (herdr は seq の無い report を常に受理し、source ごとの基準値も進めないので、題が出来た直後に走るこの report が、
// 並行して走る Stop / UserPromptSubmit の report を古い seq で捨てさせない。捨てられると 🏃 / st=6 / prompt_at が消えて pane が作業中の
// まま残る)。SessionEnd の後に来た SessionTitle は終了印で弾く (seq 無しは必ず受理されるので、消した表示を戻さない)。
//
// PostToolUse は全 tool の呼び出しに乗るので POSTTOOL_INTERVAL 秒に 1 回だけ軽い報告を送る (題・repo / branch・kaneo task / board・
// PR 系は cache のみ・last_active・label)。flags / st / prompt_at は活動を決める event の管轄で送らず、gh も叩かない。
// この軽い報告の pane / rail の report にも --seq は付けない。last_active の report は値と seq の組で送る (新しい値が勝つ)。
//
// 中の入口 (python 版の argv と同じ約束。bin/claude-auto-label が呼ぶ):
//   _owns <sid>    この Devin の pane か (`devin -p` の子を除く)。そうなら stdout に owned を出して 0、違えば 2
//   _label <sid>   label を公開し直す。0 = 送った、2 = 送らなかった (持ち主が違う・終了済み・ccx-agent に聞けない)、1 = 送りに失敗
//   _rejudge <sid> 判定し直しの子 (hook が selfCommand() で自分を起こす。外から呼ぶ約束ではない)
import { type Json, parseJson } from "../../../core/payload.ts";
import type { Handler } from "../../../core/io.ts";
import { epochNs } from "../../../core/herdr-report.ts";
import { which } from "../../../core/proc.ts";
import { pyStrip } from "../../../core/text.ts";
import { sessionInfo } from "../herdr/db.ts";
import { Hk } from "../herdr/hk.ts";
import { judgeStop, rejudge, spawnRejudge } from "../herdr/judge.ts";
import { declaredRole, ownedPane, publishLabel } from "../herdr/label.ts";
import { clearPresentation, paneMetadata, posttoolMetadata, reportLastActive } from "../herdr/report.ts";
import { lastActiveArgs, posttoolDue, sessionEnded, sessionStopped, setEnded, STOP_REASONS, writeStopped } from "../herdr/state.ts";
import { devinIsPrintMode } from "../print-mode.ts";

const META_EVENTS = new Set(["SessionStart", "UserPromptSubmit", "Stop", "SessionTitle"]);
/** PostToolUse は全 tool の呼び出しに乗るので、間引いた軽い報告 (posttoolMetadata) を通す別の系統 */
const POSTTOOL_EVENT = "PostToolUse";
const END_EVENT = "SessionEnd";

/** label の入口 (_label) の持ち時間 (秒)。pane get と ccx-agent と herdr の 3 回分 */
const LABEL_BUDGET = 5;
/** _owns の持ち時間 (秒)。auto-label の入口で同期に待たれるので短い */
const OWNS_BUDGET = 3;

/** 祖先の devin が -p / --print で動いているか (DEVIN_HERDR_NO_PRINT_GUARD=1 で外す) */
function printMode(hk: Hk): boolean {
  if (hk.env.DEVIN_HERDR_NO_PRINT_GUARD === "1") return false;
  return devinIsPrintMode();
}

/** `_owns <sid>`: bin/claude-auto-label の入口から同期で呼ぶ。-p の除外はここだけが持つ (推論の後に呼ぶ _label は切り離した背景なので祖先に devin がいない) */
async function ownsChild(hk: Hk, sid: string, out: (s: string) => void): Promise<number> {
  hk.budget(OWNS_BUDGET);
  // herdr の外の Devin で祖先を辿らないよう、安い env の確認を先にする (pane get の前に -p を見る)
  if (sid === "" || !hk.env.HERDR_PANE_ID || hk.env.HERDR_ENV !== "1" || which("herdr", hk.env) === undefined) return 2;
  if (printMode(hk)) return 2;
  if ((await ownedPane(hk, sid)) === undefined) return 2;
  out("owned\n");
  return 0;
}

/**
 * `_label <sid>`: bin/claude-auto-label が ccx に label を書いた後に呼ぶ。推論の間に pane が替わりうるので、持ち主を確かめ直してから送る
 * (確かめてから送るまでの ccx-agent の 1 往復の間に替わった分は防げない。herdr に条件付きの書き込みが無いため)
 */
async function labelChild(hk: Hk, sid: string): Promise<number> {
  hk.budget(LABEL_BUDGET);
  const pane = await ownedPane(hk, sid);
  if (pane === undefined) return 2;
  const sent = await publishLabel(hk, pane, sid);
  return sent === true ? 0 : sent === false ? 1 : 2;
}

function field(payload: Json | undefined, key: string): unknown {
  if (payload === null || payload === undefined || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  return payload[key];
}

export const herdr: Handler = async (ctx) => {
  const hk = new Hk(ctx.env, ctx.err);
  // hook の timeout 10 秒に対し、起動を含めても収まるよう外の道具の合計を 8 秒に制限する (hk.run が残り時間で打ち切る)
  hk.budget(8);
  const [a0 = "", a1] = ctx.argv;
  // 判定し直しの子。herdr / pane / -p の確認は起こした hook が済ませている
  if (a1 !== undefined && a0 === "_rejudge") return await rejudge(hk, a1);
  // bin/claude-auto-label の入口の問いと、label を書いた後の公開。確認は呼ばれた側が自分で行う
  if (a1 !== undefined && a0 === "_owns") return await ownsChild(hk, a1, ctx.out);
  if (a1 !== undefined && a0 === "_label") return await labelChild(hk, a1);

  const parsed = parseJson(await ctx.stdin());
  const payload = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined;
  let event = a0;
  if (event === "") {
    // argv が無い手動の実行のときだけ payload の event 名を使う。未対応の argv (タイプミスなど) を payload で昇格させない
    const pe = field(payload, "hook_event_name");
    event = typeof pe === "string" ? pe : "";
  }
  const rawSid = field(payload, "session_id");
  const sid = typeof rawSid === "string" ? rawSid : "";

  // PostToolUse は tool の呼び出しのたびに起きるので、間引きの判定を herdr / pane / -p の確認より先に済ませる
  // (抜ける経路は payload の読みと state の file 1 個だけにする)
  if (event === POSTTOOL_EVENT && !posttoolDue(hk, sid)) return 0;
  if (!META_EVENTS.has(event) && event !== END_EVENT && event !== POSTTOOL_EVENT) return 0;
  if (which("herdr", hk.env) === undefined) return 0;
  if (hk.env.HERDR_ENV !== "1") return 0;
  const pane = hk.env.HERDR_PANE_ID || "";
  if (pane === "") return 0;
  if (printMode(hk)) return 0;

  const seq = epochNs();
  if (event === END_EVENT) {
    if (sid !== "") setEnded(hk, sid, true);
    await clearPresentation(hk, pane, seq);
    return 0;
  }
  // SessionEnd が pane を消した後に遅れて来た tool の呼び出しの報告で、消した表示を戻さない (publishLabel と同じ確認)
  if (event === POSTTOOL_EVENT && sessionEnded(hk, sid)) return 0;

  if (event === "SessionStart" && sid !== "") setEnded(hk, sid, false);
  // seq の無い report は herdr が常に受理するので、SessionEnd が消した表示を遅れて来た題の報告で戻さない
  if (event === "SessionTitle" && sessionEnded(hk, sid)) return 0;
  const lastActive = lastActiveArgs(hk, sid, event, seq);
  const info = sessionInfo(hk, sid);
  if (event === "SessionTitle" && info !== null) {
    // 題が出来た直後に呼ばれるので sessions.db への反映が間に合わないことがある。payload の title がこの時点の題の正本
    // (生成に失敗したときは prompt の先頭が入る)。info=null (db の一時障害) では題系を触らない約束なので、ここでは差し込まない
    const t = field(payload, "title");
    if (typeof t === "string" && pyStrip(t) !== "") info.title = t;
  }
  if (event === POSTTOOL_EVENT) {
    // 軽い報告だけ送って終わる。flags / st / prompt_at・判定し直し・止まった理由の更新は全量の report の event の管轄。
    // pane / rail の report は seq 無しで送る。last_active は値と seq の組で送るので新しい値が勝つ
    await posttoolMetadata(hk, pane, sid, info, await declaredRole(hk, sid));
    await reportLastActive(hk, pane, seq, lastActive, event);
    await publishLabel(hk, pane, sid);
    return 0;
  }
  let rejudgeWanted = false;
  if (event === "UserPromptSubmit") writeStopped(hk, sid, undefined);
  else if (event === "Stop" && sid !== "") {
    const reason = await judgeStop(hk, sid, field(payload, "last_assistant_message"));
    writeStopped(hk, sid, STOP_REASONS.includes(reason) ? reason : undefined);
  } else if (event === "SessionStart" && sid !== "" && sessionStopped(hk, sid) === "") {
    // done の session も判定し直す (done は活動の枠と独立で、判定が成功すれば活動の枠と st が変わる)。理由を残していない session
    // (この機能の前に止まった / Stop に最終文が無かった・問いを止めていた。決められなかった停止は user で残るので含まない) は、
    // 最後の応答で判定し直す。Claude 側 (stopped-marker-clear) と同じく、理由が無い
    // ときだけ判定する: 知らない値のファイルは ❔ に見えるだけで判定し直さない。source は startup / resume のときだけ判定する
    // (2026-11-29 に devin 3000.15.14 で実測: 新しい `devin -p` は "startup"、`devin -c -p` (継続) は "resume")。source が無い・
    // 文字列でない payload は判定しない。判定 (判断モデルへの問い) は切り離した子に任せ、hook は ❔ のまま先に報告する (起動を待たせない)
    const source = field(payload, "source");
    rejudgeWanted = source === "startup" || source === "resume";
  }
  await paneMetadata(hk, pane, sid, info, event === "SessionTitle" ? undefined : seq, event, await declaredRole(hk, sid));
  if (event !== "SessionTitle") await reportLastActive(hk, pane, seq, lastActive, event);
  await publishLabel(hk, pane, sid);
  if (rejudgeWanted) await spawnRejudge(hk, sid);
  return 0;
};
