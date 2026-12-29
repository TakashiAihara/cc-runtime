// hook の payload を ccx-agent に渡す。ccx-agent が spool して ccx-center へ送る。shell 版 hook-scripts/ccx-collect.sh。
//
// ccx-agent が入っていない機械では何もしないのと同じになる (claude-config は全マシンに配られるが、ccx はそうではない)。
// 転送・再送・バッファリングは ccx-agent の仕事で、ここではしない。ネットワークを触る hook はタイムアウトでセッションを止めうる。
//
// 返す値は常に 0。収集は観測であって関門ではないので、非 0 を返すと PreToolUse では tool 呼び出しそのものが止まりうる。
import type { Handler } from "../../../core/io.ts";

export const ccxCollect: Handler = async (ctx) => {
  const agent = Bun.which("ccx-agent", { PATH: ctx.env.PATH ?? "" });
  if (agent === null) return 0;
  try {
    // stdin は読まずにそのまま継ぐ (受け取った byte 列を一字違わず ccx-agent に渡すため)
    const proc = Bun.spawn([agent, "hook"], {
      argv0: "ccx-agent",
      env: { ...ctx.env },
      stdin: "inherit",
      stdout: "ignore",
      stderr: "ignore",
    });
    await proc.exited;
  } catch {
    // 走らせられなくても止めない
  }
  return 0;
};
