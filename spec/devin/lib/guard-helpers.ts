// devin/hooks/guard.py (Devin の PreToolUse hook `guard`) を外から叩くための道具。
//
// policy の在りか: shell 版は env では探さず、script の隣 (`<clone>/devin/hooks/guard.py` → `<clone>/devin/policy.json`)
// を読む。`<clone>/**` (script を持つ checkout) は policy に関わらず Write を止める。
// なので fixture の policy で流すときは、bash のテストと同じく箱の中に clone を作り、guard.py を写して policy を隣に置く。
// Bun 版には script の隣が無いので、clone の場所を `--clone <clone>` で渡す (Devin 設定に claude-config の場所を書く形)。
//policy は `<clone>/devin/policy.json`、Write を止めるのは `<clone>/**` で、shell 版と同じ。
//
// env の役目:
// - HOME と DEVIN_GUARD_HOME: policy の `~/` を展開する先 (両方に効く)。DEVIN_GUARD_HOME が空・相対・`/`・glob の記号入りなら全部止める
// - DEVIN_PROJECT_DIR: 相対パスの起点 (tool_input.workdir が先、無ければ DEVIN_PROJECT_DIR、無ければ cwd)
import { expect } from "bun:test";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { REPO } from "../../lib/repo.ts";
import { type RunOptions, type RunResult, run } from "../../lib/run.ts";
import type { Sandbox } from "../../lib/sandbox.ts";
import { devinHookCommand, devinHookPath, IMPL } from "../../lib/targets.ts";

/** Exec の deny を持つ、parse を確かめるための policy */
export const FIXTURE_POLICY = join(import.meta.dir, "..", "fixtures", "guard-policy.json");

/** live の節が読む devin/policy.json (shell 版は claude-config の checkout の本物、Bun 版は spec/fixtures の最小の policy) */
export const LIVE_POLICY = join(REPO, "devin", "policy.json");

export type Guard = {
  /** 叩く argv */
  argv: string[];
  /** policy を持つ checkout の根 (`<clone>/devin/policy.json`)。ここは Write を止める */
  clone: string;
  /** 読ませる policy の場所 */
  policy: string;
  /** 足す env (今は空。shell 版も Bun 版も env では policy を探さない) */
  env: Record<string, string>;
};

/**
 * 箱の中に clone を作って、そこの policy で guard を叩けるようにする。
 * policy が null なら policy.json を置かない (読めない policy の fail-closed を見る)。文字列はそのまま書く
 */
export function guardClone(sb: Sandbox, name: string, policy: string | object | null): Guard {
  const clone = sb.path(name);
  const policyPath = join(clone, "devin", "policy.json");
  mkdirSync(join(clone, "devin", "hooks"), { recursive: true });
  if (policy !== null) writeFileSync(policyPath, typeof policy === "string" ? policy : JSON.stringify(policy));
  if (IMPL === "shell") {
    const script = join(clone, "devin", "hooks", "guard.py");
    copyFileSync(devinHookPath("guard"), script);
    return { argv: ["python3", script], clone, policy: policyPath, env: {} };
  }
  return { argv: devinHookCommand("guard", "--clone", clone), clone, policy: policyPath, env: {} };
}

/** 本物の policy (claude-config の devin/policy.json) で叩く guard */
export function liveGuard(): Guard {
  const clone = dirname(dirname(LIVE_POLICY));
  const argv = IMPL === "shell" ? devinHookCommand("guard") : devinHookCommand("guard", "--clone", clone);
  return { argv, clone, policy: LIVE_POLICY, env: {} };
}

/** bash のテストが置いた箱の形: ~/.ssh/id_ed25519 と ~/.netrc (glob で当てる)、project dir とその下の sub */
export type Layout = { H: string; proj: string };
export function baseLayout(sb: Sandbox): Layout {
  const H = sb.home;
  const proj = sb.path("proj");
  mkdirSync(join(H, ".ssh"), { recursive: true });
  mkdirSync(join(proj, "sub"), { recursive: true });
  writeFileSync(join(H, ".netrc"), "");
  writeFileSync(join(H, ".ssh", "id_ed25519"), "");
  return { H, proj };
}

/** ~/.local/share/devin/cli と credentials.toml を置く (glob の `cl?` や symlink 越しの realpath が当たるように) */
export function devinDirs(H: string): void {
  mkdirSync(join(H, ".local", "share", "devin", "cli"), { recursive: true });
  writeFileSync(join(H, ".local", "share", "devin", "credentials.toml"), "");
}

/** Devin が hook に流す PreToolUse の payload */
export function payload(tool: string, toolInput: unknown): string {
  return JSON.stringify({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: toolInput });
}

/** guard を叩く。env は箱の env に重ねる (undefined の key は消す) */
export async function runGuard(sb: Sandbox, g: Guard, stdin: string, env: RunOptions["env"] = {}): Promise<RunResult> {
  return run(sb, g.argv, { stdin, env: { ...g.env, ...env }, timeoutMs: 10_000 });
}

/**
 * 止めたこと: Devin は exit 2 以外を「止めない」と読むので、exit 2 と block の JSON を同じ呼び出しで見る。
 * reason を渡せば、その理由で止まったことまで見る
 */
export function expectBlock(r: RunResult, reason?: string): void {
  expect({ exit: r.exitCode, stdout: r.stdout }).toMatchObject({ exit: 2 });
  const d = JSON.parse(r.stdout) as { decision?: unknown; reason?: unknown };
  expect(d.decision).toBe("block");
  expect(typeof d.reason).toBe("string");
  expect(String(d.reason).startsWith("guard: ")).toBe(true);
  if (reason !== undefined) expect(String(d.reason)).toContain(reason);
}

/** 通したこと: exit 0 で stdout は空 */
export function expectPass(r: RunResult): void {
  expect({ exit: r.exitCode, stdout: r.stdout }).toEqual({ exit: 0, stdout: "" });
}

/** want (0 / 2) で上の 2 つを選ぶ */
export function expectDecision(r: RunResult, want: 0 | 2, reason?: string): void {
  if (want === 2) expectBlock(r, reason);
  else expectPass(r);
}

let passwdCache: { user: string; home: string } | undefined;
/**
 * 自分のユーザー名と passwd の home (`id -un` と pw_dir)。シェルの `~user` はこれで展開される。
 * os.userInfo() は箱によっては名前を取れない (unknown) ので、bash のテストと同じく python3 に聞く
 */
export function passwdSelf(): { user: string; home: string } {
  if (passwdCache) return passwdCache;
  const p = Bun.spawnSync(["python3", "-c", "import os, pwd; e = pwd.getpwuid(os.getuid()); print(e.pw_name); print(e.pw_dir)"]);
  const [user = "", home = ""] = p.stdout.toString().trim().split("\n");
  if (!user || !home) throw new Error("passwd の自分の行が読めない");
  passwdCache = { user, home };
  return passwdCache;
}
