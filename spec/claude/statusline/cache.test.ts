// 外の取得は描画を待たせない。遅い道具でも描画はすぐ返り、取得は 1 本に絞られ、値は再起動で消えない写しにも残る
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { waitFor } from "../../lib/proc-helpers.ts";
import { Sandbox } from "../../lib/sandbox.ts";
import { Box, git, gitRepo, homeKey, reapTagged } from "../../lib/statusline-helpers.ts";
import { shellOnly } from "../../lib/targets.ts";

let box: Box;
beforeEach(() => {
  box = new Box(new Sandbox());
});
afterEach(() => box.dispose());

// 遅い道具。呼ばれた記録は先に残る
const slow = (name: string, out = "") => box.sb.stub(name, { captureStdin: false, body: `sleep 4\nprintf '%s' '${out}'` });

describe("遅い道具でも描画は待たない", () => {
  test("claude / gh / rc-status / cr / usage / devin がどれも 4 秒かかっても、描画は 1.5 秒以内に返る", async () => {
    const tools = ["claude", "gh", "rc-status", "cr", "claude-usage-refresh", "devin-usage-refresh", "jev-credits-refresh", "modal-cost-refresh"];
    for (const n of tools) slow(n);
    box.sb.stub("sqlite3");
    writeFileSync(join(box.sb.home, ".devin.db"), "");
    const dir = gitRepo(box.sb, "repo", "topic");
    const name = `r${crypto.randomUUID().slice(0, 12)}`;
    box.track(name);
    git(box.sb, dir, "remote", "add", "origin", `https://github.com/spec/${name}.git`);
    const input = box.input({ workspace: { current_dir: dir }, rate_limits: { seven_day: { used_percentage: 1 } } });
    const r = await box.render(input, { settle: false, env: { DEVIN_SESSIONS_DB: join(box.sb.home, ".devin.db") } });
    expect(r.exitCode).toBe(0);
    expect(r.durationMs).toBeLessThan(1500);
    // 裏では取りに行っている。記録は裏の job が付けるので、付くまで待ってから止める (先に止めると記録の前に殺す)
    await waitFor(() => tools.every((n) => box.sb.calls(n).length > 0), 3000);
    reapTagged(r.tag);
    for (const n of tools) {
      expect({ n, called: box.sb.calls(n).length > 0 }).toEqual({ n, called: true });
    }
  });

  test("取得中に次の描画が来ても、同じ取得を重ねて起こさない", async () => {
    slow("claude", JSON.stringify({ email: "x@example.invalid" }));
    const i = box.input();
    const tags: string[] = [];
    for (let n = 0; n < 3; n++) tags.push((await box.render(i, { settle: false })).tag);
    // 1 本目の記録が付くまで待ち、重ねて起こしていればその分も記録が付くだけの間を置いてから止める (道具は 4 秒眠る)
    expect(await waitFor(() => box.sb.calls("claude").length > 0, 3000)).toBe(true);
    await Bun.sleep(500);
    for (const t of tags) reapTagged(t);
    expect(box.sb.calls("claude").length).toBe(1);
  });

  test("取れた後は TTL の間は取り直さない", async () => {
    box.sb.stub("claude", { stdout: JSON.stringify({ email: "x@example.invalid" }) });
    const i = box.input();
    await box.renderUntil(i, (x) => x.plain.includes("👤"));
    const n = box.sb.calls("claude").length;
    await box.render(i);
    await box.render(i);
    expect(box.sb.calls("claude").length).toBe(n);
  });

  test("取得に失敗しても毎描画で取り直さない (失敗も TTL の間は覚える)", async () => {
    box.sb.stub("claude", { exit: 1 });
    const i = box.input();
    for (let n = 0; n < 3; n++) await box.render(i);
    expect(box.sb.calls("claude").length).toBe(1);
  });

  // TTL を切らすのに /tmp のキャッシュの置き場と「mtime で古さを見る」作りを使うので shell の作りに pin する
  shellOnly("取れていた値は、後の取得が空でも消さない", async () => {
    box.sb.stub("claude", { stdout: JSON.stringify({ email: "x@example.invalid" }) });
    const i = box.input();
    await box.renderUntil(i, (x) => x.plain.includes("👤"));
    const fetched = box.sb.calls("claude").length;
    // TTL を切らすため /tmp のキャッシュの mtime を戻す
    const cache = `/tmp/claude-auth-email-${homeKey(box.sb)}`;
    box.sb.stub("claude", { exit: 1 });
    const old = new Date(Date.now() - 2 * 3600_000);
    utimesSync(cache, old, old);
    expect(statSync(cache).mtimeMs).toBeLessThan(Date.now() - 3600_000);
    await box.render(i);
    // 取り直しが走って失敗したこと。走らなければ TTL の内の値を出しているだけで、このテストは何も見ていない
    expect(box.sb.calls("claude").length).toBe(fetched + 1);
    const r = await box.render(i);
    expect(r.plain).toContain("👤 x@example.invalid");
  });
});

describe("再起動で消えない写し (CLAUDE_STATUSLINE_KEEP_DIR)", () => {
  test("取れた値は写しにも置き、/tmp が消えても最初の描画から出る", async () => {
    box.sb.stub("claude", { stdout: JSON.stringify({ email: "keep@example.invalid" }) });
    const i = box.input();
    await box.renderUntil(i, (x) => x.plain.includes("👤"));
    const keep = box.sb.path("keep");
    expect(readdirSync(keep).some((f) => readFileSync(join(keep, f), "utf8") === "keep@example.invalid")).toBe(true);
    // 再起動: /tmp の分だけ消し、道具は答えなくする
    for (const f of readdirSync("/tmp").filter((f) => f.includes(homeKey(box.sb)))) rmSync(join("/tmp", f), { recursive: true, force: true });
    box.sb.stub("claude", { exit: 1 });
    const r = await box.render(box.input());
    expect(r.plain).toContain("👤 keep@example.invalid");
  });

  test("email と PR の題が入るので、キャッシュと写しは本人だけが読める", async () => {
    box.sb.stub("claude", { stdout: JSON.stringify({ email: "x@example.invalid" }) });
    await box.renderUntil(box.input(), (x) => x.plain.includes("👤"));
    const cache = `/tmp/claude-auth-email-${homeKey(box.sb)}`;
    const keep = box.sb.path("keep");
    const keepFile = readdirSync(keep).map((f) => join(keep, f)).find((p) => readFileSync(p, "utf8") === "x@example.invalid");
    expect(existsSync(cache)).toBe(true);
    expect(statSync(cache).mode & 0o077).toBe(0);
    expect(keepFile).toBeDefined();
    expect(statSync(keepFile ?? "").mode & 0o077).toBe(0);
  });
});
