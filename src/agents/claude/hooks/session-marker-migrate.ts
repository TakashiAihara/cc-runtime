// SessionStart (settings.json から切り離して呼ぶ): 旧形式の session marker (~/.claude/sessions/<id>/<name> の空ファイル) を ccx に写す。
//
//   done       -> ccx session mark archived        (ta-session-done)
//   pinned     -> ccx session meta set pinned       (ta-session-pin)
//   retro-fork -> ccx session meta set retro-fork=<中身> (precompact-retro-fork)
//   delete / editing-claude-config / retro -> 廃止した機能の印なので、写さず消す (log は dropped)
//
// 移行を pull 直後の 1 回にしないのは、pull したホストでも pull 前の bin が走り続け、旧形式を書きうるから。
// 写せたか写す必要の無かった旧ファイルを消すので、2 回目以降は 0 件で終わる。
// REMOVE WHEN: 全ホストで log に migrated / dropped / skipped が出なくなったら (旧 bin が残っていない)。
import { appendFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDir, isFile } from "../../../core/fsx.ts";
import type { Handler } from "../../../core/io.ts";
import { homeOf } from "../../../core/proc.ts";
import { runCmdSync, which } from "../../../core/run-cmd.ts";
import { utcStamp } from "../../../core/shell-env.ts";

const OLD_NAMES = new Set(["done", "pinned", "delete", "retro-fork", "editing-claude-config", "retro"]);
// 2026-09-27 以前の移行で ccx の meta に写し済みの、廃止した印。読む側が無くなったので消す
const STALE_KEYS = new Set(["delete-on-end", "editing-claude-config", "retro"]);
// 意味を失った印は写さず消す (log では migrated と分ける)
const DROP_NAMES = new Set(["delete", "editing-claude-config", "retro"]);

/** find <dir> -mindepth 1 -maxdepth 1 の名前 (symlink は辿らない。読めなければ空) */
function entries(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
const isRealDir = (p: string): boolean => {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
};
const isRealFile = (p: string): boolean => {
  try {
    return lstatSync(p).isFile();
  } catch {
    return false;
  }
};

/** `find S -mindepth 2 -maxdepth 2 -type f -name <旧形式の名前>` */
function findOld(S: string): string[] {
  const out: string[] = [];
  for (const id of entries(S)) {
    const d = join(S, id);
    if (!isRealDir(d)) continue;
    for (const name of entries(d)) if (OLD_NAMES.has(name) && isRealFile(join(d, name))) out.push(join(d, name));
  }
  return out;
}

/** `find S -mindepth 3 -maxdepth 3 -type f -path '*\/meta/*' -name <廃止した key>` */
function findStale(S: string): string[] {
  const out: string[] = [];
  for (const a of entries(S)) {
    const da = join(S, a);
    if (!isRealDir(da)) continue;
    for (const b of entries(da)) {
      const db = join(da, b);
      if (!isRealDir(db)) continue;
      for (const name of entries(db)) {
        const f = join(db, name);
        if (STALE_KEYS.has(name) && f.includes("/meta/") && isRealFile(f)) out.push(f);
      }
    }
  }
  return out;
}

export const sessionMarkerMigrate: Handler = async (ctx) => {
  const env = ctx.env;
  const home = homeOf(env);
  const S = join(home, ".claude", "sessions");
  const LOG = join(home, ".claude", "session-marker-migrate.log");
  if (!isDir(S)) return 0;
  const log = (line: string): void => {
    try {
      appendFileSync(LOG, `${line}\n`);
    } catch {
      // log を書けなくても移行は止めない
    }
  };

  const olds = findOld(S);
  const stale = findStale(S);
  if (olds.length + stale.length === 0) return 0;

  // ccx が無いと写せず、旧ファイルは読む側 (reaper の pinned 等) から見えないまま残る。黙って抜けない
  if (which("ccx", env) === undefined) {
    log(`${utcStamp()}\tskipped\tccx not on PATH (${olds.length + stale.length} old markers left)`);
    return 0;
  }

  // 並列に起動したセッションが同じ印を同時に回さないためのロック (mkdir)。置き場と 30 分で取り直す規則は shell 版と同じにし、
  // 移行期に shell 版と Bun 版が同じホストで走っても取り合える。
  // run は MAX_SEC (既定 10 分、上限 20 分) で打ち切り、残りは次の SessionStart に回す。30 分を超えたロックは落ちた run の残骸
  const LOCK = join(home, ".claude", ".marker-migrate.lock");
  if (!tryMkdir(LOCK)) {
    let old = false;
    try {
      old = Date.now() - lstatSync(LOCK).mtimeMs > 30 * 60_000;
    } catch {
      // 消えた
    }
    if (!old) return 0;
    rmSync(LOCK, { recursive: true, force: true });
    if (!tryMkdir(LOCK)) return 0;
  }
  const unlock = () => rmSync(LOCK, { recursive: true, force: true });
  // TERM などで止められてもロックを残さない (shell の trap ... EXIT)
  const onSignal = (sig: NodeJS.Signals) => {
    unlock();
    process.exit(sig === "SIGINT" ? 130 : 143);
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  process.once("SIGHUP", onSignal);
  try {
    migrate(env, olds, stale, log);
  } finally {
    unlock();
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    process.off("SIGHUP", onSignal);
  }
  return 0;
};

function tryMkdir(p: string): boolean {
  try {
    mkdirSync(p);
    return true;
  } catch {
    return false;
  }
}

function migrate(env: Readonly<Record<string, string | undefined>>, olds: string[], stale: string[], log: (l: string) => void): void {
  const started = Date.now();
  let maxSec = env.MARKER_MIGRATE_MAX_SEC ?? "600";
  if (!/^[0-9]+$/.test(maxSec)) maxSec = "600";
  const MAX_SEC = Math.min(Number(maxSec), 1200);
  const seconds = () => Math.floor((Date.now() - started) / 1000);
  const stopped = () => log(`${utcStamp()}\tstopped\t${seconds()} s elapsed, rest left for the next start`);
  const LOG = join(homeOf(env), ".claude", "session-marker-migrate.log");
  // ccx の stdout は捨て、stderr は log に足す (shell の `> /dev/null 2>> "$LOG"`)
  const ccx = (...args: string[]) => runCmdSync(["ccx", ...args], { env, stdout: "ignore", stderr: { appendTo: LOG } }).code === 0;

  // shell は `while read ... <<< "$olds"` で回していて、0 件でも空の 1 行を 1 回読む (上限 0 なら stopped を 1 行書く)。同じにする
  for (const f of olds.length > 0 ? olds : [""]) {
    if (seconds() >= MAX_SEC) {
      stopped();
      break;
    }
    if (!isFile(f)) continue;
    const id = basename(dirname(f));
    const name = basename(f);
    let keep = !DROP_NAMES.has(name);
    // retro-fork は中身が値。空で残る経路 (旧 hook の書きかけを読んだ / 書き込みが落ちた) の印は写さず消す
    let v = "";
    if (name === "retro-fork") {
      v = firstLine(f);
      if (v === "") keep = false;
    }
    const result = keep ? "migrated" : "dropped";
    let ok = true;
    if (name === "done") ok = ccx("session", "mark", "archived", id);
    else if (name === "pinned") ok = ccx("session", "meta", "set", "pinned", id);
    else if (name === "retro-fork" && keep) ok = ccx("session", "meta", "set", `retro-fork=${v}`, id);
    if (ok && rmF(f)) log(`${utcStamp()}\t${result}\t${f}`);
    else log(`${utcStamp()}\tfailed\t${f}`);
  }

  // 廃止した印の掃除は pinned / archived の移行 (reaper が読む) より後に回す。ここで時間切れになっても前を止めない
  for (const f of stale) {
    if (!isFile(f)) continue;
    if (seconds() >= MAX_SEC) {
      stopped();
      return;
    }
    const id = basename(dirname(dirname(f)));
    if (ccx("session", "meta", "unset", basename(f), id)) log(`${utcStamp()}\tdropped\t${f}`);
    else log(`${utcStamp()}\tfailed\t${f}`);
  }
}

/** `head -1 f` を $(...) で受けた値 (読めなければ空) */
function firstLine(f: string): string {
  try {
    return (readFileSync(f, "utf8").split("\n")[0] ?? "").replace(/\n+$/, "");
  } catch {
    return "";
  }
}

/** `rm -f f` */
function rmF(f: string): boolean {
  try {
    unlinkSync(f);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT";
  }
}
