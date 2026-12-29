// 非同期キャッシュ (shell 版の bg_cached / bg_cached_kept)。
//
// 外の道具の結果をキャッシュし、期限切れなら裏で取り直す。描画は常にキャッシュを読むだけでブロックしない
// (Claude Code は実行中に次の更新が来ると in-flight の描画を打ち切るので、同期で重い道具を叩くと作業中に更新が届かない)。
// 新しい値が出るのは次の描画から。
//
// 更新権は mkdir のロックで 1 本に絞り、取り残されたロック (120 秒) は rename で 1 本だけが奪う。所有者は token で記録し、
// 書き戻しと解放は token が一致するときだけ行う (奪われた古い取得が新しい結果を上書きしたり、新しい所有者のロックを開けたりしない)。
// ロックは描画 (親) が同期で取り、取得と書き戻しは裏のプロセス (jobs.ts) が行う。裏のプロセスは描画 1 回につき 1 本にまとめる
// (shell 版は取得ごとに subshell を fork していた。Bun では起動が重いので、要る取得を 1 本の子に渡す)。
//
// kept は値の写しを再起動で消えない場所 (CLAUDE_STATUSLINE_KEEP_DIR) にも持つ。キャッシュが無いときは写しから古い mtime で戻す。
import { closeSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync, copyFileSync } from "node:fs";
import { basename } from "node:path";
import { isDir, isFile } from "../../../core/fsx.ts";
import type { Env } from "./proc.ts";
import { stripNl } from "./sh.ts";

/**
 * { f: "cmd" } で裏に走らせてよい道具 (描画が積む *-refresh だけ)。裏の子の入口 (`statusline __bg <json>`) は argv の
 * JSON をそのまま読むので、ここに無いものは走らせない (入口を叩けば何でも走る、という形にしない)。
 * 描画で { f: "cmd" } を足すときはここにも足す
 */
export const REFRESH_COMMANDS = [
  "claude-usage-refresh",
  "ai-quota-refresh",
  "devin-usage-refresh",
  "sakura-cost-refresh",
  "jev-credits-refresh",
  "paperspace-status-refresh",
  "paperspace-usage-refresh",
] as const;
export type RefreshCommand = (typeof REFRESH_COMMANDS)[number];

/** argv が REFRESH_COMMANDS の 1 つだけ (引数なし) か */
export function isRefreshArgv(argv: unknown): argv is [RefreshCommand] {
  return Array.isArray(argv) && argv.length === 1 && (REFRESH_COMMANDS as readonly unknown[]).includes(argv[0]);
}

/** 取得の中身。裏のプロセスで名前から実体を選ぶ (関数は渡せないので JSON にできる形で持つ) */
export type Fetch =
  | { f: "cmd"; argv: [RefreshCommand] }
  | { f: "auth-email" }
  | { f: "plan-name"; cfg: string }
  | { f: "pr-meta"; slug: string; branch: string }
  | { f: "ci-state"; pr: string; slug: string }
  | { f: "channels"; dir: string; sid: string; pid: number }
  | { f: "cr-usage"; dir: string }
  | { f: "rc-state"; sid: string }
  | { f: "pss"; pid: string }
  | { f: "cc-status" };

export type CachedJob = {
  kind: "cached";
  cache: string;
  lock: string;
  token: string;
  /** 写しの置き場 (kept のときだけ) */
  keep?: string;
  fetch: Fetch;
};

/** docker の稼働コンテナ数 (bg_cached を通さない独自の更新) */
export type DockerJob = {
  kind: "docker";
  cache: string;
};

/** herdr の sidebar の row_* を送る (旧 rail_* を消してから)。どちらかが失敗したら差分キャッシュを消す */
export type RailJob = {
  kind: "rail";
  clear: string[];
  rows: string[];
  metaCache: string;
};

/** rc がつながるまで待って sidebar の rc の枠を書き直す */
export type SettleJob = {
  kind: "settle";
  sid: string;
  flagsFile: string;
  tries: number;
  sleepSec: number;
};

export type Job = CachedJob | DockerJob | RailJob | SettleJob;

/** 更新時刻 (epoch 秒)。読めなければ fallback */
export function fileMtime(path: string, fallback: number): number {
  try {
    return Math.floor(statSync(path).mtimeMs / 1000);
  } catch {
    return fallback;
  }
}

/** 読めなければ undefined */
export function readFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

const LOCK_STALE = 120;

/** 更新権を取る (bg_cached_lock)。取れたら true */
export function takeLock(lock: string, now: number, token: string): boolean {
  try {
    mkdirSync(lock);
  } catch {
    if (isDir(lock)) {
      const age = now - fileMtime(lock, now);
      if (age < LOCK_STALE) return false;
      // 取り残されたロック。rename で 1 本だけが奪う (rmdir + mkdir だと他の描画が作った新しいロックを消しうる)
      const mine = `${lock}.stale.${process.pid}`;
      try {
        renameSync(lock, mine);
      } catch {
        return false;
      }
      rmSync(`${mine}/owner`, { force: true });
      try {
        rmdirSync(mine);
      } catch {
        // 中身が残っていれば置いておく
      }
    } else {
      // 旧実装 (touch) が残したファイル。放置すると mkdir が永久に失敗する
      try {
        lstatSync(lock);
        unlinkSync(lock);
      } catch {
        // 無い (mkdir の失敗は別の理由)
      }
    }
    try {
      mkdirSync(lock);
    } catch {
      return false;
    }
  }
  try {
    writeFileSync(`${lock}/owner`, token);
    return true;
  } catch {
    return false;
  }
}

/** まだ自分が所有者か (bg_cached_owned) */
export function owned(lock: string, token: string): boolean {
  const s = readFile(`${lock}/owner`);
  if (s === undefined) return false;
  const nl = s.indexOf("\n");
  return (nl < 0 ? s : s.slice(0, nl)) === token;
}

export function releaseLock(lock: string): void {
  rmSync(`${lock}/owner`, { force: true });
  try {
    rmdirSync(lock);
  } catch {
    // 他の所有者のもの / もう無い
  }
}

/** 空のファイルを作るか mtime を今にする (touch) */
export function touch(path: string): void {
  try {
    closeSync(openSync(path, "a"));
    const now = new Date();
    utimesSync(path, now, now);
  } catch {
    // 書けなくても描画は止めない
  }
}

/** 描画 1 回ぶんの文脈 (時刻と、裏に渡す仕事の溜め) */
export type CacheCtx = {
  readonly now: number;
  readonly env: Env;
  readonly jobs: Job[];
};

/**
 * キャッシュを読み、古ければ裏の取得を予約する (bg_cached)。返すのは今のキャッシュの中身 (末尾の改行を落とす)。無ければ ""
 */
export function bgCached(ctx: CacheCtx, cache: string, ttl: number, fetch: Fetch, kept = false): string {
  const now = ctx.now;
  let keep: string | undefined;
  if (kept) {
    const dir = ctx.env.CLAUDE_STATUSLINE_KEEP_DIR || `${ctx.env.HOME ?? ""}/.cache/claude-statusline`;
    keep = `${dir}/${basename(cache)}`;
  }
  const token = `${process.pid}.${now}.${Math.floor(Math.random() * 32768)}`;
  // 写しは古い mtime で戻す (更新が成功するか失敗して touch されるまで、どの描画でも取り直しに行く)。
  // link は置き先があれば失敗するので、並走する描画が先に書いた新しい値を古い写しで上書きしない
  if (keep !== undefined && !isFile(cache)) {
    const seed = `${cache}.seed.${process.pid}`;
    try {
      copyFileSync(keep, seed);
      try {
        // touch -t 200001010000 (地方時)
        const old = new Date(2000, 0, 1, 0, 0, 0);
        utimesSync(seed, old, old);
        linkSync(seed, cache);
      } catch {
        // 先に誰かが置いた
      }
      rmSync(seed, { force: true });
    } catch {
      // 写しが無い
    }
  }
  const age = isFile(cache) ? now - fileMtime(cache, now) : 999999;
  const lock = `${cache}.lock`;
  if (age >= ttl && takeLock(lock, now, token)) {
    ctx.jobs.push({ kind: "cached", cache, lock, token, fetch, ...(keep !== undefined ? { keep } : {}) });
  }
  if (!isFile(cache)) return "";
  return stripNl(readFile(cache) ?? "");
}
