// 残量と枠の行: 🚦 rate limit / 💬 turn 数 / 🧭 外部枠 / 🧮 devin / 🎮 計算基盤。
// 取得の道具 (refresh) とは「キャッシュの置き場」で話す。取れたての値を置いて描画が読む形を見る
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Sandbox } from "../../lib/sandbox.ts";
import { Box, C, jst, nowSec, writeFresh } from "../../lib/statusline-helpers.ts";

/** epoch を含む JST の月の初め (1 日 0:00 JST) の epoch。JST は夏時間が無く UTC+9 で固定 */
function jstMonthStart(epoch: number): number {
  const d = new Date((epoch + 9 * 3600) * 1000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000 - 9 * 3600;
}

let box: Box;
beforeEach(() => {
  box = new Box(new Sandbox());
});
afterEach(() => box.dispose());

describe("🚦 Claude の rate limit", () => {
  test("5h は残り h:mm とリセットの JST 時刻、7d は d:hh:mm と M/D の日付付き", async () => {
    const r5 = nowSec() + 2 * 3600 + 30 * 60;
    const r7 = nowSec() + 3 * 86400 + 5 * 3600;
    const r = await box.render(
      box.input({ rate_limits: { five_hour: { used_percentage: 23.4, resets_at: r5 }, seven_day: { used_percentage: 81, resets_at: r7 } } }),
    );
    // 残りは描画の秒で 1 分ずれうるので形で、時刻は reset から決まるので値で見る
    const want = new RegExp(
      `^🚦 claude 5h: 23% \\(2h(29|30)m → ${jst(r5, "hm")}\\) 7d: 81% \\(3d0(4|5)h\\d\\dm → ${jst(r7, "md hm")}\\)$`,
    );
    expect(r.line("🚦")).toMatch(want);
  });

  test("リセットが過ぎていれば残りを出さない", async () => {
    const r = await box.render(box.input({ rate_limits: { five_hour: { used_percentage: 2, resets_at: nowSec() - 10 } } }));
    expect(r.line("🚦")).toBe("🚦 claude 5h:  2%");
  });

  test("7d だけでも出る", async () => {
    const r = await box.render(box.input({ rate_limits: { seven_day: { used_percentage: 5 } } }));
    expect(r.line("🚦")).toBe("🚦 claude 7d:  5%");
  });

  test("rate_limits が無ければ 🚦 の行を出さない", async () => {
    const r = await box.render(box.input());
    expect(r.line("🚦")).toBeUndefined();
  });

  test("プラン名は ~/.claude.json から取って claude(<名前>) にする", async () => {
    writeFileSync(join(box.sb.home, ".claude.json"), JSON.stringify({ oauthAccount: { planDisplayName: "Max" } }));
    const i = box.input({ rate_limits: { five_hour: { used_percentage: 1 } } });
    const r = await box.renderUntil(i, (x) => (x.line("🚦") ?? "").includes("("));
    expect(r.line("🚦")).toBe("🚦 claude(Max) 5h:  1%");
  });

  test("プラン名が無ければ claude のまま", async () => {
    writeFileSync(join(box.sb.home, ".claude.json"), JSON.stringify({}));
    const i = box.input({ rate_limits: { five_hour: { used_percentage: 1 } } });
    await box.render(i);
    const r = await box.render(i);
    expect(r.line("🚦")).toBe("🚦 claude 5h:  1%");
  });

  describe("モデル別の週次枠 (claude-usage-refresh)", () => {
    const seven = () => box.input({ rate_limits: { seven_day: { used_percentage: 10 } } });

    test("7d の後ろに <名前>:<使用%> <使った>/<配分>% を足す。形の外れた窓は飛ばす", async () => {
      box.sb.stub("claude-usage-refresh", { stdout: "Fable:6:1700000000:3:50;bad:01:;Sonnet:12::" });
      const r = await box.renderUntil(seven(), (x) => (x.line("🚦") ?? "").includes("Fable"));
      expect(r.line("🚦")).toBe("🚦 claude 7d: 10% Fable:  6% 3/50% Sonnet: 12%");
    });

    test("? は model: に赤い ?", async () => {
      box.sb.stub("claude-usage-refresh", { stdout: "?" });
      const r = await box.renderUntil(seven(), (x) => (x.line("🚦") ?? "").includes("model"));
      expect(r.stdout).toContain(`model:${C.red}?${C.off}`);
    });

    test("7d が無ければ取りに行かない", async () => {
      box.sb.stub("claude-usage-refresh", { stdout: "Fable:6:::" });
      await box.render(box.input({ rate_limits: { five_hour: { used_percentage: 1 } } }));
      expect(box.sb.calls("claude-usage-refresh")).toEqual([]);
    });
  });
});

describe("💬 turn 数 (turn-counter hook が書く)", () => {
  test("/tmp/claude-session-<id>-turns の数を 🖼 の前に出す", async () => {
    const i = box.input();
    writeFileSync(`/tmp/claude-session-${i.session_id}-turns`, "7");
    const r = await box.render(i);
    expect(r.line("🆔")).toMatch(/ ⏱ -?\d+s 💬 7 🖼 1 /);
  });

  test.each([
    ["数でない", "x7"],
    ["空", ""],
  ])("%s なら出さない", async (_l, v) => {
    const i = box.input();
    writeFileSync(`/tmp/claude-session-${i.session_id}-turns`, v);
    const r = await box.render(i);
    expect(r.plain).not.toContain("💬");
  });

  test("ファイルが無ければ出さない", async () => {
    const r = await box.render(box.input());
    expect(r.plain).not.toContain("💬");
  });
});

describe("🧭 他社の枠", () => {
  test("codexbar が無い機械では codexbar:cli? を赤で出す", async () => {
    const r = await box.render(box.input());
    expect(r.line("🧭")).toBe("🧭 codexbar:cli?");
    expect(r.stdout).toContain(`codexbar:${C.red}cli?${C.off}`);
  });

  test("codexbar があっても ai-quota-refresh が無ければ行を出さない", async () => {
    box.sb.stub("codexbar");
    const r = await box.render(box.input());
    expect(r.line("🧭")).toBeUndefined();
  });
});

describe("🧮 Devin", () => {
  const devin = (out: string) => {
    box.sb.stub("sqlite3");
    box.sb.stub("devin-usage-refresh", { stdout: out });
    writeFresh(join(box.sb.home, ".local/share/devin/cli/sessions.db"), "");
  };

  test("モデルごとに 1 行。推定上限のあるモデルは出力の残りを足す", async () => {
    devin("swe-2-1-max:25:335000:120000;swe-1:3:1500000:999");
    const r = await box.renderUntil(box.input(), (x) => x.line("🧮") !== undefined);
    expect(r.lines.filter((l) => l.startsWith("🧮"))).toEqual([
      "🧮 devin swe-2-1-max 25 req/hour in: 335K tokens out: 120K tokens 残 310K tokens (推定上限 430K)",
      "🧮 devin swe-1 3 req/hour in: 1.5M tokens out: 999 tokens",
    ]);
  });

  test("残りが 1 割以下なら赤", async () => {
    devin("swe-2-1-max:1:1:400000");
    const r = await box.renderUntil(box.input(), (x) => x.line("🧮") !== undefined);
    expect(r.stdout).toContain(`残 ${C.red}30K${C.off}`);
  });

  test("形の読めない値は devin:?", async () => {
    devin("garbage");
    const r = await box.renderUntil(box.input(), (x) => x.line("🧮") !== undefined);
    expect(r.line("🧮")).toBe("🧮 devin:?");
  });

  test("Devin の DB が無い機械では行を出さず、取りにも行かない", async () => {
    box.sb.stub("sqlite3");
    box.sb.stub("devin-usage-refresh", { stdout: "swe-1:1:1:1" });
    await box.render(box.input());
    const r = await box.render(box.input());
    expect(r.line("🧮")).toBeUndefined();
    expect(box.sb.calls("devin-usage-refresh")).toEqual([]);
  });
});

describe("🎮 計算基盤", () => {
  test("paperspace CLI が無い機械では paperspace:cli? だけの行", async () => {
    const r = await box.render(box.input());
    expect(r.line("🎮")).toBe("🎮 paperspace:cli?");
  });

  describe("modal (キャッシュ: <日>|<月>)", () => {
    test("日額と月額、無料枠 $30 の残り", async () => {
      box.sb.stub("modal-cost-refresh");
      writeFresh(box.sb.path("cache", "modal"), "1.23|4.56");
      const r = await box.render(box.input());
      expect(r.line("🎮")).toStartWith("🎮 modal:$1.23/日 $4.56/月 残$25.44  ");
    });

    test("無料枠を超えたら 超$", async () => {
      box.sb.stub("modal-cost-refresh");
      writeFresh(box.sb.path("cache", "modal"), "2.00|31.05");
      const r = await box.render(box.input());
      expect(r.line("🎮")).toStartWith("🎮 modal:$2.00/日 $31.05/月 超$1.05  ");
    });

    test("auth は modal:login?", async () => {
      box.sb.stub("modal-cost-refresh");
      writeFresh(box.sb.path("cache", "modal"), "auth|");
      const r = await box.render(box.input());
      expect(r.line("🎮")).toStartWith("🎮 modal:login?  ");
    });

    test("キャッシュが古ければ refresh を裏で起こす", async () => {
      box.sb.stub("modal-cost-refresh");
      await box.render(box.input());
      expect(box.sb.calls("modal-cost-refresh").length).toBe(1);
    });
  });

  describe("dok (キャッシュ: <取得 epoch>|<円>|<動いているタスク>)", () => {
    test("今月の額と ▶ タスク数", async () => {
      box.sb.stub("sakura-cost-refresh");
      writeFresh(box.sb.path("cache", "sakura"), `${nowSec()}|500|2`);
      const r = await box.render(box.input());
      expect(r.line("🎮")).toContain("dok:¥500/月 ▶2");
    });

    const STALE = `¥500/月${C.off}${C.base} ${C.red}?${C.off}`;

    test("取れたての値には ? を付けない", async () => {
      box.sb.stub("sakura-cost-refresh");
      writeFresh(box.sb.path("cache", "sakura"), `${nowSec()}|500|0`);
      const r = await box.render(box.input());
      expect(r.stdout).toContain(`¥500/月${C.off}`);
      expect(r.stdout).not.toContain(STALE);
    });

    // 同じ月のうちに 1 時間以上前の時刻が無い (月初の JST 0:00〜1:00 ごろ) ときは、この形を作れないので skip にする。
    // 黙って通すのではなく skip として数える。月の境目そのものは下の 2 つのテストが日付に依らずに見る
    const monthAge = nowSec() - jstMonthStart(nowSec());
    test.skipIf(monthAge < 3700 + 600)("1 時間以上前の取得なら末尾に赤い ?", async () => {
      box.sb.stub("sakura-cost-refresh");
      // 取得時刻は今月のうちにする (前月の値は出さない)
      const at = nowSec() - 3700;
      expect(at).toBeGreaterThanOrEqual(jstMonthStart(nowSec()));
      writeFresh(box.sb.path("cache", "sakura"), `${at}|500|0`);
      const r = await box.render(box.input());
      expect(r.stdout).toContain(STALE);
    });

    test("今月の最初の秒の取得は出す", async () => {
      box.sb.stub("sakura-cost-refresh");
      writeFresh(box.sb.path("cache", "sakura"), `${jstMonthStart(nowSec())}|500|0`);
      const r = await box.render(box.input());
      expect(r.line("🎮")).toContain("dok:¥500/月");
    });

    test("前月の最後の秒の取得なら出さない", async () => {
      box.sb.stub("sakura-cost-refresh");
      writeFresh(box.sb.path("cache", "sakura"), `${jstMonthStart(nowSec()) - 1}|500|0`);
      const r = await box.render(box.input());
      expect(r.plain).not.toContain("dok:");
    });

    test("前月の取得なら出さない", async () => {
      box.sb.stub("sakura-cost-refresh");
      writeFresh(box.sb.path("cache", "sakura"), `${nowSec() - 40 * 86400}|500|0`);
      const r = await box.render(box.input());
      expect(r.plain).not.toContain("dok:");
    });
  });

  describe("jev (キャッシュ: <取得>|<ok|login>|<残高>|<session の期限>)", () => {
    test("残$ と、期限が 3 日以内なら cookie〜M/D", async () => {
      box.sb.stub("jev-credits-refresh");
      const exp = nowSec() + 86400;
      writeFresh(box.sb.path("cache", "jev"), `${nowSec()}|ok|12.34|${exp}`);
      const r = await box.render(box.input());
      expect(r.line("🎮")).toContain(`jev:残$12.34 cookie〜${jst(exp, "md")}`);
    });

    test("期限が先なら cookie を出さない", async () => {
      box.sb.stub("jev-credits-refresh");
      writeFresh(box.sb.path("cache", "jev"), `${nowSec()}|ok|5.00|${nowSec() + 30 * 86400}`);
      const r = await box.render(box.input());
      expect(r.line("🎮")).toContain("jev:残$5.00  ");
    });

    test("login は jev:login?", async () => {
      box.sb.stub("jev-credits-refresh");
      writeFresh(box.sb.path("cache", "jev"), `${nowSec()}|login||0`);
      const r = await box.render(box.input());
      expect(r.line("🎮")).toContain("jev:login?");
    });
  });

  describe("paperspace (キャッシュ: <取得>|<状態:machine:停止 epoch>,...)", () => {
    test("Running は ▶machine と自動停止までの残り、Cancelled は ■", async () => {
      box.sb.stub("paperspace");
      box.sb.stub("paperspace-status-refresh");
      writeFresh(box.sb.path("cache", "paperspace-status"), `${nowSec()}|Running:A4000:${nowSec() + 3 * 3600 + 33 * 60 + 30},Cancelled:P5000:`);
      const r = await box.render(box.input());
      expect(r.line("🎮")).toMatch(/paperspace:▶A4000 あと3h3[23]m ■$/);
    });

    test("Notebook が無ければ paperspace:-", async () => {
      box.sb.stub("paperspace");
      box.sb.stub("paperspace-status-refresh");
      writeFresh(box.sb.path("cache", "paperspace-status"), `${nowSec()}|`);
      const r = await box.render(box.input());
      expect(r.line("🎮")).toBe("🎮 paperspace:-");
    });

    test("6 時間以上前の取得は中身を出さず paperspace:?", async () => {
      box.sb.stub("paperspace");
      box.sb.stub("paperspace-status-refresh");
      writeFresh(box.sb.path("cache", "paperspace-status"), `${nowSec() - 22000}|Running:A4000:0`);
      const r = await box.render(box.input());
      expect(r.line("🎮")).toBe("🎮 paperspace:?");
    });

    test("auth は paperspace:login?", async () => {
      box.sb.stub("paperspace");
      box.sb.stub("paperspace-status-refresh");
      writeFresh(box.sb.path("cache", "paperspace-status"), `${nowSec()}|auth`);
      const r = await box.render(box.input());
      expect(r.line("🎮")).toBe("🎮 paperspace:login?");
    });
  });

  test("項目は modal → dok → jev → paperspace の順に空白 2 つで並ぶ", async () => {
    for (const s of ["modal-cost-refresh", "sakura-cost-refresh", "jev-credits-refresh"]) box.sb.stub(s);
    writeFresh(box.sb.path("cache", "modal"), "0.00|0.00");
    writeFresh(box.sb.path("cache", "sakura"), `${nowSec()}|1|0`);
    writeFresh(box.sb.path("cache", "jev"), `${nowSec()}|ok|9.00|0`);
    const r = await box.render(box.input());
    expect(r.line("🎮")).toBe("🎮 modal:$0.00/日 $0.00/月 残$30.00  dok:¥1/月  jev:残$9.00  paperspace:cli?");
  });
});
