// 🧺 /tmp の使用率。/tmp が別の領域かどうかはホストで変わるので、出す条件と値は `tmpPart` に偽の statfs / dev を
// 渡して直に見る。描画全体はこのホストの df に合わせて見る
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { tmpPart } from "../../../src/agents/claude/statusline/metrics.ts";
import { Sandbox } from "../../lib/sandbox.ts";
import { Box, C, rgb } from "../../lib/statusline-helpers.ts";
import { IMPL } from "../../lib/targets.ts";

let box: Box;
beforeEach(() => {
  box = new Box(new Sandbox());
});
afterEach(() => box.dispose());

describe.skipIf(IMPL !== "bun")("tmpPart", () => {
  const dir = (...p: string[]) => {
    const d = box.sb.path(...p);
    mkdirSync(d, { recursive: true });
    return realpathSync(d);
  };
  // bfree には root 用の予約分を足し、bavail と取り違えると値がずれるようにする
  const statfs = (mnt: string, used: number, bavail: number) => (p: string) => {
    if (p !== mnt) throw new Error(`statfs(${p})`);
    return { blocks: used + bavail + 500, bfree: bavail + 500, bavail };
  };
  const mountedAt = (mnt: string) => (p: string) => (p === mnt ? 2 : 1);

  test("マウントポイントなら切り上げた使用率を出す (91.01% → 92%)", () => {
    const mnt = dir("mnt");
    expect(tmpPart(mnt, statfs(mnt, 9101, 899), mountedAt(mnt))).toBe(`🧺 tmp ${C.gRed}${C.bold}92%${C.off}${C.base}`);
  });

  test.each([
    [40, rgb(167, 213, 71)],
    [76, rgb(250, 196, 24)],
    [90, `${C.gRed}${C.bold}`],
  ])("%d%% の色", (pct, color) => {
    const mnt = dir("mnt");
    expect(tmpPart(mnt, statfs(mnt, pct, 100 - pct), mountedAt(mnt))).toBe(`🧺 tmp ${color}${pct}%${C.off}${C.base}`);
  });

  test("親と同じ dev なら、`/` と dev が違っても出さない", () => {
    const tmp = dir("data", "tmp");
    expect(tmpPart(tmp, statfs(tmp, 92, 8), (p) => (p === "/" ? 1 : 2))).toBe("");
  });

  test("symlink は辿った先の親と比べる (macOS の /tmp → /private/tmp)", () => {
    const data = dir("data");
    const tmp = dir("data", "tmp");
    const link = box.sb.path("link");
    symlinkSync(tmp, link);
    const devOf = (p: string) => (realpathSync(p).startsWith(data) ? 2 : 1);
    expect(tmpPart(link, statfs(tmp, 92, 8), devOf)).toBe("");
  });

  test("symlink の先がマウントポイントなら出す", () => {
    const mnt = dir("mnt");
    const link = box.sb.path("link");
    symlinkSync(mnt, link);
    expect(tmpPart(link, statfs(mnt, 9101, 899), mountedAt(mnt))).toContain("92%");
  });

  test("statfs が失敗したら出さない", () => {
    const mnt = dir("mnt");
    const broken = () => {
      throw new Error("EIO");
    };
    expect(tmpPart(mnt, broken, mountedAt(mnt))).toBe("");
  });

  test("分母が 0 なら出さない", () => {
    const mnt = dir("mnt");
    expect(tmpPart(mnt, () => ({ blocks: 0, bfree: 0, bavail: 0 }), mountedAt(mnt))).toBe("");
  });
});

describe("🖥 の行の 🧺", () => {
  test("/tmp がマウントポイントのホストだけ、💿 の直後に出す", async () => {
    const r = await box.render(box.input());
    const df = Bun.spawnSync(["df", "-P", "/tmp"]);
    expect(df.exitCode).toBe(0);
    const [, capacity, mountedOn] = / (\d+)% +(\/.*)\n$/.exec(df.stdout.toString()) ?? [];
    expect(mountedOn).toBeDefined();
    if (mountedOn === realpathSync("/tmp")) {
      const [, shown] = / 💿 \d+% 🧺 tmp (\d+)%/.exec(r.line("🖥") ?? "") ?? [];
      // 描画と df の間に他のプロセスが書くので、ぴったりは求めない
      expect(Math.abs(Number(shown) - Number(capacity))).toBeLessThanOrEqual(3);
    } else {
      expect(r.line("🖥")).toContain(" 💿 ");
      expect(r.line("🖥")).not.toContain("🧺");
    }
  });
});
