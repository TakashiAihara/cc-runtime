// SessionStart / PreCompact 系の hook を外から叩くための小道具。
// live clone や memory clone、bare remote、~/.claude/projects の形、transcript を箱の中に作る。
// どれも箱の外 (本物の clone や GitHub) には触らない。
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { REPO } from "./repo.ts";
import { pidsWithHome, type Sandbox, shq, sysbin } from "./sandbox.ts";
import { waitFor as baseWaitFor } from "./wait.ts";

// commit に要る身元。箱の HOME には .gitconfig が無い
const GIT_ID = {
  GIT_AUTHOR_NAME: "spec",
  GIT_AUTHOR_EMAIL: "spec@example.invalid",
  GIT_COMMITTER_NAME: "spec",
  GIT_COMMITTER_EMAIL: "spec@example.invalid",
};

/** 箱の env で git を叩く。失敗したら投げる (準備の失敗をテストの失敗と取り違えない) */
export function git(sb: Sandbox, args: string[], cwd?: string): string {
  const r = Bun.spawnSync([join(sysbin(), "git"), ...args], {
    cwd: cwd ?? sb.root,
    env: { ...sb.env, ...GIT_ID },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

export function gitInit(sb: Sandbox, dir: string, opts: { origin?: string; bare?: boolean } = {}): string {
  mkdirSync(dir, { recursive: true });
  git(sb, ["init", "-q", "-b", "main", ...(opts.bare ? ["--bare"] : []), dir]);
  if (opts.origin !== undefined) git(sb, ["-C", dir, "remote", "add", "origin", opts.origin]);
  return dir;
}

/** ~/.claude/projects/<encoded-cwd> の encoded-cwd (Claude Code と同じく / . _ を - に) */
export const encodeCwd = (cwd: string): string => cwd.replace(/[/._]/g, "-");

export const memoryLink = (sb: Sandbox, cwd: string): string => join(sb.home, ".claude", "projects", encodeCwd(cwd), "memory");

/** symlink を辿った先 (無ければ undefined) */
export function resolveLink(p: string): string | undefined {
  try {
    return Bun.spawnSync(["readlink", "-f", p]).stdout.toString().trim() || undefined;
  } catch {
    return undefined;
  }
}

export const isSymlink = (p: string): boolean => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

/**
 * 箱の中の live clone。~/.claude/CLAUDE.md をこの clone の CLAUDE.global.md に張り、bare remote を origin に持つ。
 * bin/ には REPO の bin から写した道具 (既定は cc-path) だけを commit で置く。写さなかった道具は PATH の偽物に落ちる
 */
export type LiveClone = {
  live: string;
  remote: string;
  seed: string;
  /** origin/main に 1 commit 進める (live は遅れる) */
  advance(msg: string): void;
};

export function makeLiveClone(sb: Sandbox, opts: { bins?: string[]; linkHome?: boolean } = {}): LiveClone {
  const remote = gitInit(sb, sb.path("remote.git"), { bare: true });
  const seed = gitInit(sb, sb.path("seed"), { origin: remote });
  for (const b of opts.bins ?? ["cc-path"]) {
    mkdirSync(join(seed, "bin"), { recursive: true });
    writeFileSync(join(seed, "bin", b), readFileSync(join(REPO, "bin", b)), { mode: 0o755 });
  }
  writeFileSync(join(seed, "CLAUDE.global.md"), "rule\n");
  mkdirSync(join(seed, "memory", "vault"), { recursive: true });
  writeFileSync(join(seed, "memory", "vault", "MEMORY.md"), "- idx\n");
  git(sb, ["-C", seed, "add", "-A"]);
  git(sb, ["-C", seed, "commit", "-q", "-m", "init"]);
  git(sb, ["-C", seed, "push", "-q", "-u", "origin", "main"]);
  const live = sb.path("live");
  git(sb, ["clone", "-q", remote, live]);
  if (opts.linkHome !== false) symlinkSync(join(live, "CLAUDE.global.md"), join(sb.home, ".claude", "CLAUDE.md"));
  return {
    live,
    remote,
    seed,
    advance(msg: string) {
      writeFileSync(join(seed, "CLAUDE.global.md"), `${readFileSync(join(seed, "CLAUDE.global.md"), "utf8")}${msg}\n`);
      git(sb, ["-C", seed, "commit", "-q", "-am", msg]);
      git(sb, ["-C", seed, "push", "-q", "origin", "main"]);
    },
  };
}

/** origin から clone した memory clone */
export function cloneMemory(sb: Sandbox, remote: string, dir = sb.path("mc")): string {
  git(sb, ["clone", "-q", remote, dir]);
  return dir;
}

/**
 * 偽の ccx。session meta set/unset と session mark を、statusline や hook が読む実ファイル
 * (~/.claude/sessions/<id>/meta/<key>, ~/.claude/sessions/<id>/<mark>) に書く。呼び出しは sb.calls("ccx") に残る。
 * stdin は吸わない (while read のループの中で呼ばれ、吸うとループの残りを食う)
 */
export function stubCcx(sb: Sandbox, opts: { exit?: number; extra?: string } = {}): void {
  sb.stub("ccx", {
    captureStdin: false,
    body: [
      opts.extra ?? "",
      opts.exit !== undefined ? `exit ${opts.exit}` : "",
      'd="$HOME/.claude/sessions"',
      'case "$1 $2 $3" in',
      '  "session meta set") kv=$4; id=$5; k=${kv%%=*}; v=; [ "$k" = "$kv" ] || v=${kv#*=}',
      '    mkdir -p "$d/$id/meta" && printf \'%s\\n\' "$v" > "$d/$id/meta/$k" ;;',
      '  "session meta unset") rm -f "$d/$5/meta/$4" ;;',
      '  "session mark "*) mkdir -p "$d/$4" && : > "$d/$4/$3" ;;',
      "esac",
    ].join("\n"),
  });
}

/** ccx の偽物が書いた metadata (末尾の改行は落とす)。無ければ undefined */
export function meta(sb: Sandbox, sid: string, key: string): string | undefined {
  const p = join(sb.home, ".claude", "sessions", sid, "meta", key);
  return existsSync(p) ? readFileSync(p, "utf8").replace(/\n$/, "") : undefined;
}

/**
 * ~/.claude/settings.json を書き換える。箱の settings.json は repo からの写しなので、そのまま書いても repo には届かない。
 * 先に消すのは、写しでなく symlink の箱 (linkClaude を自分で張り直したものなど) でも link の先を書かないため
 */
export function writeSettings(sb: Sandbox, content: object | string): string {
  const p = join(sb.home, ".claude", "settings.json");
  if (isSymlink(p) || existsSync(p)) unlinkSync(p);
  writeFileSync(p, typeof content === "string" ? content : JSON.stringify(content));
  return p;
}

/** cc-sid と同じ sid (base32(sha1(session id)) の先頭 6 文字) */
export function sidOf(sessionId: string): string {
  const bytes = createHash("sha1").update(sessionId).digest();
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out.slice(0, 6);
}

export const sleep = (ms: number) => Bun.sleep(ms);

/** 条件が立つまで待つ (既定 5 秒)。立たなければ false。固定の sleep の代わり。実体は wait.ts */
export function waitFor(pred: () => boolean, timeoutMs = 5000, intervalMs = 50): Promise<boolean> {
  return baseWaitFor(pred, timeoutMs, intervalMs);
}

/** 箱の HOME を env に持つプロセス (detach された runner とその子) の pid。/proc の無いホストでは空 */
export function sandboxPids(sb: Sandbox): number[] {
  return pidsWithHome(sb.home);
}

/** pid の cmdline (引数を空白でつないだもの) */
export function cmdline(pid: number): string {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "latin1").split("\0").join(" ");
  } catch {
    return "";
  }
}

/** pid の session id (/proc/<pid>/stat の 6 番目) */
export function sessionOf(pid: number): number | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "latin1");
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return Number(rest[3]);
  } catch {
    return undefined;
  }
}

/** 箱から detach されて残ったプロセスを止める。Sandbox.dispose も同じことをするので、dispose の前に止めて見たいときだけ呼ぶ */
export async function reap(sb: Sandbox): Promise<void> {
  sb.killStrays();
}

/** ファイルを書く (親 dir も作る) */
export function put(p: string, content: string): string {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
  return p;
}

export const read = (p: string): string => (existsSync(p) ? readFileSync(p, "utf8") : "");

export const rmrf = (p: string): void => rmSync(p, { recursive: true, force: true });

/** dir/bin/ に印を残すだけの偽の道具を置く (hook が cwd の repo を取り違えて走らせないかを見る)。返す関数は走った名前の並び */
export function plantBins(sb: Sandbox, dir: string, bins: Record<string, string>): () => string[] {
  const log = join(sb.callsDir, "planted.log");
  for (const [name, body] of Object.entries(bins)) {
    put(join(dir, "bin", name), `#!/bin/sh\nprintf '%s\\n' ${shq(name)} >> ${shq(log)}\n${body}\n`);
    chmodSync(join(dir, "bin", name), 0o755);
  }
  return () => read(log).split("\n").filter(Boolean);
}
