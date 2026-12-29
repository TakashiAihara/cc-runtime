// `cc-runtime statusline __bg <json>` (描画が自分で起こす裏の子の入口) は argv の JSON を仕事として読む。
// 入口を叩けば何でも走る形にしないよう、道具を走らせる仕事は描画が積む形のものだけを受け付ける
import { afterEach, beforeEach, expect } from "bun:test";
import { join } from "node:path";
import { run } from "../../lib/run.ts";
import { Sandbox } from "../../lib/sandbox.ts";
import { bunOnly, statuslineCommand } from "../../lib/targets.ts";

let sb: Sandbox;
beforeEach(() => {
  sb = new Sandbox();
});
afterEach(() => sb.dispose());

const bg = (jobs: unknown[]) => run(sb, [...statuslineCommand(sb), "__bg", JSON.stringify(jobs)]);

/** 裏の取得 1 つ。lock は取っていないので結果は書き戻さないが、取得 (道具の起動) までは走る */
const cached = (name: string, argv: string[]) => ({
  kind: "cached",
  cache: join(sb.root, `${name}.cache`),
  lock: join(sb.root, `${name}.lock`),
  token: "spec",
  fetch: { f: "cmd", argv },
});

bunOnly("{ f: \"cmd\" } は描画が積む *-refresh だけを走らせ、他の道具や引数付きは走らせない", async () => {
  for (const n of ["evil", "claude-usage-refresh", "ai-quota-refresh"]) sb.stub(n);
  const r = await bg([
    cached("a", ["evil"]),
    cached("b", ["claude-usage-refresh"]),
    cached("c", ["ai-quota-refresh", "--extra"]),
    cached("d", [join(sb.bin, "evil")]),
  ]);
  expect(r.exitCode).toBe(0);
  expect(sb.calls("evil")).toEqual([]);
  expect(sb.calls("ai-quota-refresh")).toEqual([]);
  expect(sb.calls("claude-usage-refresh").map((c) => c.argv)).toEqual([[]]);
});

bunOnly("rail の仕事は `<herdr> pane report-metadata ...` の形だけを走らせる", async () => {
  sb.stub("evil");
  sb.stub("herdr");
  const herdr = join(sb.bin, "herdr");
  const rail = (clear: string[], rows: string[]) => ({ kind: "rail", clear, rows, metaCache: join(sb.root, "meta") });
  const r = await bg([
    rail(["evil", "pane", "report-metadata"], ["evil", "pane", "report-metadata"]),
    rail([herdr, "pane", "report-metadata", "p1", "--token", "a=1"], [herdr, "pane", "report-metadata", "p1", "--token", "b=2"]),
  ]);
  expect(r.exitCode).toBe(0);
  expect(sb.calls("evil")).toEqual([]);
  expect(sb.calls("herdr").map((c) => c.argv)).toEqual([
    ["pane", "report-metadata", "p1", "--token", "a=1"],
    ["pane", "report-metadata", "p1", "--token", "b=2"],
  ]);
});
