// session-tmpdir が切り離して起こす sweep。claude-config の bin/session-tmp-gc (python) の sweep (--yes) を TS にしたもの。
// 終わったセッション (SIGKILL / OOM で hook が走らなかったものを含む) の 2 つのディレクトリを消す:
//   <root>/<encoded-cwd>/<uuid>/   harness のもの (scratchpad/, tasks/, ...)
//   <root>/tmp/<uuid>/             Bash tool の TMPDIR (session-tmpdir が向ける)
// Linux の /tmp は tmpfs で、残したものは再起動までメモリに居座る (3 日で 6.9 GB 増え cgroup の 32 GB に当たった)。
//
// セッションが動いているとは、~/.claude/sessions/<pid>.json がそれを名指し、その pid が同じ起動時刻 (/proc/<pid>/stat の 22 番目)
// で生きていること (pid は一巡するので起動時刻まで見る)。json をまだ書いていない起動直後のために、中のどれかが 30 分以内に
// 変わったディレクトリも残す。動いているセッションを死んだと誤ると、その TMPDIR が消えて mktemp が ENOENT で落ちるので、
// /proc や registry が読めないとき、registry が誰も名指さないのに claude が動いているとき (registry が動いた・形が変わった) は、
// 当て推量をせず exit 2 で止める。uuid の名前のディレクトリだけを対象にし、harness が root の下に置く他のものには触らない。
// root は SESSION_TMP_GC_ROOT か <CLAUDE_CODE_TMPDIR → TMPDIR → /tmp>/claude-<uid>、registry は SESSION_TMP_GC_SESSIONS か
// ~/.claude/sessions、/proc は SESSION_TMP_GC_PROC (テストが両方を偽物にできるように。片方だけでは本物を消しうる)。
// --session (1 セッションを空にする) は ta-session-done から呼ぶ bin の側の役目で、ここには持たない。
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, writeSync, type Dirent } from "node:fs";
import { posix } from "node:path";
import type { Ctx } from "../../../core/io.ts";
import { homeOf } from "../../../core/proc.ts";
import { currentUid } from "../../../core/uid.ts";
import { isLowerUuid } from "../../../core/session-id.ts";
import { pyTruthy } from "../../../core/text.ts";

type Env = Ctx["env"];

const TMP_PARENT = "tmp";
/** これより新しく変わったディレクトリは残す (分) */
const MIN_IDLE_MIN = 30;

// 出力は log のファイルに向いている。消した直後に 1 行ずつ確実に書く (読む側は行を見たら消えたと分かる)
const out = (s: string) => void writeSync(1, s);
const err = (s: string) => void writeSync(2, s);

function scan(path: string): Dirent[] {
  try {
    return readdirSync(path, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** python の str() に寄せる (procStart は数か文字列) */
function pyStr(v: unknown): string {
  if (typeof v === "string") return v;
  if (typeof v === "number") return String(v);
  if (v === true) return "True";
  if (v === false) return "False";
  return String(v);
}

class Gc {
  constructor(
    readonly root: string,
    readonly sessions: string,
    readonly proc: string,
  ) {}

  *sessionDirs(): Generator<[string, string, "tmp" | "harness"]> {
    for (const parent of scan(this.root)) {
      if (!parent.isDirectory()) continue;
      let kind: "tmp" | "harness";
      if (parent.name === TMP_PARENT) kind = "tmp";
      else if (parent.name.startsWith("-")) kind = "harness";
      else continue;
      const pp = `${this.root}/${parent.name}`;
      for (const sess of scan(pp)) {
        if (isLowerUuid(sess.name) && sess.isDirectory()) yield [sess.name, `${pp}/${sess.name}`, kind];
      }
    }
  }

  procStart(pid: string): string | undefined {
    try {
      const stat = readFileSync(`${this.proc}/${pid}/stat`, "utf8");
      const i = stat.lastIndexOf(") ");
      if (i < 0) return undefined;
      return stat.slice(i + 2).split(/\s+/).filter(Boolean)[19];
    } catch {
      return undefined;
    }
  }

  /** 動いているセッションの id。registry のどこかが読めなければ undefined (読めない 1 件が動いているかもしれない) */
  liveSessions(): Set<string> | undefined {
    let entries: Dirent[];
    try {
      entries = readdirSync(this.sessions, { withFileTypes: true });
    } catch {
      return undefined;
    }
    const live = new Set<string>();
    for (const ent of entries) {
      if (!ent.name.endsWith(".json")) continue;
      let d: unknown;
      try {
        d = JSON.parse(readFileSync(`${this.sessions}/${ent.name}`, "utf8"));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
        return undefined;
      }
      if (d === null || typeof d !== "object" || Array.isArray(d)) return undefined;
      const o = d as Record<string, unknown>;
      const sid = o.sessionId;
      const pid = o.pid;
      const start = o.procStart;
      if (!(pyTruthy(sid) && pyTruthy(pid) && pyTruthy(start))) return undefined;
      const now = this.procStart(pyStr(pid));
      if (now === undefined && existsSync(`${this.proc}/${pyStr(pid)}`)) return undefined;
      if (now === pyStr(start)) live.add(pyStr(sid));
    }
    return live;
  }

  claudeRunning(): boolean {
    for (const ent of scan(this.proc)) {
      if (!/^\d+$/.test(ent.name)) continue;
      try {
        if (readFileSync(`${this.proc}/${ent.name}/comm`, "utf8").trim() === "claude") return true;
      } catch {
        // 消えた / 読めない
      }
    }
    return false;
  }
}

/** 木の中で一番新しい mtime (秒)。symlink は辿らない */
function newestMtime(path: string): number {
  let newest = lstatSync(path).mtimeMs / 1000;
  const walk = (dir: string) => {
    let names: Dirent[];
    try {
      names = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of names) {
      const p = `${dir}/${e.name}`;
      try {
        newest = Math.max(newest, lstatSync(p).mtimeMs / 1000);
      } catch {
        continue;
      }
      if (e.isDirectory()) walk(p);
    }
  };
  walk(path);
  return newest;
}

/** 消す。残ったものがあれば false */
function remove(path: string): boolean {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch (e) {
    err(`session-tmp-gc: ${path}: ${(e as Error).message}\n`);
    return false;
  }
  return true;
}

/** 掃いて終了コードを返す (0 = 全部消せた、1 = 消し残し、2 = 生死を見分けられないので止めた) */
export function sweepMain(env: Env): number {
  const base = env.CLAUDE_CODE_TMPDIR || env.TMPDIR || "/tmp";
  const uid = currentUid();
  if (!env.SESSION_TMP_GC_ROOT && uid === undefined) {
    // uid が取れないと claude-<uid> を決められない。0 (root の置き場) を当て推量して掃かない
    err("session-tmp-gc: cannot tell the uid (set SESSION_TMP_GC_ROOT), not guessing\n");
    return 2;
  }
  const root = env.SESSION_TMP_GC_ROOT || posix.join(posix.normalize(base), `claude-${uid}`);
  const sessions = env.SESSION_TMP_GC_SESSIONS ?? posix.join(homeOf(env), ".claude", "sessions");
  const proc = env.SESSION_TMP_GC_PROC ?? "/proc";
  if (!root.startsWith("/")) {
    err(
      `session-tmp-gc: root ${root} is not an absolute path (set an absolute CLAUDE_CODE_TMPDIR / TMPDIR, or SESSION_TMP_GC_ROOT), not guessing\n`,
    );
    return 2;
  }
  const gc = new Gc(root, sessions, proc);
  if (!existsSync(`${proc}/self/stat`)) {
    err("session-tmp-gc: no /proc, cannot tell live sessions from dead ones\n");
    return 2;
  }
  const live = gc.liveSessions();
  if (live === undefined) {
    err(`session-tmp-gc: cannot read ${sessions}, cannot tell live sessions from dead ones\n`);
    return 2;
  }
  if (live.size === 0 && gc.claudeRunning()) {
    err(`session-tmp-gc: ${sessions} names no running session but claude is running\n`);
    return 2;
  }
  const cutoff = Date.now() / 1000 - MIN_IDLE_MIN * 60;
  let n = 0;
  let ok = true;
  for (const [uuid, path] of gc.sessionDirs()) {
    if (live.has(uuid)) continue;
    try {
      if (newestMtime(path) > cutoff) continue;
    } catch {
      continue;
    }
    // 消す直前にもう一度見る: この sweep の間に別のセッションが起動 (や resume) したかもしれない。
    // その hook は先に自分のディレクトリに触り、json が registry に載る
    const fresh = gc.liveSessions();
    let touched: boolean;
    try {
      touched = lstatSync(path).mtimeMs / 1000 > cutoff;
    } catch {
      continue;
    }
    if (fresh === undefined || fresh.has(uuid) || touched) continue;
    // 親 (<encoded-cwd> と tmp) は残す: 今起動するセッションがその下に mkdir しようとしているかもしれない
    const removed = remove(path);
    ok = removed && ok;
    if (removed) n += 1;
    out(`${removed ? "remove" : "failed to remove"} ${path}\n`);
  }
  if (n > 0) out(`removed: ${n} session dir(s), ${live.size} live session(s) spared\n`);
  return ok ? 0 : 1;
}
