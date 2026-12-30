// 止まった理由の marker (ccx session meta `stopped`) を、ターンの再開・起動・失敗・人の答え待ちに合わせて書き換え、
// sidebar の印 (herdr-stopped-token) を揃える。
// 使い方: cc-runtime hook stopped-marker-clear [session-start | stop-failure | permission-prompt | tool-done]
//   引数なし = UserPromptSubmit。marker を working にして作業中 (🏃) を明示する。止まった理由 (🤔 / 🚨 / ❔ / 📭 / ✋) を
//     立てる Stop (stop-continuation-guard) は次に止まるまで marker を触らないので、再開した時点でここが working にする。
//     降ろす (unset) のではなく working を書くのは、無い = 作業中とは読まないため。ccx の heartbeat だけのターンは待機の
//     続きなので触らない。既に working なら ccx は呼ばない (入力ごとに ccx を増やさない) が、helper は呼ぶ (token だけ古い形があるため)。
//     meta を書いてから helper を呼ぶ (順序が肝): helper はロックの中で meta を読んで印を決めるので、先に書かないと
//     まだ立っている止まった印を送り返す。ccx が失敗して meta が残れば、helper は meta を正本としてその印を送る (受け入れる)。
//   session-start = SessionStart。落ちて (kill / crash / 端末が消えた) working が残ったセッションに resume で戻ると、
//     止まっているのに 🏃 に見える。source が startup か resume で marker がちょうど working なら unknown にする。
//     compact は作業の途中で走るので触らない。あわせて marker が無い / unknown / working なら
//     hook stop-continuation-guard session-start を切り離して起こし、直近のターンを判定し直させる。
//   stop-failure = StopFailure。API エラー等でターンが終わると Stop ではなくこれが来て working が残る。
//     ちょうど working なら unexpected (🚨) にする。working 以外は触らない (失敗した heartbeat のターンが待ちの印を壊さない)。
//   permission-prompt = Notification。ターンの途中で人の答えを待つ間、ちょうど working なら user (🤔) にする。
//   tool-done = PostToolUse / PostToolUseFailure。ちょうど user なら working に戻す。agent_id 付き (subagent) の event は
//     触らない (止まって答えを待つ親を、background の subagent の道具の終わりで 🏃 にしない)。
//   これ以外の引数は何もせず、stderr に 1 行出して exit 1。
//
// 上限: ccx は 2 秒で TERM、さらに 1 秒で KILL (3 秒) + helper のロックの待ち 3 秒 + herdr 3 秒 = 9 秒で、
// settings.json のこの hook の "timeout": 10 に収める。
import type { Handler } from "../../../core/io.ts";
import { readStoppedMeta } from "../herdr-paths.ts";
import { type Json, parseJson, str } from "../../../core/payload.ts";
import { homeOf, runTimed, selfCommand, spawnDetached } from "../../../core/proc.ts";
import { sendStoppedToken } from "./herdr-stopped-token.ts";

type Mode = "prompt" | "session-start" | "stop-failure" | "permission-prompt" | "tool-done";

const MODES: Readonly<Record<string, Mode>> = {
  "": "prompt",
  "session-start": "session-start",
  "stop-failure": "stop-failure",
  "permission-prompt": "permission-prompt",
  "tool-done": "tool-done",
};

const HEARTBEAT_RE = /^\s*<channel source="ccx" kind="heartbeat">\s*heartbeat\s*<\/channel>\s*$/;

/** jq の `.prompt // "" | (string / array の text を join / tostring)` と同じ読み方 */
function promptText(input: Json | undefined): string {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return "";
  const p = input.prompt;
  if (p === undefined || p === null || p === false) return "";
  if (typeof p === "string") return p;
  if (Array.isArray(p)) {
    return p
      .map((e) => {
        if (e === null || typeof e !== "object" || Array.isArray(e)) return "";
        const t = e.text;
        if (t === undefined || t === null || t === false) return "";
        return typeof t === "string" ? t : JSON.stringify(t);
      })
      .join("\n");
  }
  return JSON.stringify(p);
}

export const stoppedMarkerClear: Handler = async (ctx) => {
  const arg = ctx.argv[0] ?? "";
  const mode = MODES[arg];
  if (mode === undefined) {
    ctx.err(`stopped-marker-clear.sh: unknown argument: ${arg}\n`);
    return 1;
  }
  const raw = await ctx.stdin();
  const input = parseJson(raw);
  const sid = str(input, "session_id");
  if (sid === undefined) return 0;
  if (mode === "prompt" && HEARTBEAT_RE.test(promptText(input))) return 0;

  const env = ctx.env;
  const home = homeOf(env);
  const setStopped = (value: string) =>
    runTimed(["ccx", "session", "meta", "set", `stopped=${value}`, sid], { env, timeoutSec: 2, killAfterSec: 1 });

  if (mode === "permission-prompt" || mode === "tool-done") {
    const [from, next] = mode === "permission-prompt" ? ["working", "user"] : ["user", "working"];
    if (readStoppedMeta(home, sid) !== from) return 0;
    if (mode === "tool-done" && str(input, "agent_id") !== undefined) return 0;
    await setStopped(next);
    // pane の外か対話でなければ helper がすぐ抜ける
    await sendStoppedToken(env, sid, undefined);
    return 0;
  }

  if (mode === "session-start" || mode === "stop-failure") {
    if (mode === "session-start") {
      const source = str(input, "source");
      if (source !== "startup" && source !== "resume") return 0;
    }
    const leftover = mode === "session-start" ? "unknown" : "unexpected";
    const have = readStoppedMeta(home, sid);
    // 判定し直しに渡す値。ccx の set が通れば切り替えた後の値、通らなければ working のまま (そのときは子を起こさない)
    let start = have;
    if (have === "working") {
      if ((await setStopped(leftover)).exitCode === 0) start = leftover;
      if ((env.HERDR_PANE_ID ?? "") !== "") await sendStoppedToken(env, sid, undefined);
    }
    // 印が無い / unknown / working のセッションは、直近のターンを止まった理由として判定し直す。判断モデルへの問いは数秒かかるので
    // 切り離す。起動時の値を引数で渡す (子が読み直すと、後から UserPromptSubmit が書いた新しいターンの working と取り違える)。
    // working が残った (ccx が通らなかった) ときは起こさない: 落ちて残ったものか新しいターンのものか子に区別できない。
    // 子は hook とは別の session に置く (hook の process group への signal を受けない)
    if (mode === "session-start" && (have === "" || have === "unknown" || have === "working") && start !== "working") {
      const started = await spawnDetached([...selfCommand(), "hook", "stop-continuation-guard", "session-start", start], {
        env,
        newSession: true,
        stdin: raw,
      });
      if (!started) ctx.err("stopped-marker-clear: failed to start stop-continuation-guard\n");
    }
    return 0;
  }

  // 引数なし (UserPromptSubmit)
  if (readStoppedMeta(home, sid) !== "working") await setStopped("working");
  if ((env.HERDR_PANE_ID ?? "") !== "") await sendStoppedToken(env, sid, undefined);
  return 0;
};
