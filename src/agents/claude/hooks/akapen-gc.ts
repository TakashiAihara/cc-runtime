// SessionEnd から呼ぶ akapen の後片付け。claude-config の bin/akapen-gc (Python) を移したもの。
// shell 版の SessionEnd.sh は repo の bin/akapen-gc を隣の script として探して走らせていた。cc-runtime は claude-config の外に
// 1 本で置くので repo の bin を相対で辿れず、hook の PATH にも bin/ は無い (/bin/sh は ~/.zshrc を読まない)。それでここに移した。
// akapen-gc を呼ぶのは SessionEnd だけ (bin/akapen-gc の docstring) なので、外から呼ぶ口は作らない。
//
// 終わったセッションが起こした akapen / akapen-wait-comment のプロセスを止め、そのセッションが akapen serve に登録した文書を外す。
// 持ち主は /proc/<pid>/environ の CLAUDE_CODE_SESSION_ID で見る (cmdline や port では照合しない。pkill -f が呼び手ごと殺した)。
// 「誰のものでもないものを全部掃く」mode は作らない (最初の版のテストが本物の /proc に走り、ホストの akapen を全部止めた)。
//
// 「このセッションを background に回す」は新しい session id の子を fork してから親を終える。子は親の akapen と文書を使い続けるので、
// 同じ cwd で直前 (FORK_WINDOW_S 秒以内) に interactiveLineage の job ができていたら、プロセスも文書も残す。
//
// 出力は bin/akapen-gc と同じ文言。stdout はファイルに向くと Python が溜めて最後に書くので、stderr の行が先に出る。その順も保つ。
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { basename, join } from "node:path";
import { isDir } from "../../../core/fsx.ts";
import { homeOf } from "../../../core/proc.ts";
import { pyFloat, pyTruthy } from "../../../core/text.ts";

type Env = Readonly<Record<string, string | undefined>>;

const FORK_WINDOW_S = 300;
const TERM_WAIT_S = 3.0;
const TARGET_NAMES = new Set(["akapen", "akapen-wait-comment"]);

type Target = {
  pid: number;
  sid: string | undefined;
  cwd: string | undefined;
  argv: string[];
};

/** 出力の向き先。out は最後にまとめて、err はその場で書く */
export type GcOutput = {
  out(line: string): void;
  err(line: string): void;
};

const decodeReplace = (b: Uint8Array) => new TextDecoder("utf-8").decode(b);

function readBytes(path: string): Uint8Array | undefined {
  try {
    return readFileSync(path);
  } catch {
    return undefined;
  }
}

/** Python の format(x, "g") */
function pyFormatG(x: number): string {
  if (!Number.isFinite(x)) return Number.isNaN(x) ? "nan" : x > 0 ? "inf" : "-inf";
  if (x === 0) return Object.is(x, -0) ? "-0" : "0";
  const exp = Math.floor(Math.log10(Math.abs(Number(x.toPrecision(6)))));
  if (exp < -4 || exp >= 6) {
    const [m, e] = x.toExponential(5).split("e") as [string, string];
    const mant = m.includes(".") ? m.replace(/0+$/, "").replace(/\.$/, "") : m;
    const n = Number(e);
    return `${mant}e${n < 0 ? "-" : "+"}${String(Math.abs(n)).padStart(2, "0")}`;
  }
  const fixed = x.toFixed(Math.max(0, 5 - exp));
  return fixed.includes(".") ? fixed.replace(/0+$/, "").replace(/\.$/, "") : fixed;
}

/** Python の str.splitlines() */
function splitlines(s: string): string[] {
  if (s === "") return [];
  const parts = s.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/);
  if (/(?:\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029])$/.test(s)) parts.pop();
  return parts;
}

/** Python の文字 (code point) 単位の先頭 n 文字 */
const headChars = (s: string, n: number) => [...s].slice(0, n).join("");

/** f-string に入れたときの形 (Python の str) */
function pyStrOf(v: unknown): string {
  if (typeof v === "string") return v;
  if (v === true) return "True";
  if (v === false) return "False";
  if (v === null) return "None";
  if (typeof v === "number" && Number.isInteger(v) && !String(v).includes("e")) return String(v);
  return JSON.stringify(v);
}

/** time.timezone: 標準時の UTC からの差 (秒、西が正)。南半球の夏時間も考えて 1 月と 7 月の大きいほう */
function pyTimezone(): number {
  const y = new Date().getFullYear();
  return Math.max(new Date(y, 0, 1).getTimezoneOffset(), new Date(y, 6, 1).getTimezoneOffset()) * 60;
}

/**
 * time.mktime(time.strptime(s[:19], "%Y-%m-%dT%H:%M:%S")) - time.timezone。
 * createdAt (UTC) を地方時として読んでから標準時の差を戻す、Python 版と同じ計算 (夏時間の間は 1 時間ずれるのも同じ)
 */
function createdEpoch(v: unknown): number | undefined {
  if (typeof v !== "string") return undefined;
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})T(\d{1,2}):(\d{1,2}):(\d{1,2})$/.exec(headChars(v, 19));
  if (!m) return undefined;
  const [Y, Mo, D, H, Mi, S] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  if (Mo < 1 || Mo > 12 || D < 1 || D > 31 || H > 23 || Mi > 59 || S > 61) return undefined;
  // 2 月 30 日のような日付は strptime が弾く
  if (D > new Date(Y, Mo, 0).getDate()) return undefined;
  return new Date(Y, Mo - 1, D, H, Mi, S).getTime() / 1000 - pyTimezone();
}

class GcCrash extends Error {}

function listTargets(proc: string, onlyUnder: string | undefined): Target[] {
  let names: string[];
  try {
    names = readdirSync(proc);
  } catch (e) {
    throw new GcCrash(`cannot list ${proc}: ${(e as Error).message}`);
  }
  const out: Target[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const cmdline = readBytes(join(proc, name, "cmdline"));
    if (!cmdline || cmdline.length === 0) continue;
    const argv = decodeReplace(cmdline)
      .split("\0")
      .filter((a) => a !== "");
    const head = argv.slice(0, 2);
    if (!head.some((a) => TARGET_NAMES.has(basename(a)))) continue;
    if (onlyUnder && !head.some((a) => a.startsWith(`${onlyUnder}/`))) continue;
    // akapen serve は全セッションの文書を持つ。セッションの中から起きたものでも、そのセッションが止めるものではない
    if (head.some((a, i) => basename(a) === "akapen" && argv[i + 1] === "serve")) continue;
    const environ = readBytes(join(proc, name, "environ")) ?? new Uint8Array();
    let sid: string | undefined;
    for (const kv of decodeReplace(environ).split("\0")) {
      if (kv.startsWith("CLAUDE_CODE_SESSION_ID=")) {
        sid = kv.slice("CLAUDE_CODE_SESSION_ID=".length);
        break;
      }
    }
    let cwd: string | undefined;
    try {
      cwd = readlinkSync(join(proc, name, "cwd"));
    } catch {
      cwd = undefined;
    }
    out.push({ pid: Number(name), sid, cwd, argv });
  }
  return out;
}

function recentForkJob(claudeDir: string, cwd: string | undefined): string | undefined {
  const jobs = join(claudeDir, "jobs");
  if (!cwd || !isDir(jobs)) return undefined;
  const now = Date.now() / 1000;
  let entries: string[];
  try {
    entries = readdirSync(jobs);
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    const state = join(jobs, entry, "state.json");
    let d: unknown;
    try {
      d = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(state)));
    } catch {
      continue;
    }
    // d.get は dict でなければ AttributeError。Python 版はそこで落ちる
    if (d === null || typeof d !== "object" || Array.isArray(d)) throw new GcCrash(`${state}: not an object`);
    const o = d as Record<string, unknown>;
    if (!pyTruthy(o.interactiveLineage) || o.cwd !== cwd) continue;
    const created = createdEpoch(o.createdAt);
    if (created === undefined) continue;
    if (now - created <= FORK_WINDOW_S) return pyTruthy(o.daemonShort) ? pyStrOf(o.daemonShort) : entry;
  }
  return undefined;
}

async function stop(proc: string, pids: number[]): Promise<Set<number>> {
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw new GcCrash(`kill ${pid}: ${(e as Error).message}`);
    }
  }
  const deadline = performance.now() + TERM_WAIT_S * 1000;
  let remaining = new Set(pids);
  while (remaining.size > 0 && performance.now() < deadline) {
    remaining = new Set([...remaining].filter((p) => existsSync(join(proc, String(p)))));
    if (remaining.size > 0) await Bun.sleep(100);
  }
  return remaining;
}

function describe(t: Target): string {
  const sid = headChars(t.sid || "-", 8);
  return `pid ${t.pid}  sid ${sid}  cwd ${t.cwd || "-"}  ${headChars(t.argv.join(" "), 120)}`;
}

/** 文書を外す。外せなかった (server が落ちている場合も含む) なら true */
async function removeDocuments(session: string, env: Env, o: GcOutput): Promise<boolean> {
  const cmd = env.AKAPEN_GC_AKAPEN ?? "akapen";
  const waitS = pyFloat(env.AKAPEN_GC_REMOVE_WAIT_S ?? "15") ?? 15;
  const exe = cmd === "" ? null : Bun.which(cmd, { PATH: env.PATH ?? "" });
  if (exe === null) {
    o.out(`akapen-gc: ${cmd} is not on PATH; documents not removed`);
    return false;
  }
  let timedOut = false;
  const p = Bun.spawn([exe, "remove", "--session", session], {
    argv0: cmd,
    env: { ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer =
    Number.isFinite(waitS) && waitS >= 0
      ? setTimeout(() => {
          timedOut = true;
          p.kill("SIGKILL");
        }, waitS * 1000)
      : undefined;
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).bytes(), new Response(p.stderr).bytes()]);
  await p.exited;
  clearTimeout(timer);
  if (timedOut) {
    o.err(`akapen-gc: akapen remove did not finish within ${pyFormatG(waitS)}s`);
    return true;
  }
  for (const line of splitlines(decodeReplace(stdout) + decodeReplace(stderr))) o.out(`akapen remove: ${line}`);
  // signal で終わったら Python の returncode と同じく -signum
  const sc = p.signalCode;
  const rc = p.exitCode ?? -(typeof sc === "number" ? sc : (osConstants.signals[sc ?? "SIGKILL"] ?? 9));
  if (rc !== 0) o.err(`akapen-gc: akapen remove exited ${rc}`);
  return rc !== 0;
}

/** `akapen-gc --session <id> [--cwd <dir>] --yes` を走らせる。exit code を返す */
export async function akapenGc(session: string, cwd: string | undefined, env: Env, o: GcOutput): Promise<number> {
  const home = homeOf(env);
  const claudeDir = env.AKAPEN_GC_CLAUDE_DIR ?? join(home, ".claude");
  // Python の Path("") は "." (空の env も同じに読む)
  const proc = env.AKAPEN_GC_PROC === "" ? "." : (env.AKAPEN_GC_PROC ?? "/proc");
  // テストは自分の一時 dir を渡し、掃く範囲がホストの本物の server に届かないようにする
  const onlyUnder = env.AKAPEN_GC_ONLY_UNDER || undefined;
  try {
    const targets = listTargets(proc, onlyUnder);
    const chosen: Target[] = [];
    const skipped: Array<[Target, string]> = [];
    const job = recentForkJob(claudeDir, cwd);
    for (const t of targets) {
      if (t.sid !== session) continue;
      if (job) skipped.push([t, `forked to job ${job}`]);
      else chosen.push(t);
    }
    for (const [t, why] of skipped) o.out(`skip  ${describe(t)}  (${why})`);
    if (job) o.out(`skip  documents of session ${session}  (forked to job ${job})`);
    for (const t of chosen) o.out(`stop   ${describe(t)}`);
    let left = new Set<number>();
    if (chosen.length > 0) {
      left = await stop(
        proc,
        chosen.map((t) => t.pid),
      );
      for (const pid of [...left].sort((a, b) => a - b)) o.err(`still alive after ${TERM_WAIT_S.toFixed(0)}s: pid ${pid}`);
    }
    const removeFailed = job ? false : await removeDocuments(session, env, o);
    if (chosen.length === 0 && skipped.length === 0) o.out("akapen-gc: no processes to stop");
    return left.size > 0 || removeFailed ? 1 : 0;
  } catch (e) {
    // Python 版は traceback を出して exit 1 で落ちる。中身までは合わせず、落ちたことだけを残す
    o.err(`akapen-gc: ${(e as Error).message}`);
    return 1;
  }
}
