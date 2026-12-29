// cc-runtime の入口 (主体の選び方) のテスト。shell 版には cc-runtime の入口が無いので Bun 版だけで流す。
// settings.json は主体を書かない形 (`cc-runtime hook <name>` / `cc-runtime statusline`) で呼ぶので、
// それが `cc-runtime claude ...` と同じ exit code と stdout になることを見る (同じ実装に届いたことまでは見ていない)。
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { run } from "./lib/run.ts";
import { Sandbox } from "./lib/sandbox.ts";
import { bunOnly, IMPL, runtimeCommand } from "./lib/targets.ts";

let sb: Sandbox;
afterEach(() => sb?.dispose());

const statuslinePayload = {
  session_id: "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0",
  model: { display_name: "Opus" },
  workspace: { current_dir: "/" },
  cwd: "/",
};

bunOnly("version は package.json の版を出す", async () => {
  sb = new Sandbox();
  const r = await run(sb, [...runtimeCommand(), "version"]);
  expect(r.exitCode).toBe(0);
  expect(r.stdout).toBe(`${pkg.version}\n`);
});

bunOnly("主体を書かない hook は claude の hook に届く", async () => {
  sb = new Sandbox();
  const plain = await run(sb, [...runtimeCommand(), "hook", "event:Notification"], { stdin: {} });
  const named = await run(sb, [...runtimeCommand(), "claude", "hook", "event:Notification"], { stdin: {} });
  expect(plain.exitCode).toBe(0);
  expect(named.exitCode).toBe(0);
  expect(named.stdout).toBe(plain.stdout);
});

bunOnly("知らない hook は exit 1 で、主体と名前を stderr に出す (作業を止めない)", async () => {
  sb = new Sandbox();
  for (const argv of [["hook", "no-such-hook"], ["claude", "hook", "no-such-hook"]]) {
    const r = await run(sb, [...runtimeCommand(), ...argv]);
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("unknown hook for claude: no-such-hook");
  }
});

bunOnly("知らない主体や subcommand は exit 1 で usage を出す", async () => {
  sb = new Sandbox();
  for (const argv of [["no-such-agent", "hook", "x"], ["claude", "no-such-cmd"], ["no-such-cmd"], []]) {
    const r = await run(sb, [...runtimeCommand(), ...argv]);
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("usage: cc-runtime");
  }
});

bunOnly("主体を書かない statusline も claude statusline も描く", async () => {
  sb = new Sandbox();
  for (const argv of [["statusline"], ["claude", "statusline"]]) {
    const r = await run(sb, [...runtimeCommand(), ...argv], { stdin: statuslinePayload });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("Opus");
  }
});

bunOnly("hooks は主体の hook の名前を並べる (主体を書かなければ claude)。claude-config の入口が任せてよいかを読む", async () => {
  sb = new Sandbox();
  const plain = await run(sb, [...runtimeCommand(), "hooks"]);
  const named = await run(sb, [...runtimeCommand(), "claude", "hooks"]);
  const devin = await run(sb, [...runtimeCommand(), "devin", "hooks"]);
  expect(plain.exitCode).toBe(0);
  expect(named.stdout).toBe(plain.stdout);
  const names = plain.stdout.split("\n");
  expect(names.at(-1)).toBe("");
  expect(names).toContain("block-destructive-rm");
  expect(names).toContain("stop-continuation-guard");
  expect(names).toContain("turn-counter");
  expect(names.slice(0, -1)).toEqual([...names.slice(0, -1)].sort());
  expect(devin.exitCode).toBe(0);
  expect(devin.stdout.split("\n")).toContain("guard");
  expect(devin.stdout.split("\n")).not.toContain("block-destructive-rm");
});

// bun run / bun test は cwd の bunfig.toml と .env を読むのが仕様なので、build したバイナリ (CC_RUNTIME_BIN) でしか確かめられない
const compiledOnly = test.skipIf(IMPL !== "bun" || !process.env.CC_RUNTIME_BIN);

compiledOnly("build したバイナリは cwd の bunfig.toml の preload と .env を読まない", async () => {
  sb = new Sandbox();
  const cwd = sb.path("repo");
  const marker = sb.path("preload-marker");
  const dotenvFile = sb.path("dotenv-env-file");
  const controlFile = sb.path("control-env-file");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, "preload.js"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
  writeFileSync(join(cwd, "bunfig.toml"), 'preload = ["./preload.js"]\n');
  writeFileSync(join(cwd, ".env"), `CLAUDE_ENV_FILE=${dotenvFile}\n`);
  const stdin = { session_id: "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0" };

  // CLAUDE_ENV_FILE が見えれば session-tmpdir はそこへ export を足す。env で渡したときに足すことが、足されない側の対照
  const control = await run(sb, [...runtimeCommand(), "hook", "session-tmpdir"], { stdin, cwd, env: { CLAUDE_ENV_FILE: controlFile } });
  expect(control.exitCode).toBe(0);
  expect(readFileSync(controlFile, "utf8")).toContain("export TMPDIR=");

  const r = await run(sb, [...runtimeCommand(), "hook", "session-tmpdir"], { stdin, cwd });
  expect(r.exitCode).toBe(0);
  expect(existsSync(marker)).toBe(false);
  expect(existsSync(dotenvFile)).toBe(false);
});
