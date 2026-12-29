// 描画の速さの見張り。Claude Code は実行中に次の更新が来ると描画を打ち切るので、遅いと作業中に何も更新されなくなる。
// 上限は緩く取る (機械の速さで落ちないように)。測った値は SPEC_PERF=1 で表示する
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Sandbox } from "../../lib/sandbox.ts";
import { Box } from "../../lib/statusline-helpers.ts";

let box: Box;
beforeEach(() => {
  box = new Box(new Sandbox());
});
afterEach(() => box.dispose());

test("道具が何も無い機械で、最小の入力の描画は 2 秒以内", async () => {
  const i = box.input();
  const times: number[] = [];
  for (let n = 0; n < 5; n++) times.push((await box.render(i)).durationMs);
  times.sort((a, b) => a - b);
  if (process.env.SPEC_PERF) console.log(`statusline render ms: min ${times[0]?.toFixed(0)} median ${times[2]?.toFixed(0)} max ${times[4]?.toFixed(0)}`);
  expect(times[4] ?? Infinity).toBeLessThan(2000);
});
