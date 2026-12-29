// 最小の入力からの描画。行の並び・モデル名・dir・context・経過時間・Claude 設定の印を外から見る
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Sandbox } from "../../lib/sandbox.ts";
import { Box, C, jst, nowSec } from "../../lib/statusline-helpers.ts";

let box: Box;
beforeEach(() => {
  box = new Box(new Sandbox());
});
afterEach(() => box.dispose());

describe("最小の入力", () => {
  test("exit 0、地の色で始まり完全リセットで終わる。末尾に改行は付けない", async () => {
    const r = await box.render(box.input());
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.stdout.startsWith(C.base)).toBe(true);
    expect(r.stdout.endsWith(C.off)).toBe(true);
    expect(r.stdout.endsWith("\n")).toBe(false);
  });

  test("道具の無い機械での行の並び (状態 → session → git → 環境 → 外部枠 → 計算基盤 → 設定)", async () => {
    const r = await box.render(box.input());
    // 行頭の絵文字だけで並びを見る (中身は他のテスト)
    const heads = r.lines.map((l) => [...l][0]);
    expect(heads).toEqual(["🛰", "🆔", "🐙", "🖥", "🧭", "🎮", "🤖"]);
    // 空の行は出さない
    expect(r.lines.every((l) => l.trim() !== "")).toBe(true);
  });

  test("model は display_name の括弧書きを落として 🤖 の行頭に出る", async () => {
    const r = await box.render(box.input({ model: { display_name: "Opus 4.7 (1M context)" } }));
    expect(r.line("🤖")).toStartWith("🤖 Opus 4.7 ");
    expect(r.plain).not.toContain("1M context");
  });

  test("version は 🤖 の行末に v を付けて出る", async () => {
    const r = await box.render(box.input({ version: "2.1.99" }));
    expect(r.line("🤖")).toEndWith(" v2.1.99");
  });

  test("dir は current_dir の basename を緑の太字で出す", async () => {
    const r = await box.render(box.input({ workspace: { current_dir: "/a/b/my-proj" } }));
    expect(r.line("🐙")).toBe("🐙 my-proj");
    expect(r.stdout).toContain(`🐙 ${C.green}${C.bold}my-proj${C.off}`);
  });

  test("workspace が無ければ cwd を使う", async () => {
    const i = box.input({ cwd: "/x/from-cwd" });
    delete i.workspace;
    const r = await box.render(i);
    expect(r.line("🐙")).toBe("🐙 from-cwd");
  });

  test("ccx の repodir (.git/ccx.json がある) は 🐙 に親の repo 名、環境の行末に 📁 dir-id", async () => {
    const did = box.sb.path("work", "github.com", "owner", "myrepo", "d123");
    mkdirSync(join(did, ".git"), { recursive: true });
    writeFileSync(join(did, ".git", "ccx.json"), "{}");
    const r = await box.render(box.input({ workspace: { current_dir: did, project_dir: did } }));
    expect(r.line("🐙")).toStartWith("🐙 myrepo");
    expect(r.line("🖥")).toEndWith(" 📁 d123");
  });

  test("host と user は環境の行頭に並ぶ (user は USER)", async () => {
    const r = await box.render(box.input());
    expect(r.line("🖥")).toMatch(/^🖥 {2}\S+ 🧑 spec /);
    expect(r.stdout).toContain(`🧑 ${C.cyan}${C.bold}spec${C.off}`);
  });
});

describe("session の行", () => {
  test("行頭は 🆔 と session id 全体", async () => {
    const i = box.input();
    const r = await box.render(i);
    expect(r.line("🆔")).toStartWith(`🆔 ${i.session_id} ⏱ `);
  });

  test("経過時間は初回は秒だけ", async () => {
    const r = await box.render(box.input());
    // -1s は下の todo の分。直ったら -? を外す
    expect(r.line("🆔")).toMatch(/ ⏱ -?\d+s /);
  });

  // 疑わしい: 描画の頭で取った時刻と、開始時刻のファイルに書く時刻 (後で取る) が秒をまたぐと初回が ⏱ -1s になる
  test.todo("初回の描画の経過時間は負にならない (⏱ -1s を出さない)");

  test.each([
    ["分", 125, /⏱ 2m0\ds /],
    ["時間", 3725, /⏱ 1h02m\d\ds /],
  ])("経過が%sを超えると %s 秒前の開始で上の位まで出す", async (_l, ago, re) => {
    const i = box.input();
    // 開始時刻は session ごとのファイルに残る (resume で経過を引き継ぐ)
    writeFileSync(`/tmp/claude-session-${i.session_id}`, String(nowSec() - ago));
    const r = await box.render(i);
    expect(r.line("🆔")).toMatch(re);
  });

  test("初回の描画で開始時刻を残し、2 回目も同じ開始から数える", async () => {
    const i = box.input();
    const startFile = `/tmp/claude-session-${i.session_id}`;
    await box.render(i);
    const start = Number(readFileSync(startFile, "utf8"));
    expect(Math.abs(start - nowSec())).toBeLessThan(5);
    // 開始から 2 秒以上たってから描き直す。描画ごとに開始を書き換える実装なら、ここで開始が動き経過が 0 に戻る
    while (nowSec() < start + 2) await Bun.sleep(50);
    const before = nowSec();
    const r = await box.render(i);
    const after = nowSec();
    expect(Number(readFileSync(startFile, "utf8"))).toBe(start);
    // 経過は描画の時刻 (before〜after のどこか) − 開始
    const elapsed = Number(r.line("🆔")?.match(/ ⏱ (\d+)s /)?.[1]);
    expect(elapsed).toBeGreaterThanOrEqual(before - start);
    expect(elapsed).toBeLessThanOrEqual(after - start);
  });

  test("🖼 は描画ごとに 1 ずつ増える", async () => {
    const i = box.input();
    expect((await box.render(i)).line("🆔")).toContain(" 🖼 1");
    expect((await box.render(i)).line("🆔")).toContain(" 🖼 2");
    expect((await box.render(i)).line("🆔")).toContain(" 🖼 3");
  });

  test("⏳ は API 時間の割合。総時間が 0 なら出さない", async () => {
    const on = await box.render(box.input({ cost: { total_duration_ms: 10000, total_api_duration_ms: 2500 } }));
    expect(on.line("🆔")).toContain(" ⏳ 25% ");
    const off = await box.render(box.input({ cost: { total_duration_ms: 0, total_api_duration_ms: 0 } }));
    expect(off.line("🆔")).not.toContain("⏳");
  });

  test("🫙 context は四捨五入した整数 %", async () => {
    const r = await box.render(box.input({ context_window: { used_percentage: 42.6, context_window_size: 200000 } }));
    expect(r.line("🆔")).toContain(" 🫙 43% ");
  });

  test("context が無ければ 🫙 を出さない", async () => {
    const r = await box.render(box.input());
    expect(r.plain).not.toContain("🫙");
  });

  test("context の値は compact の hook のために /tmp/claude-session-<id>-ctx に残る", async () => {
    const i = box.input({ context_window: { used_percentage: 42.3, context_window_size: 200000 } });
    await box.render(i);
    expect(readFileSync(`/tmp/claude-session-${i.session_id}-ctx`, "utf8")).toBe("42.3 200000");
  });

  test("HERDR_PANE_ID があれば 🐑 pane を 🆔 の直後に出す (herdr が無くても)", async () => {
    const i = box.input();
    const r = await box.render(i, { env: { HERDR_PANE_ID: "w1-p2" } });
    expect(r.line("🆔")).toStartWith(`🆔 ${i.session_id} 🐑 w1-p2 ⏱ `);
    expect(r.stdout).toContain(`🐑 ${C.magenta}w1-p2${C.off}`);
  });
});

describe("prompt cache の期限", () => {
  const writeTranscript = (path: string, agoSec: number) => {
    // 書く時刻と返す時刻を同じ 1 回の nowSec から作る (2 回取ると秒・分の境目で食い違う)
    const at = nowSec() - agoSec;
    const ts = new Date(at * 1000).toISOString();
    writeFileSync(path, `${JSON.stringify({ type: "user", timestamp: ts })}\n${JSON.stringify({ type: "progress" })}\n`);
    return at;
  };

  test("transcript が無ければ描画時刻 + 1 時間を JST の M/D HH:MM で出す", async () => {
    const before = nowSec();
    const r = await box.render(box.input());
    const got = r.line("🆔")?.match(/🔥→(\S+ \S+)/)?.[1];
    expect([jst(before + 3600, "md hm"), jst(nowSec() + 3600, "md hm")]).toContain(got ?? "");
  });

  test("transcript の最後の timestamp + 1 時間 (timestamp の無い行は飛ばす)", async () => {
    const t = box.sb.path("t.jsonl");
    const last = writeTranscript(t, 600);
    const r = await box.render(box.input({ transcript_path: t }));
    expect(r.line("🆔")).toEndWith(`🔥→${jst(last + 3600, "md hm")}`);
  });

  test("期限を過ぎていれば 🧊 cold", async () => {
    const t = box.sb.path("t.jsonl");
    writeTranscript(t, 7200);
    const r = await box.render(box.input({ transcript_path: t }));
    expect(r.line("🆔")).toEndWith("🧊 cold");
  });

  test("CLAUDE_CODE_PROMPT_CACHE_TTL=5m なら 10 分前で cold", async () => {
    const t = box.sb.path("t.jsonl");
    writeTranscript(t, 600);
    const r = await box.render(box.input({ transcript_path: t }), { env: { CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" } });
    expect(r.line("🆔")).toEndWith("🧊 cold");
  });
});

describe("Claude 設定の行 (🤖)", () => {
  test.each([
    ["NORMAL", `${C.green}[N]${C.off}`],
    ["INSERT", `${C.blue}[I]${C.off}`],
  ])("vim %s", async (mode, want) => {
    const r = await box.render(box.input({ vim: { mode } }));
    expect(r.stdout).toContain(want);
  });

  test("vim が無ければ [N] / [I] を出さない", async () => {
    const r = await box.render(box.input());
    expect(r.line("🤖")).not.toMatch(/\[[NI]\]/);
  });

  test.each([
    ["low", C.base],
    ["medium", C.cyan],
    ["high", C.yellow],
    ["xhigh", C.red + C.bold],
    ["max", C.red + C.bold],
    ["weird", C.off],
  ])("effort %s の色", async (level, color) => {
    const r = await box.render(box.input({ effort: { level } }));
    expect(r.stdout).toContain(`🧠 ${color}${level}${C.off}`);
  });

  test("thinking は on なら紫の 💭on、off なら 💭off、無ければ出さない", async () => {
    expect((await box.render(box.input({ thinking: { enabled: true } }))).stdout).toContain(`${C.magenta}💭on${C.off}`);
    expect((await box.render(box.input({ thinking: { enabled: false } }))).line("🤖")).toContain(" 💭off");
    expect((await box.render(box.input())).plain).not.toContain("💭");
  });

  test("fast_mode は true のときだけ ⚡fast", async () => {
    expect((await box.render(box.input({ fast_mode: true }))).stdout).toContain(`${C.yellow}${C.bold}⚡fast${C.off}`);
    expect((await box.render(box.input({ fast_mode: false }))).plain).not.toContain("⚡");
  });

  test("agent の名前は [agent:<名前>]", async () => {
    const r = await box.render(box.input({ agent: { name: "reviewer" } }));
    expect(r.stdout).toContain(`${C.magenta}[agent:reviewer]${C.off}`);
  });

  test("output style は default 以外だけ [名前]", async () => {
    expect((await box.render(box.input({ output_style: { name: "Explanatory" } }))).line("🤖")).toContain(" [Explanatory]");
    expect((await box.render(box.input({ output_style: { name: "default" } }))).line("🤖")).not.toContain("[default]");
  });

  test("並びは model → effort → thinking → fast → … → mode → version", async () => {
    const r = await box.render(
      box.input({
        effort: { level: "high" },
        thinking: { enabled: true },
        fast_mode: true,
        vim: { mode: "NORMAL" },
        agent: { name: "a" },
        output_style: { name: "S" },
        version: "9.9.9",
      }),
    );
    expect(r.line("🤖")).toMatch(/^🤖 Opus 4\.7 🧠 high 💭on ⚡fast .*\[N\] \[agent:a\] \[S\] v9\.9\.9$/);
  });

  test.each([
    ["full", `${C.green}💤${C.off}`],
    ["", `${C.green}💤${C.off}`],
    ["ultra", `${C.yellow}${C.bold}💤ultra${C.off}`],
    // 落とすのは半角の空白とタブだけ (shell の read と同じ)
    ["\t ultra \t\n", `${C.yellow}${C.bold}💤ultra${C.off}`],
    ["\u3000ultra\u3000", `${C.yellow}${C.bold}💤\u3000ultra\u3000${C.off}`],
  ])("ponytail のモード %p", async (mode, want) => {
    writeFileSync(join(box.sb.home, ".claude", ".ponytail-active"), mode);
    const r = await box.render(box.input());
    expect(r.stdout).toContain(want);
  });

  test("ponytail が off なら 💤 を出さない", async () => {
    writeFileSync(join(box.sb.home, ".claude", ".ponytail-active"), "off");
    const r = await box.render(box.input());
    expect(r.plain).not.toContain("💤");
  });
});

describe("📝 session name", () => {
  test("session_name を 📝 の行に出し、\\ は文字どおり残す", async () => {
    const r = await box.render(box.input({ session_name: "fix a\\cb thing" }));
    expect(r.line("📝")).toBe("📝 fix a\\cb thing");
  });

  test("名前が無ければ 📝 の行ごと出さない", async () => {
    const r = await box.render(box.input());
    expect(r.line("📝")).toBeUndefined();
  });
});

describe("native PR (.pr)", () => {
  test.each([
    ["approved", "🔀 #12 👍"],
    ["changes_requested", "🔀 #12 ✋"],
    ["commented", "🔀 #12 💬"],
    ["pending", "🔀 #12"],
  ])("review %s → %s", async (review_state, want) => {
    const r = await box.render(box.input({ pr: { number: 12, review_state } }));
    expect(r.line("🐙")).toEndWith(` ${want}`);
  });
});

describe("AWS profile", () => {
  test.each([
    ["my-prod", C.red + C.bold],
    ["app-stg", C.yellow],
    ["dev", C.cyan],
  ])("%s の色", async (prof, color) => {
    const r = await box.render(box.input(), { env: { AWS_PROFILE: prof } });
    expect(r.stdout).toContain(`🔶 ${color}${prof}${C.off}`);
  });

  test("AWS_PROFILE が無ければ AWS_DEFAULT_PROFILE を見る", async () => {
    const r = await box.render(box.input(), { env: { AWS_DEFAULT_PROFILE: "qa" } });
    expect(r.line("🖥")).toContain("🔶 qa");
  });
});

test("ponytail のモードの途中に空白が 20 万個あっても 5 秒未満で描く", async () => {
  const mode = `x${" ".repeat(200_000)}y`;
  writeFileSync(join(box.sb.home, ".claude", ".ponytail-active"), `  ${mode}  \n`);
  const t0 = performance.now();
  const r = await box.render(box.input());
  expect(performance.now() - t0).toBeLessThan(5000);
  expect(r.plain).toContain(`💤${mode}`);
}, 60_000);
