// 祖先のプロセスを辿る。hook がどの道具 (claude / devin) から、どんな起動 (`devin -p` など) で呼ばれたかを、
// env ではなくプロセスの親子で見るためのもの。env は子に継がれて別の道具の hook に漏れるので、見分けには使わない。
// Linux は /proc、/proc の無い macOS は ps で引く。
import { readFileSync, existsSync } from "node:fs";

type Env = Readonly<Record<string, string | undefined>>;

export type ProcInfo = {
  /** 実行ファイルの短い名前 (/proc/<pid>/stat の comm。ps では comm の basename) */
  readonly comm: string;
  readonly ppid: number;
  /**
   * 起動時刻。pid の再利用で別のプロセスを同じものと見ないための印。
   * Linux は /proc/<pid>/stat の starttime (boot からの clock tick)、macOS は ps の lstart (UTC・C ロケール) を _ で繋いだもの
   */
  readonly starttime: string;
};

/** /proc があるか (Linux) */
export function hasProcFs(): boolean {
  return existsSync("/proc") && existsSync("/proc/self");
}

/** 1 つのプロセスの comm / ppid / starttime。読めなければ undefined */
export function procInfo(pid: number, env: Env = process.env): ProcInfo | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "latin1");
    const open = stat.indexOf("(");
    const close = stat.lastIndexOf(")");
    if (open < 0 || close < open) return undefined;
    const comm = Buffer.from(stat.slice(open + 1, close), "latin1").toString("utf8");
    const rest = stat.slice(close + 2).split(/\s+/);
    const ppid = Number(rest[1]);
    const starttime = rest[19];
    if (!Number.isInteger(ppid) || starttime === undefined) return undefined;
    return { comm, ppid, starttime };
  } catch {
    // /proc が無い (macOS) か、そのプロセスがもう無い
  }
  if (hasProcFs()) return undefined;
  return psInfo(pid, env);
}

/** /proc の無い機械で ps から引く。lstart はロケールとタイムゾーンで変わるので、書く側と読む側で揃えて固定する */
function psInfo(pid: number, env: Env): ProcInfo | undefined {
  let out: string;
  try {
    const spawnEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) if (v !== undefined) spawnEnv[k] = v;
    const r = Bun.spawnSync(["ps", "-o", "ppid=,lstart=,comm=", "-p", String(pid)], {
      env: { ...spawnEnv, LC_ALL: "C", TZ: "UTC" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 5000,
    });
    out = r.stdout.toString();
  } catch {
    return undefined;
  }
  // ppid、lstart の 5 語 (Thu Nov 15 14:22:48 2026)、comm (空白を含みうるので残り全部)
  const words = out.trim().split(/\s+/);
  if (words.length < 7 || !/^\d+$/.test(words[0] ?? "")) return undefined;
  const comm = out.trim().split(/\s+/).slice(6).join(" ");
  const base = comm.split("/").pop() ?? comm;
  return { comm: base, ppid: Number(words[0]), starttime: words.slice(1, 6).join("_") };
}

/**
 * 親から辿って、comm が name の一番近い祖先。無い・辿れなければ undefined。
 * 辿るのは 64 段まで (循環や深すぎる木で止まらないように)
 */
export function nearestAncestor(
  name: string,
  startPid: number = process.ppid,
  env: Env = process.env,
): { readonly pid: number; readonly info: ProcInfo } | undefined {
  let pid = startPid;
  for (let i = 0; i < 64; i++) {
    if (pid <= 1) return undefined;
    const info = procInfo(pid, env);
    if (info === undefined) return undefined;
    if (info.comm === name) return { pid, info };
    pid = info.ppid;
  }
  return undefined;
}

function psField(pid: number, field: string): string {
  try {
    const r = Bun.spawnSync(["ps", "-o", `${field}=`, "-p", String(pid)], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 2000,
    });
    return new TextDecoder("utf-8", { fatal: false }).decode(r.stdout);
  } catch {
    return "";
  }
}

/**
 * プロセスの argv。/proc/<pid>/cmdline (空の要素は落とす) が読めなければ ps の args を空白で分けたもの。
 * 読めなければ空の配列
 */
export function argvOf(pid: number): string[] {
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`);
    if (raw.length > 0) {
      return new TextDecoder("utf-8", { fatal: false })
        .decode(raw)
        .split("\0")
        .filter((a) => a !== "");
    }
  } catch {
    // /proc が無い・もう居ない
  }
  const out = psField(pid, "args").trim();
  return out === "" ? [] : out.split(/\s+/);
}

/** プロセスの comm。/proc/<pid>/comm が読めなければ ps の comm。読めなければ空 */
export function commOf(pid: number): string {
  try {
    return new TextDecoder("utf-8", { fatal: false }).decode(readFileSync(`/proc/${pid}/comm`)).trim();
  } catch {
    // /proc が無い・もう居ない
  }
  return psField(pid, "comm").trim();
}

/** 親の pid。/proc/<pid>/stat が読めなければ ps の ppid。読めなければ 0 */
export function ppidOf(pid: number): number {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "latin1");
    const n = Number(stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[1]);
    if (Number.isInteger(n)) return n;
  } catch {
    // /proc が無い・もう居ない
  }
  const out = psField(pid, "ppid").trim();
  return /^\d+$/.test(out) ? Number(out) : 0;
}
