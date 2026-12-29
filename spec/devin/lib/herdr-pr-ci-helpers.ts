// herdr-pr-ci.test.ts (bin/devin-herdr の PR / CI / kaneo task / prstate / navigator title) だけが使う道具。
// lib/herdr-fixture.ts に無いものをここに置く: 偽の project の git を動かすこと、gh の結果 cache の鮮度を
// 外から古くすること、kaneo の attach を任意の置き場に書くこと。
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { sysbin } from "../../lib/sandbox.ts";
import type { HerdrFixture } from "./herdr-fixture.ts";

/** kaneo session attach の記録 (bash の sid1.json と同じ中身。board = Side Work/app-compose、task = #56 テストタスク) */
export const KANEO_FULL = {
  taskId: "t1",
  number: 56,
  title: "テストタスク",
  projectId: "p1",
  projectName: "app-compose",
  projectSlug: "app-compose",
  workspaceId: "w",
  workspaceName: "Side Work",
} as const;

/** 偽の project (fx.proj) で本物の git を走らせる。失敗したら投げる (前提作りの失敗をテストの失敗と混ぜない) */
export function gitIn(fx: HerdrFixture, ...args: string[]): string {
  const env = { HOME: fx.sb.home, PATH: fx.sb.env.PATH ?? "", GIT_CONFIG_NOSYSTEM: "1", LANG: "C.UTF-8" };
  const r = Bun.spawnSync([join(sysbin(), "git"), "-C", fx.proj, ...args], { env, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString();
}

/** origin の URL を差し替える */
export function setOrigin(fx: HerdrFixture, url: string): void {
  gitIn(fx, "remote", "set-url", "origin", url);
}

/** gh の結果 cache の置き場 (XDG_RUNTIME_DIR が空のとき: ~/.cache/devin-herdr) */
export function ghCacheDir(fx: HerdrFixture): string {
  return join(fx.sb.home, ".cache", "devin-herdr");
}

/** cache の置き場で、名前が prefix で始まり .json で終わるもの */
export function ghCacheFiles(fx: HerdrFixture, prefix: string): string[] {
  const dir = ghCacheDir(fx);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.startsWith(prefix) && n.endsWith(".json"))
    .map((n) => join(dir, n));
}

/**
 * cache を期限切れにする (中身の "at" を 0 に)。cache の鮮度は JSON の "at" で見るので、時計を進めずに古くできる。
 * 書き換えたファイルの数を返す (0 なら cache が書かれていない = 前提が崩れている)
 */
export function expireGhCache(fx: HerdrFixture, prefix: "pr-" | "ci-" | "gh-user-"): number {
  return setGhCacheAt(fx, prefix, 0);
}

/** cache の "at" を今より ageSec 秒前にする。書き換えたファイルの数を返す */
export function ageGhCache(fx: HerdrFixture, prefix: "pr-" | "ci-" | "gh-user-", ageSec: number): number {
  return setGhCacheAt(fx, prefix, Date.now() / 1000 - ageSec);
}

function setGhCacheAt(fx: HerdrFixture, prefix: string, at: number): number {
  const files = ghCacheFiles(fx, prefix);
  for (const p of files) {
    const d = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
    d.at = at;
    writeFileSync(p, JSON.stringify(d));
  }
  return files.length;
}

/** cache を消す。消したファイルの数を返す */
export function removeGhCache(fx: HerdrFixture, prefix: "pr-" | "ci-" | "gh-user-"): number {
  const files = ghCacheFiles(fx, prefix);
  for (const p of files) rmSync(p, { force: true });
  return files.length;
}

/** gh の呼び出しのうち、argv の先頭 2 語が a b のものの数 (bash の grep -c 'pr list' など) */
export function ghCount(fx: HerdrFixture, a: string, b: string): number {
  return fx.gh.calls().filter((v) => v[0] === a && v[1] === b).length;
}

/** kaneo の attach の記録を <configDir>/<sub>/sessions/<sid>.json に書く (XDG_CONFIG_HOME の下や旧配置 kn/ を作るとき) */
export function writeKaneoAt(configDir: string, sub: "kaneo" | "kn", sid: string, record: object): void {
  const p = join(configDir, sub, "sessions", `${sid}.json`);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(record));
}
