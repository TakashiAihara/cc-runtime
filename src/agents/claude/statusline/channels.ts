// 📡 MCP の channel と、🐘 親の claude プロセスの PSS。どちらも親の claude を /proc で辿る。
//
// channel の成否は起動フラグではなく Claude Code 自身が書く MCP の接続ログで決める (フラグは「渡したもの」でしかない)。
// <cache>/claude-cli-nodejs/<起動 cwd を英数字以外 - にした名前>/mcp-logs-<server>/<起動時刻>.jsonl に行ごとに sessionId が入る。
// そのセッションの最後の接続系の行で出し分ける (shell 版の fetch_channels と同じ):
//   registered / re-registered / gate skip … preserving handler → 名前
//   skipped → フラグで渡したものだけ黄の ⊘名前 / 知らない Channel notifications → 黄の ?名前
//   接続失敗 / 切断 → channel だったと分かるものだけ赤の ✗名前
// ログの置き場が無ければ "?"、このセッションの行が無ければ "-" (bg_cached は空を書き戻さないので「無し」も値で持つ)
import { readdirSync, readFileSync } from "node:fs";
import { isDir } from "../../../core/fsx.ts";
import { C_RED, C_RESET, C_YELLOW_B } from "./colors.ts";
import type { Env } from "./proc.ts";
import { padStartBytes } from "./sh.ts";

/**
 * 親を辿って claude プロセスの pid を返す。STATUSLINE_CLAUDE_PID はテストの差し込み口。
 * 単一バイナリ版は comm が claude、npm 版は node
 */
export function claudePid(env: Env, start: number): string | undefined {
  if (env.STATUSLINE_CLAUDE_PID) return env.STATUSLINE_CLAUDE_PID;
  let p = start;
  for (let n = 1; p > 1 && n <= 32; n++) {
    let comm: string;
    try {
      comm = readFileSync(`/proc/${p}/comm`, "utf8").split("\n")[0] ?? "";
    } catch {
      return undefined;
    }
    if (comm === "claude" || comm === "node") return String(p);
    let next = 0;
    try {
      const m = /^PPid:\s*(\d+)/m.exec(readFileSync(`/proc/${p}/status`, "utf8"));
      next = m ? Number(m[1]) : 0;
    } catch {
      next = 0;
    }
    p = next;
  }
  return undefined;
}

/**
 * 親の claude の起動フラグのうち --dangerously-load-development-channels の server:<名前> を ' 名前 ' の並びで返す。
 * 名前はログのディレクトリ名と同じ規則 (英数字以外を -) にする。STATUSLINE_CLAUDE_CMDLINE はテストの差し込み口
 */
export function channelFlags(env: Env, start: number): string {
  let f = env.STATUSLINE_CLAUDE_CMDLINE ?? "";
  if (f === "") {
    const pid = claudePid(env, start);
    if (pid !== undefined) f = `/proc/${pid}/cmdline`;
  }
  if (f === "") return "";
  let text: string;
  try {
    text = readFileSync(f, "latin1");
  } catch {
    return "";
  }
  // read -d '' は NUL で終わった値だけを読む (最後の NUL の後ろは捨てる)
  const args = text.split("\0");
  args.pop();
  let inFlag = false;
  let out = " ";
  for (const raw of args) {
    const a = Buffer.from(raw, "latin1").toString("utf8");
    if (a === "--dangerously-load-development-channels") inFlag = true;
    else if (a.startsWith("-")) inFlag = false;
    else if (a.startsWith("server:") && inFlag) out += `${encName(a.slice("server:".length))} `;
  }
  return out;
}

/** 英数字以外を - にする (Claude Code のログのディレクトリ名の規則) */
export const encName = (s: string): string => s.replace(/[^A-Za-z0-9]/gu, "-");

const CONNECT_RE =
  /"(debug|error)":"(Successfully connected|Connection failed|claude\.ai proxy connection failed|Channel notifications|Channel gate says skip|[A-Za-z-]+ connection (closed|dropped)|Max reconnection attempts|Sending SIGINT to MCP server process)/;

/** ディレクトリの中の名前 (読めなければ空)。glob と同じくバイト順に並べ、. で始まる名前は除く */
function list(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((n) => !n.startsWith("."))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  } catch {
    return [];
  }
}

/**
 * channel の状態を 1 行にする。limit は新しい起動から何件まで探すか (起動直後の同期取得だけが渡す)
 */
export function fetchChannels(env: Env, dir: string, sid: string, start: number, limit?: number): string {
  let root = "";
  const home = env.HOME ?? "";
  for (const base of [env.XDG_CACHE_HOME || `${home}/.cache`, `${home}/Library/Caches`]) {
    if (isDir(`${base}/claude-cli-nodejs`)) {
      root = `${base}/claude-cli-nodejs`;
      break;
    }
  }
  if (root === "") return "?";
  const d0 = `${root}/${encName(dir)}`;
  const flags = channelFlags(env, start);
  const serverDirs = list(d0).filter((n) => n.startsWith("mcp-logs-") && isDir(`${d0}/${n}`));
  // 1 回の起動の全 server のログは同じ名前 (起動時刻) のファイルに入る。見るのはこのセッションの最新の起動の分だけ
  const names = new Set<string>();
  for (const s of serverDirs) for (const n of list(`${d0}/${s}`)) if (n.endsWith(".jsonl")) names.add(n);
  const sorted = [...names].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)).slice(0, limit ?? 999999);
  const needle = `"sessionId":"${sid}"`;
  const read = (p: string): string | undefined => {
    try {
      return readFileSync(p, "utf8");
    } catch {
      return undefined;
    }
  };
  let latest = "";
  for (const fn of sorted) {
    if (serverDirs.some((s) => read(`${d0}/${s}/${fn}`)?.includes(needle))) {
      latest = fn;
      break;
    }
  }
  if (latest === "") return "-";
  let ok = "";
  const add = (s: string) => {
    ok = ok === "" ? s : `${ok}·${s}`;
  };
  for (const s of serverDirs) {
    const text = read(`${d0}/${s}/${latest}`) ?? "";
    const hit = text.split("\n").filter((l) => l.includes(needle) && CONNECT_RE.test(l));
    // Claude Code 自身が閉じた記録 (SIGINT の後の close / stdio 以外の cleanly な close) は切断に数えない
    const kept: string[] = [];
    let skip = false;
    for (const l of hit.length === 0 ? [""] : hit) {
      if (l.includes("Sending SIGINT to MCP server process")) skip = true;
      if (/Successfully connected|Connection failed/.test(l)) skip = false;
      if (/connection closed after [0-9]+s \(cleanly\)/.test(l) && !/"(STDIO|UNKNOWN) connection closed/.test(l)) continue;
      if (!skip) kept.push(l);
    }
    const lines = kept.join("\n");
    const last = kept[kept.length - 1] ?? "";
    const name = s.slice("mcp-logs-".length);
    if (
      last.includes("Channel notifications registered") ||
      last.includes("Channel notifications re-registered") ||
      /Channel gate says skip.*preserving handler/s.test(last)
    ) {
      add(name);
    } else if (last.includes("Channel notifications skipped")) {
      if (flags.includes(` ${name} `)) add(`${C_YELLOW_B}⊘${name}${C_RESET}`);
    } else if (last.includes("Channel notifications")) {
      add(`${C_YELLOW_B}?${name}${C_RESET}`);
    } else if (/onnection failed|connection closed|connection dropped|Max reconnection attempts/.test(last)) {
      const intended =
        flags.includes(` ${name} `) || lines.includes("Channel notifications registered") || lines.includes("Channel notifications re-registered");
      if (intended) add(`${C_RED}✗${name}${C_RESET}`);
    }
  }
  return ok !== "" ? `📡 ${ok}` : "-";
}

/** claude プロセス自身の PSS を MB (整数) で返す。取れなければ "" */
export function fetchPss(pid: string): string {
  if (pid === "") return "";
  try {
    const m = /^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"));
    if (!m) return "";
    return String(Math.trunc(Number(m[1]) / 1024));
  } catch {
    return "";
  }
}

/** MB を 342M / 1.5G / 12G の形にする。どれも 4 桁に右寄せ */
export function formatPss(mb: number): string {
  const tenths = Math.trunc((mb * 10 + 512) / 1024);
  if (mb < 1000) return padStartBytes(`${mb}M`, 4);
  if (tenths < 100) return padStartBytes(`${Math.trunc(tenths / 10)}.${tenths % 10}G`, 4);
  return padStartBytes(`${Math.trunc((mb + 512) / 1024)}G`, 4);
}
