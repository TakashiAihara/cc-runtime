// statusline を外から叩くための道具。入力 JSON の組み立て、色を落とした行、裏で走る更新の待ち合わせ。
//
// statusline は外部の取得を裏 (background) に回し、描画はキャッシュを読むだけにしている。新しい値が見えるのは
// 更新が終わった後の描画なので、テストは「描画 → 裏が終わるまで待つ → もう一度描画」で見る。待つのは固定の
// sleep ではなく、描画ごとに env へ入れた印 (SPEC_RENDER_TAG) を持つプロセスが居なくなるまで (期限つき)。
// 子孫は env を継ぐので、実装が shell でも Bun でも同じ方法で拾える。
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { run, type RunResult } from "./run.ts";
import type { Sandbox } from "./sandbox.ts";
import { shq, sysbin } from "./sandbox.ts";
import { statuslineCommand } from "./targets.ts";

// ── 色 ─────────────────────────────────────────────────────
export const ESC = "\x1b";
export const C = {
  base: `${ESC}[38;2;255;255;255m`,
  off: `${ESC}[0m`,
  red: `${ESC}[31m`,
  green: `${ESC}[32m`,
  yellow: `${ESC}[33m`,
  blue: `${ESC}[34m`,
  magenta: `${ESC}[35m`,
  cyan: `${ESC}[36m`,
  bold: `${ESC}[1m`,
  // しきい値の色 (緑 → 黄 → 赤)
  gGreen: `${ESC}[38;2;74;222;128m`,
  gYellow: `${ESC}[38;2;250;204;21m`,
  gRed: `${ESC}[38;2;239;68;68m`,
} as const;
export const rgb = (r: number, g: number, b: number) => `${ESC}[38;2;${r};${g};${b}m`;

/** ANSI の SGR を落とす */
export const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");

/** 色を落とした行。描画は末尾に改行を付けないので split だけでよい */
export const plainLines = (s: string): string[] => strip(s).split("\n");

/** 色付きのまま行に分ける */
export const rawLines = (s: string): string[] => s.split("\n");

// ── 入力 JSON ──────────────────────────────────────────────
export type StatuslineInput = {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  model?: { id?: string; display_name?: string };
  workspace?: { current_dir?: string; project_dir?: string };
  version?: string;
  output_style?: { name?: string };
  cost?: Record<string, number>;
  context_window?: Record<string, unknown>;
  rate_limits?: Record<string, { used_percentage?: number; resets_at?: number }>;
  vim?: { mode?: string };
  agent?: { name?: string };
  effort?: { level?: string };
  thinking?: { enabled?: boolean };
  fast_mode?: boolean;
  session_name?: string;
  pr?: { number?: number; review_state?: string };
  [key: string]: unknown;
};

/** 毎回新しい uuid の session id を持つ最小の入力 */
export function slInput(fields: StatuslineInput = {}): StatuslineInput & { session_id: string } {
  const session_id = fields.session_id ?? randomUUID();
  return {
    session_id,
    transcript_path: `/nonexistent/${session_id}.jsonl`,
    cwd: "/nonexistent",
    model: { id: "claude-opus-4-7", display_name: "Opus 4.7" },
    workspace: { current_dir: "/nonexistent", project_dir: "/nonexistent" },
    version: "2.1.0",
    ...fields,
  };
}

// ── 描画 ───────────────────────────────────────────────────
/**
 * 箱ごとの statusline の既定 env。
 * - キャッシュの写しとキャッシュの置き場を変えられるものは箱の中に置く (/tmp の共有のキャッシュを汚さない)
 * - 親の claude を /proc で辿る口は差し口で塞ぐ。塞がないと、テストを走らせている本物の claude の PSS と
 *   起動フラグを読む
 * - rc の後追い (settle) は既定で切る。使うテストだけ回数と間隔を短くして入れる
 */
export function statuslineEnv(sb: Sandbox): Record<string, string> {
  // 置き場の dir は script が作らない (本番の /tmp と同じく、在るものとして書く)
  mkdirSync(sb.path("cache"), { recursive: true });
  return {
    CLAUDE_STATUSLINE_KEEP_DIR: sb.path("keep"),
    CLAUDE_PLAN_CACHE: sb.path("cache", "plan"),
    CLAUDE_USAGE_CACHE: sb.path("cache", "usage"),
    DEVIN_USAGE_CACHE: sb.path("cache", "devin"),
    MODAL_COST_CACHE: sb.path("cache", "modal"),
    SAKURA_COST_CACHE: sb.path("cache", "sakura"),
    JEV_CREDITS_CACHE: sb.path("cache", "jev"),
    PAPERSPACE_STATUS_CACHE: sb.path("cache", "paperspace-status"),
    PAPERSPACE_USAGE_CACHE: sb.path("cache", "paperspace-usage"),
    // 存在しない pid。PSS と起動フラグは取れない側になる
    STATUSLINE_CLAUDE_PID: "2147483646",
    STATUSLINE_CLAUDE_CMDLINE: "/dev/null",
    CLAUDE_RC_SETTLE_TRIES: "0",
  };
}

export type RenderOptions = {
  env?: Record<string, string | undefined>;
  cwd?: string;
  /** 描画の後に裏の更新を待つか (既定 true) */
  settle?: boolean;
  /** 待つ期限 (既定 5 秒) */
  settleMs?: number;
};

export type Render = RunResult & {
  plain: string;
  lines: string[];
  /** 「行頭の絵文字」で行を探す */
  line(prefix: string): string | undefined;
  tag: string;
};

export async function render(sb: Sandbox, input: string | object, opts: RenderOptions = {}): Promise<Render> {
  const tag = randomUUID();
  const env = { ...statuslineEnv(sb), ...opts.env, SPEC_RENDER_TAG: tag };
  const r = await run(sb, statuslineCommand(sb), { stdin: input, env, ...(opts.cwd ? { cwd: opts.cwd } : {}) });
  if (opts.settle !== false) await settle(tag, opts.settleMs ?? 5000);
  const plain = strip(r.stdout);
  const lines = plain.split("\n");
  return { ...r, plain, lines, tag, line: (p) => lines.find((l) => l.startsWith(p)) };
}

/** 印 (SPEC_RENDER_TAG=tag) を env に持つプロセス */
export function tagged(tag: string): number[] {
  const want = `SPEC_RENDER_TAG=${tag}`;
  const pids: number[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^[0-9]+$/.test(name)) continue;
    try {
      const env = readFileSync(`/proc/${name}/environ`, "latin1");
      if (env.split("\0").includes(want)) pids.push(Number(name));
    } catch {
      // 終わったプロセスや読めないプロセスは飛ばす
    }
  }
  return pids;
}

/** 描画が裏に残したプロセスが居なくなるまで待つ。期限を過ぎたら殺して false */
export async function settle(tag: string, deadlineMs = 5000): Promise<boolean> {
  const until = performance.now() + deadlineMs;
  // exec の途中のプロセスは environ が一瞬読めないことがあるので、居ない状態が 3 回続いて終わりとみなす
  let quiet = 0;
  while (performance.now() < until) {
    quiet = tagged(tag).length === 0 ? quiet + 1 : 0;
    if (quiet >= 3) return true;
    await Bun.sleep(15);
  }
  reapTagged(tag);
  return false;
}

export function killTagged(tag: string): void {
  for (const pid of tagged(tag)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // もう居ない
    }
  }
}

/**
 * 印を持つプロセスを殺し、居なくなるまで待つ (期限つき)。殺している間に親が子を産むことがあるので、
 * 居ない状態が 3 回続くまで殺し直す。殺しただけで戻ると、まだ終わっていないプロセスが後で消した dir に書く。
 * 期限内に居なくなれば true
 */
export function reapTagged(tag: string, deadlineMs = 3000): boolean {
  const until = performance.now() + deadlineMs;
  let quiet = 0;
  while (performance.now() < until) {
    if (tagged(tag).length === 0) {
      quiet++;
      if (quiet >= 3) return true;
    } else {
      quiet = 0;
      killTagged(tag);
    }
    Bun.sleepSync(10);
  }
  return false;
}

// ── /tmp の後始末 ───────────────────────────────────────────
/** script が /tmp に決め打ちで書く名前のうち、keys のどれかを含むものを消す予約をする (dispose の直前に呼ぶ) */
export function cleanupTmp(sb: Sandbox, ...keys: string[]): void {
  const ks = keys.filter((k) => k.length >= 8);
  for (const name of readdirSync("/tmp")) {
    if (ks.some((k) => name.includes(k))) sb.cleanupLater(join("/tmp", name));
  }
}

/** /tmp のキャッシュ名に入る HOME の形 (claude-auth-email-<HOME の / を _ に>) */
export const homeKey = (sb: Sandbox): string => sb.home.replaceAll("/", "_");

// ── git ────────────────────────────────────────────────────
const GIT_ENV = {
  GIT_AUTHOR_NAME: "spec",
  GIT_AUTHOR_EMAIL: "spec@example.invalid",
  GIT_COMMITTER_NAME: "spec",
  GIT_COMMITTER_EMAIL: "spec@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
};

/** 箱の env で real git を叩く。失敗したら投げる */
export function git(sb: Sandbox, cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync([join(sysbin(), "git"), ...args], { cwd, env: { ...sb.env, ...GIT_ENV }, stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`);
  return p.stdout.toString();
}

/** 1 commit ある repo を箱の中に作る。branch は既定 main */
export function gitRepo(sb: Sandbox, name = "repo", branch = "main"): string {
  const dir = sb.path("work", name);
  mkdirSync(dir, { recursive: true });
  git(sb, dir, "init", "-q", "-b", branch);
  writeFileSync(join(dir, "README"), "x\n");
  git(sb, dir, "add", "README");
  git(sb, dir, "commit", "-q", "-m", "init");
  return dir;
}

// ── 偽物の道具 ───────────────────────────────────────────────
/**
 * 偽の gh。`gh pr list` / `gh pr checks` に固定の JSON (API の --json の形) を返し、--jq があれば本物の jq に通す
 * (gh は --jq を自分で適用するので、同じ振る舞いにする)。それ以外は exit 1
 */
export function stubGh(sb: Sandbox, data: { prs?: unknown[]; checks?: unknown[] }): void {
  const dir = sb.path("gh-data");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "prs.json"), JSON.stringify(data.prs ?? []));
  writeFileSync(join(dir, "checks.json"), JSON.stringify(data.checks ?? []));
  const jq = shq(join(sysbin(), "jq"));
  sb.stub("gh", {
    captureStdin: false,
    body: [
      `data=${shq(dir)}`,
      'case "$1 $2" in',
      '  "pr list") f="$data/prs.json" ;;',
      '  "pr checks") f="$data/checks.json" ;;',
      "  *) exit 1 ;;",
      "esac",
      'q=""; while [ $# -gt 0 ]; do [ "$1" = --jq ] && { q=$2; shift; }; shift; done',
      `if [ -n "$q" ]; then ${jq} -r "$q" < "$f"; else cat "$f"; fi`,
    ].join("\n"),
  });
}

/** ファイルを書いて mtime を今にする (キャッシュの置き場に「取れたての値」を置く) */
export function writeFresh(path: string, content: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
}

export const nowSec = (): number => Math.floor(Date.now() / 1000);

/** 存在しなかったときだけ後で消す (session id が unknown の描画は /tmp/claude-session-unknown を作る) */
export function cleanupIfNew(sb: Sandbox, path: string): void {
  if (!existsSync(path)) sb.cleanupLater(path);
}

// ── 1 テスト 1 箱 ───────────────────────────────────────────
/**
 * Sandbox に statusline 用の後始末を足したもの。
 * input() で作った session id と箱の HOME を鍵に、/tmp に決め打ちで書かれたものを dispose で消す。
 * 描画が裏に残したプロセスは dispose の前に止める (消した dir に書き込ませない)
 */
export class Box {
  readonly sb: Sandbox;
  private readonly keys: string[];
  private readonly tags: string[] = [];

  constructor(sb: Sandbox) {
    this.sb = sb;
    // 箱の root の名前は、箱の中のパスから作られる /tmp の名前 (origin が箱の中の repo の PR キャッシュなど) に入る
    this.keys = [homeKey(sb), basename(sb.root)];
  }

  /** 新しい session id の入力。id は後始末の鍵になる */
  input(fields: StatuslineInput = {}): StatuslineInput & { session_id: string } {
    const i = slInput(fields);
    this.keys.push(i.session_id);
    return i;
  }

  /** /tmp の名前に入る他の鍵 (repo 名など) */
  track(key: string): void {
    this.keys.push(key);
  }

  async render(input: string | object, opts: RenderOptions = {}): Promise<Render> {
    const r = await render(this.sb, input, opts);
    this.tags.push(r.tag);
    return r;
  }

  async renderUntil(input: string | object, pred: (r: Render) => boolean, opts: RenderOptions & { max?: number } = {}): Promise<Render> {
    let r = await this.render(input, opts);
    for (let i = 1; i < (opts.max ?? 4) && !pred(r); i++) r = await this.render(input, opts);
    return r;
  }

  dispose(): void {
    // 殺したプロセスが終わるまで待ってから消す (終わる前に消すと、消した後の /tmp や箱に書き戻される)
    for (const t of this.tags) reapTagged(t);
    cleanupTmp(this.sb, ...this.keys);
    this.sb.dispose();
  }
}

/** epoch を JST の文字列にする。fmt は script の表示 (M/D HH:MM か HH:MM) */
export function jst(epoch: number, fmt: "md hm" | "hm" | "md"): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Tokyo",
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(new Date(epoch * 1000))
      .map((p) => [p.type, p.value]),
  );
  const hm = `${parts.hour}:${parts.minute}`;
  const md = `${parts.month}/${parts.day}`;
  return fmt === "hm" ? hm : fmt === "md" ? md : `${md} ${hm}`;
}
