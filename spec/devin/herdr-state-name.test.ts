// hook herdr が置く状態のファイル (<state>/devin/<kind>/<sid>) の名前。session-marker の marker と同じ規則で sid を名前にする
import { afterEach, beforeEach, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { dirname } from "node:path";
import { Sandbox } from "../lib/sandbox.ts";
import { HerdrFixture } from "./lib/herdr-fixture.ts";

let sb: Sandbox;
let fx: HerdrFixture;
beforeEach(() => {
  sb = new Sandbox();
  fx = new HerdrFixture(sb);
});
afterEach(() => sb.dispose());

test("sid の絵文字は _ 1 つにする", async () => {
  const r = await fx.run("SessionEnd", { session_id: "a\u{1F389}b", hook_event_name: "SessionEnd" });
  expect(r.exitCode).toBe(0);
  expect(readdirSync(dirname(fx.statePath("session-ended", "x")))).toEqual(["a_b"]);
});
