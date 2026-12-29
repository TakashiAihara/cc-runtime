// herdr 公式の Claude integration (~/.claude/hooks/herdr-agent-state.sh) を、Claude 本体の session にだけ委譲する gate。
// 本体は herdr 管理で install / update のたび上書きされるので手を入れられず、ここで挟む。
// Devin は Claude の hooks を取り込んで SessionStart を流すが、そのまま委譲すると pane に agent=claude と
// slug の agent_session_id が報告され、devin-herdr の報告と取り合う。
//
// 判定は session id の形: Claude の id は uuid、Devin の id は slug なので uuid のときだけ委譲する (herdr-stopped-token と同じ根拠)。
// env (DEVIN_TRACEPARENT 等) では判定しない: env は子に継がれ、devin の shell から起きた正規の Claude session まで黙る。
// 読めない payload (空 / JSON として壊れている) でも委譲しない: Claude の payload は常に整っているので、
// 読めないなら importer 側の何かであり、agent=claude を送る根拠が無い。
// stdin は 1 度しか読めないので、ここで読んで委譲時にそのまま流し直す。本体の終了コードをそのまま返す。
import { isFile } from "../../../core/fsx.ts";
import type { Handler } from "../../../core/io.ts";
import { parseJson } from "../../../core/payload.ts";
import { absoluteHome, homeOf, spawnEnv } from "../../../core/proc.ts";
import { isUuid } from "../../../core/session-id.ts";


export const herdrAgentStateGated: Handler = async (ctx) => {
  const home = absoluteHome(homeOf(ctx.env));
  if (home === undefined) return 0;
  const target = `${home}/.claude/hooks/herdr-agent-state.sh`;
  if (!isFile(target)) return 0;
  const payload = await ctx.stdin();
  const input = parseJson(payload);
  // session_id は文字列のときだけ見る (数値などは委譲しない)
  const sid = input !== null && typeof input === "object" && !Array.isArray(input) ? input.session_id : undefined;
  if (typeof sid !== "string" || !isUuid(sid)) return 0;
  // 本体は実行 bit を持たない (herdr が置く)。shell 版と同じく bash で読ませる。出力はそのまま Claude Code に返す
  let proc: Bun.Subprocess<"pipe", "inherit", "inherit">;
  try {
    proc = Bun.spawn(["bash", target, ...ctx.argv], { env: spawnEnv(ctx.env), stdin: "pipe", stdout: "inherit", stderr: "inherit" });
  } catch {
    // bash が無い (shell 版は起動すらできない機械)。作業は止めない
    ctx.err("herdr-agent-state-gated: bash: command not found\n");
    return 127;
  }
  try {
    proc.stdin.write(payload);
    await proc.stdin.end();
  } catch {
    // 本体が stdin を読まずに抜けた
  }
  await proc.exited;
  return proc.exitCode ?? 1;
};
