// statusline (settings.json の statusLine.command)。1 回の描画は render.ts、裏の取得と送信は jobs.ts。
// `cc-runtime statusline __bg <json>` は描画が自分で起こす裏の子の入口 (人が叩くものではない)。
import type { Handler } from "../../../core/io.ts";
import { runJobs } from "./jobs.ts";
import { renderStatusline } from "./render.ts";

/** spec/statusline を Bun 版に対して流してよいか (scripts/ready-specs.ts が見る) */
export const READY = true;

export const statusline: Handler = async (ctx) => {
  if (ctx.argv[0] === "__bg") {
    await runJobs(ctx.argv[1] ?? "[]", ctx.env);
    return 0;
  }
  try {
    await renderStatusline(ctx);
  } catch {
    // 描画が落ちると Claude Code の下段が空になる。落ちても exit 0 で抜ける
  }
  return 0;
};
