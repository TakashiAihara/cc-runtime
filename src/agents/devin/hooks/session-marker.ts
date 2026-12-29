// Devin の hook → session id の marker。Devin CLI は session id を exec の env に出さない
// (CLAUDE_CODE_SESSION_ID / DEVIN_SESSION_ID は無い) が、hook の payload の session_id には毎回入っている。
// hook のたびに session_id を marker に書き、exec 側の cc-sid などが env 無しで自分の session を引けるようにする。
//
// 置き場は ${XDG_STATE_HOME:-~/.local/state}/devin/session-id/ (agents/devin/paths.ts):
//   pid-<devin の pid>-<starttime>  一番近い祖先の devin プロセスごとに 1 つ。hook も exec も同じ devin の直接の子なので、
//                                   herdr にも cwd にも頼らず、入れ子や herdr の外でも自分の id に当たる。
//                                   starttime は pid の再利用で他人の marker を読まないため
//   pane-<HERDR_PANE_ID>            herdr の pane ごとに 1 つ。同じ pane の入れ子の devin は HERDR_PANE_ID を外して起動する
// cwd で引く marker は同じ dir の並行 session で後勝ちになるので持たない。
//
// 引数で 3 つの形になる (claude-config の bin/devin-session-marker と同じ):
//   (無し)        marker を書く。SessionStart / UserPromptSubmit / Stop / PreToolUse に繋ぐ
//   --read        自分の祖先の devin の pid marker を読んで id を出す (cc-sid が呼ぶ)。無ければ exit 1
//   SessionEnd    marker は書かず、終わった session の scratchpad (/tmp/claude-<uid>/<enc-cwd>/<id>/) を消す。
//                 SessionEnd は devin のプロセスが終わるとき 1 回だけ来る (subagent の終わりでは来ない)。
//                 session-tmp-gc は uuid 名しか掃かないので、Devin の分はここで消す
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Ctx, Handler } from "../../../core/io.ts";
import { parseJson } from "../../../core/payload.ts";
import { hasProcFs, nearestAncestor, procInfo } from "../../../core/process-tree.ts";
import { isDevinSlug } from "../../../core/session-id.ts";
import { currentUid } from "../../../core/uid.ts";
import { sanitize, sessionIdMarkerDir } from "../paths.ts";

type Env = Ctx["env"];

/** 一番近い祖先の devin の pid-<pid>-<starttime>。無ければ undefined */
function devinKey(env: Env): string | undefined {
  const found = nearestAncestor("devin", process.ppid, env);
  if (found === undefined) return undefined;
  return `pid-${found.pid}-${sanitize(found.info.starttime)}`;
}

function readMarker(env: Env, ctx: Ctx): number {
  const key = devinKey(env);
  if (key === undefined) return 1;
  let v: string;
  try {
    v = readFileSync(join(sessionIdMarkerDir(env), key), "utf8").trim();
  } catch {
    return 1;
  }
  if (v === "") return 1;
  ctx.out(`${v}\n`);
  return 0;
}

/** 書きかけを読ませないよう隣に書いて rename する。書けなくても hook は止めない */
function writeMarker(dir: string, name: string, sid: string): void {
  const path = join(dir, name);
  const tmp = `${path}.tmp`;
  try {
    writeFileSync(tmp, `${sid}\n`);
    renameSync(tmp, path);
  } catch {
    // 書けなくてもよい
  }
}

/**
 * 終わった devin の pid marker を消す。生きているかは /proc で pid と starttime を照らす。
 * /proc が無い (macOS) なら消さない。読めなかっただけの生きた devin の marker は消さない
 */
function prune(dir: string, env: Env): void {
  if (!hasProcFs()) return;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const m = /^pid-(\d+)-(\d+)$/.exec(name);
    if (m === null) continue;
    const pid = Number(m[1]);
    let alive = true;
    try {
      lstatSync(`/proc/${pid}`);
    } catch {
      alive = false;
    }
    const info = alive ? procInfo(pid, env) : undefined;
    if (!alive || (info !== undefined && info.starttime !== m[2])) {
      try {
        unlinkSync(join(dir, name));
      } catch {
        // 消せなくてもよい
      }
    }
  }
}

/**
 * scratchpad の root。テストは DEVIN_SESSION_MARKER_TMP_ROOT で一時ディレクトリに向ける。
 * 末尾の / だけを落とす (付いたままだと lstat が symlink の先を見て、root の確かめをすり抜ける)。
 * 途中の .. は字句で畳まない (symlink を挟むと別の dir を指すため)。
 * 最後の要素が . か .. なら root にしない: / に解けうる (uid 0 だと / の直下の <x>/<id> を消せてしまう) うえ、
 * <symlink>/. は lstat が symlink の先を見る。全部 / の形も同じ (Python 版は / にしていた)
 */
export function tmpRoot(env: Env, uid: number | undefined): string | undefined {
  const raw = env.DEVIN_SESSION_MARKER_TMP_ROOT || (uid === undefined ? undefined : `/tmp/claude-${uid}`);
  if (raw === undefined) return undefined;
  const root = raw.replace(/\/+$/, "");
  return root === "" || /(^|\/)\.\.?$/.test(root) ? undefined : root;
}

/**
 * 終わった session の scratchpad を消す。消すのは、各階層を列挙して名前が id と完全に一致したものだけ。
 * id の形の確かめが壊れても * / 絶対パス / .. / 空文字は列挙した名前と一致しないので、root の外や全 session に届かない。
 * symlink は辿らない。root が自分の持ち物でなければ何も消さない (入れ替えを起こせるのを同じ uid に絞るため)。
 * . で始まる名前は飛ばす (scratchpad は cwd を - 始まりの名前にするので、. 始まりの dir は作らない)
 */
function endSession(sid: string, env: Env): void {
  if (!isDevinSlug(sid)) return; // uuid やパスを含む値は Claude の session か壊れた payload なので触らない
  const uid = currentUid();
  if (uid === undefined) return;
  const root = tmpRoot(env, uid);
  if (root === undefined) return;
  let entries: string[];
  try {
    const st = lstatSync(root);
    if (!st.isDirectory() || st.uid !== uid) return;
    entries = readdirSync(root);
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.startsWith(".")) continue;
    const parent = join(root, e);
    let names: string[];
    try {
      if (!lstatSync(parent).isDirectory()) continue; // symlink も飛ばす (lstat は辿らない)
      names = readdirSync(parent);
    } catch {
      continue;
    }
    if (!names.includes(sid)) continue;
    const target = join(parent, sid);
    try {
      // 末尾が symlink なら辿らずに何もしない (python の rmtree と同じ)
      if (!lstatSync(target).isDirectory()) continue;
      rmSync(target, { recursive: true, force: true });
    } catch {
      // 消せなくてもよい
    }
  }
}

export const sessionMarker: Handler = async (ctx) => {
  const env = ctx.env;
  const args = ctx.argv;
  if (args.length === 1 && args[0] === "--read") return readMarker(env, ctx);

  const payload = parseJson(await ctx.stdin());
  const obj = payload !== null && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
  const sid = obj.session_id;
  if (typeof sid !== "string" || sid === "") return 0;

  if (args.length === 1 && args[0] === "SessionEnd") {
    // 消す操作なので payload の event も見る。SessionEnd 以外に誤って繋いでも、動いている session の scratchpad を消さない
    if (obj.hook_event_name === "SessionEnd") endSession(sid, env);
    return 0;
  }

  const pane = env.HERDR_PANE_ID ?? "";
  const key = devinKey(env);
  if (pane === "" && key === undefined) return 0;

  const dir = sessionIdMarkerDir(env);
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    return 0;
  }
  if (key !== undefined) {
    writeMarker(dir, key, sid);
    prune(dir, env);
  }
  if (pane !== "") writeMarker(dir, `pane-${sanitize(pane)}`, sid);
  return 0;
};
