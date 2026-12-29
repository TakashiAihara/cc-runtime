// しきい値の色 (緑 → 黄 → 赤 の truecolor)。色が崩れても画面は「それっぽく」見えるので、値そのものを見る
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Sandbox } from "../../lib/sandbox.ts";
import { Box, C, gitRepo, nowSec, rgb, writeFresh } from "../../lib/statusline-helpers.ts";

let box: Box;
beforeEach(() => {
  box = new Box(new Sandbox());
});
afterEach(() => box.dispose());

// context は 50 で黄、80 で赤。間は補間する (値は tests/statusline-grad-color.sh と同じ)
describe("🫙 context の色", () => {
  test.each([
    [0, C.gGreen],
    [25, rgb(162, 213, 75)],
    [50, C.gYellow],
    [65, rgb(245, 136, 44)],
    [80, C.gRed],
    [130, C.gRed],
  ])("%d%%", async (pct, color) => {
    const r = await box.render(box.input({ context_window: { used_percentage: pct } }));
    // 赤でも太字にしない (太字は bold を指定した項目だけ)
    expect(r.stdout).toContain(`🫙 ${color}${pct}%${C.off}`);
  });

  test("小数は四捨五入した値で塗る (49.6 → 50 → 黄)", async () => {
    const r = await box.render(box.input({ context_window: { used_percentage: 49.6 } }));
    expect(r.stdout).toContain(`🫙 ${C.gYellow}50%${C.off}`);
  });
});

describe("🚦 rate limit の色", () => {
  test.each([
    [0, C.gGreen],
    [50, C.gYellow],
    [80, C.gRed],
  ])("5h %d%%", async (pct, color) => {
    const r = await box.render(box.input({ rate_limits: { five_hour: { used_percentage: pct, resets_at: nowSec() + 3600 } } }));
    // 使用率は 3 桁に右寄せし、色の内側に入れる
    expect(r.stdout).toContain(`5h:${color}${String(pct).padStart(3)}%${C.off}`);
  });
});

describe("bold を指定した項目は赤のときだけ太字", () => {
  const dok = (yen: number) => {
    box.sb.stub("sakura-cost-refresh");
    writeFresh(box.sb.path("cache", "sakura"), `${nowSec()}|${yen}|0`);
  };

  test("dok ¥3000 (赤の閾値) は赤の太字", async () => {
    dok(3000);
    const r = await box.render(box.input());
    expect(r.stdout).toContain(`dok:${C.gRed}${C.bold}¥3000/月${C.off}`);
  });

  test("dok ¥1000 (黄の閾値) は黄で太字にしない", async () => {
    dok(1000);
    const r = await box.render(box.input());
    expect(r.stdout).toContain(`dok:${C.gYellow}¥1000/月${C.off}`);
  });

  test("dok ¥0 は緑", async () => {
    dok(0);
    const r = await box.render(box.input());
    expect(r.stdout).toContain(`dok:${C.gGreen}¥0/月${C.off}`);
  });
});

describe("🐇 cr の残りは使った割合で塗る", () => {
  const cr = (remaining: number, limit: number) => {
    box.sb.stub("cr", {
      stdout: JSON.stringify({ type: "status", includedReviews: { state: "available", remaining, limit, fullCapacityInMs: null } }),
    });
  };

  test.each([
    [5, 5, C.gGreen],
    [0, 5, C.gRed],
  ])("%d/%d", async (rem, lim, color) => {
    cr(rem, lim);
    const dir = gitRepo(box.sb);
    const r = await box.renderUntil(box.input({ workspace: { current_dir: dir } }), (x) => (x.line("🐇") ?? "").includes("/"));
    expect(r.stdout).toContain(`🐇 cr ${color}${rem}/${lim}${C.off}`);
  });
});

describe("jev の残高は 3 段の色", () => {
  test.each([
    ["1.00", C.green],
    ["0.99", C.yellow],
    ["0.25", C.yellow],
    ["0.24", C.red],
    ["-1.50", C.red],
  ])("残$%s", async (bal, color) => {
    box.sb.stub("jev-credits-refresh");
    writeFresh(box.sb.path("cache", "jev"), `${nowSec()}|ok|${bal}|0`);
    const r = await box.render(box.input());
    expect(r.stdout).toContain(`jev:${color}残$${bal}${C.off}`);
  });
});
