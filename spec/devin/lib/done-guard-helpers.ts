// devin-done-guard (Devin の Stop hook) のテストで使う道具。
// sessions.db の偽物、session-remaining の代わりをする inf-run の偽物、偽の devin 祖先を作る
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { REPO } from "../../lib/repo.ts";
import { type Sandbox, shq } from "../../lib/sandbox.ts";

export type PromptRow = { content: string; sessionId: string; isShell?: boolean };

/**
 * Devin CLI の sessions.db の偽物。prompt_history だけを持つ (hook が読むのはここだけ)。
 * 既にあれば作り直す
 */
export function makeDb(path: string, rows: PromptRow[]): void {
  mkdirSync(join(path, ".."), { recursive: true });
  for (const p of [path, `${path}-wal`, `${path}-shm`, `${path}-journal`]) rmSync(p, { force: true });
  const db = new Database(path, { create: true });
  try {
    db.run(
      "create table prompt_history (id integer primary key, content text, timestamp text, session_id text, is_shell integer)",
    );
  } finally {
    db.close();
  }
  addPrompts(path, rows);
}

/** 行を足す。id は増える一方なので、足した行が「最新」になる */
export function addPrompts(path: string, rows: PromptRow[]): void {
  const db = new Database(path);
  try {
    const ins = db.prepare("insert into prompt_history (content, timestamp, session_id, is_shell) values (?, ?, ?, ?)");
    for (const r of rows) ins.run(r.content, "t", r.sessionId, r.isShell ? 1 : 0);
  } finally {
    db.close();
  }
}

/** sid の行を全部消す */
export function deletePrompts(path: string, sessionId: string): void {
  const db = new Database(path);
  try {
    db.prepare("delete from prompt_history where session_id = ?").run(sessionId);
  } finally {
    db.close();
  }
}

/** cc-sid と同じ 6 文字 sid: base32(sha1(session_id))[:6] (statusline の 🪪) */
export function sid6(sessionId: string): string {
  const bytes = createHash("sha1").update(sessionId).digest();
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let acc = 0;
  let out = "";
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += A[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
    if (out.length >= 6) break;
  }
  return out.slice(0, 6);
}

export type SessionRemainingReply = { stdout?: string; exit?: number };

/** session-remaining が「残り無し」と答えるときの JSON */
export const CLEAN = '{"remaining":0,"undecided":false,"cleanup":[],"kaneo_comments_reason":null}';

/**
 * ~/.local/bin/inf-run の偽物。本物と同じ `--only KANEO_API_KEY -- <cmd...>` の形でなければ exit 3。
 * 形が合えば <cmd...> (= session-remaining) を実行する代わりに、session-remaining として reply を返す。
 * 本物の session-remaining は gh / kaneo を叩くので走らせない。
 * 呼ばれたときの env のうち、子に落とすはずの session id と PATH の先頭を inf-run.env.jsonl に残す。
 * PATH ではなく ~/.local/bin に置く: hook は ~/.local/bin → PATH の順に引き、PATH に無くても見つけることを確かめる
 */
export function stubInfRun(sb: Sandbox, reply: SessionRemainingReply = { stdout: CLEAN }): void {
  const envLog = join(sb.callsDir, "inf-run.env.jsonl");
  const lines = [
    '[ "${1:-}" = --only ] && [ "${2:-}" = KANEO_API_KEY ] && [ "${3:-}" = -- ] || exit 3',
    `${shq(join(sbSysbin(sb), "jq"))} -n -c --arg cc "\${CLAUDE_CODE_SESSION_ID-__unset__}" --arg dv "\${DEVIN_SESSION_ID-__unset__}" --arg path0 "\${PATH%%:*}" '{cc: $cc, devin: $dv, path0: $path0}' >> ${shq(envLog)}`,
  ];
  if (reply.stdout !== undefined) lines.push(`printf '%s' ${shq(reply.stdout)}`);
  lines.push(`exit ${reply.exit ?? 0}`);
  sb.stub("inf-run", { body: lines.join("\n") });
  const dir = join(sb.home, ".local", "bin");
  mkdirSync(dir, { recursive: true });
  renameSync(join(sb.bin, "inf-run"), join(dir, "inf-run"));
}

/** 箱の PATH の system 側 (sysbin) の置き場。stub の中で system の jq を絶対パスで呼ぶのに使う */
function sbSysbin(sb: Sandbox): string {
  const parts = (sb.env.PATH ?? "").split(":");
  const sys = parts[parts.length - 1];
  if (!sys) throw new Error("箱の PATH に sysbin が無い");
  return sys;
}

export type InfRunEnv = { cc: string; devin: string; path0: string };

/** inf-run の偽物が見た env (呼ばれた回数分) */
export function infRunEnvs(sb: Sandbox): InfRunEnv[] {
  const p = join(sb.callsDir, "inf-run.env.jsonl");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as InfRunEnv);
}

/**
 * 偽の devin 祖先。python3 を argv[0]="devin" (argv0 で変えられる) で execv し、その子として cmd を走らせる。
 * hook は祖先の argv[0] の basename が devin か devin- で始まれば devin とみなすので、binary の copy は要らない。
 * 偽 devin の argv は ["devin", <fakeparent.py>, ...devinArgs] になる (python3 は script のパスを argv[1] に要る。
 * そのパスは "-" で始まらないので print mode の判定には効かない)。子の argv は env (SPEC_CHILD_ARGV) で渡す。
 * 返すのは run に渡す argv
 */
export function fakeDevinArgv(sb: Sandbox, devinArgs: string[], cmd: string[], argv0 = "devin"): string[] {
  const parent = sb.write(
    "fakeparent.py",
    [
      "import json, os, subprocess, sys",
      '# argv[0] が "devin" だと sys.executable が空になるので /proc/self/exe を使う',
      "exe = os.path.realpath('/proc/self/exe')",
      "cmd = json.loads(os.environ['SPEC_CHILD_ARGV'])",
      "if cmd and cmd[0] == 'python3':",
      "    cmd = [exe] + cmd[1:]",
      "env = dict(os.environ)",
      "env.pop('SPEC_CHILD_ARGV', None)",
      "sys.exit(subprocess.run(cmd, stdin=sys.stdin, env=env).returncode)",
      "",
    ].join("\n"),
  );
  return [
    "env",
    `SPEC_CHILD_ARGV=${JSON.stringify(cmd)}`,
    "python3",
    "-c",
    "import os, sys; os.execv(sys.executable, sys.argv[1:])",
    argv0,
    parent,
    ...devinArgs,
  ];
}

/**
 * ~/.claude/CLAUDE.md を claude-config の CLAUDE.global.md に張る (bin/install と同じ)。Bun 版はこの 1 本から live clone を引き、
 * その bin/session-remaining を使う (Python 版は script の隣を見るので、張っても振る舞いは変わらない)
 */
export function linkLiveClone(sb: Sandbox): void {
  const dot = join(sb.home, ".claude");
  mkdirSync(dot, { recursive: true });
  const link = join(dot, "CLAUDE.md");
  if (!existsSync(link)) symlinkSync(join(REPO, "CLAUDE.global.md"), link);
}
