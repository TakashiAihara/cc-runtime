// herdr の sidebar への metadata の供給。agents の rows が参照する token を pane の metadata として送る。
//
// token は herdr のメモリ上にしか無く再起動で消えるが、描画のたびに走るので次の描画で戻る。値が消えたときは clear する
// (送らないと古い値が残る)。毎描画で送ると herdr への往復が描画回数だけ増えるので、差分キャッシュで変わったときだけ送る。
//
// /tmp に置くもの (hook-scripts/herdr-stopped-token.sh と分け合う):
//   /tmp/claude-herdr-meta-<sid>              statusline の report の差分キャッシュ (statusline だけが使う)
//   /tmp/claude-herdr-slots-<sid>-<pane>      $flags の後ろ 5 枠 (statusline が書き、helper がロックの中で読む)
//   /tmp/claude-herdr-stopped-<sid>-<pane>    helper の差分キャッシュ (helper が書き、statusline は比べるだけ)
//   /tmp/claude-rc-settle-<sid>               rc の後追いを 1 セッション 1 回にする印 (dir)
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
// pane の置き場の名前・差分キャッシュの形 (形式の印 FLAGS_FORMAT を含む)・空き枠・repo の短縮名は hook (herdr-stopped-token /
// herdr-workspace-sid-label) と同じものでないと食い違うので、core/herdr.ts と agents/claude/herdr-paths.ts の 1 つを使う
import { abbreviate, BLANK_SLOT, RAIL_FIXED, RAIL_STALE_TOKENS, ROW_PREFIXES, rowValue } from "../../../core/herdr.ts";
import { homeOf } from "../../../core/proc.ts";
import { flagsCacheText, herdrSlotsFile, herdrStoppedCache } from "../herdr-paths.ts";
import type { CacheCtx } from "./cache.ts";
import { readFile } from "./cache.ts";
import { detach, selfCommand, which, type Env } from "./proc.ts";
import { joinParts, stripNl } from "./sh.ts";
import { isArchived } from "../herdr-paths.ts";
import { readStopped } from "./session-state.ts";

export const herdrMetaFile = (sid: string): string => `/tmp/claude-herdr-meta-${sid}`;
export const rcSettleDir = (sid: string): string => `/tmp/claude-rc-settle-${sid}`;
export const rcCacheFile = (sid: string): string => `/tmp/claude-rc-${sid}`;

/** sidebar の空き (点字の空白 U+2800 を 2 文字)。hook と同じ値を使う */
const SLOT_EMPTY = BLANK_SLOT;

/** rc-status の値を sidebar の 1 枠に直す。"-" は切断 🔌、off は空き、空はまだ取れていない ？ */
export function rcSlot(v: string): string {
  if (v === "-") return "🔌";
  if (v === "off") return SLOT_EMPTY;
  if (v === "") return "？";
  return v;
}

/** herdr-stopped-token の hook を自分で呼び直す argv */
export const stoppedTokenArgv = (sid: string): string[] => [...selfCommand(), "hook", "herdr-stopped-token", sid, "--if-changed"];

export type HerdrValues = {
  pane: string;
  sid: string;
  branch: string;
  prNumber: string;
  prTitle: string;
  ciState: string;
  turnCount: string;
  sessionTime: string;
  sessionDuration: number;
  ctxUsedInt: string;
  cachePart: string;
  snameVal: string;
  roleMark: string;
  ccxRole: string;
  ccxLabel: string;
  labelDisp: string;
  lTask: string;
  knTask: string;
  knBoard: string;
  knTitleTask: string;
  knRef: string;
  projectDir: string;
  currentDir: string;
  agentDown: string;
  pin: string;
  retroInd: string;
  prstate: string;
  rcRaw: string;
  rcCan: boolean;
};

/** HERDR_PANE_ID があり herdr が入っているときだけ呼ぶ */
export function herdrReport(ctx: CacheCtx, v: HerdrValues, isDirFile: (p: string) => boolean): void {
  const env: Env = ctx.env;
  const herdr = which("herdr", env);
  if (herdr === undefined) return;
  const sid = v.sid;
  // 5 枠: ccxdown pin retro prstate rc。どの枠も幅 2 桁。ccx-agent に聞けないときは pin / retro が分からないので ？
  const flagOff = v.agentDown !== "" ? "？" : SLOT_EMPTY;
  const ccxdown = v.agentDown !== "" ? "📡" : SLOT_EMPTY;
  const pin = v.pin !== "" ? v.pin : flagOff;
  let retro: string;
  switch (v.retroInd) {
    case "":
      retro = flagOff;
      break;
    case "📒⏳":
      retro = "📒";
      break;
    case "📒½":
      retro = "📙";
      break;
    case "📒-":
      retro = "📓";
      break;
    default:
      retro = "📕";
  }
  // CI は失敗のときだけ出す (✅ と 🟡 は phase と重なる)
  const ci = v.ciState === "FAILURE" ? "❌" : "";
  const pr = v.prNumber !== "" ? `🔀#${v.prNumber}` : "";
  // turn 数と経過は 1 token。経過から秒を落とす (秒が入ると毎描画で値が変わり差分キャッシュが外れる)
  let turns = "";
  if (v.turnCount !== "") {
    turns = `💬${v.turnCount}`;
    if (v.sessionTime !== "") {
      let short = v.sessionTime.length >= 3 && v.sessionTime.endsWith("s") ? v.sessionTime.slice(0, -3) : v.sessionTime;
      if (short === "") short = v.sessionTime;
      turns += ` ⏱${short}`;
    }
  }
  // agent-sort が文字列で比べるので 0 埋め
  const turnsN = v.turnCount !== "" ? String(Number(v.turnCount)).padStart(6, "0") : "";
  const elapsedN = String(v.sessionDuration < 0 ? 0 : Math.trunc(v.sessionDuration / 60) * 60).padStart(8, "0");
  const ctxTok = v.ctxUsedInt !== "" ? `🫙${v.ctxUsedInt}%` : "";
  let prtitle = "";
  if (v.prNumber !== "") {
    prtitle = `#${v.prNumber}`;
    if (v.prTitle !== "") prtitle += ` ${v.prTitle}`;
  }
  // 1 回の report は 16 token まで (超えると herdr が丸ごと拒む)。ここは 14 個
  const args: string[] = ["--source", "statusline"];
  const kv: [string, string][] = [
    ["pr", pr],
    ["ci", ci],
    ["branch", v.branch],
    ["turns", turns],
    ["ctx", ctxTok],
    ["turns_n", turnsN],
    ["elapsed_n", elapsedN],
    ["prtitle", prtitle],
    ["cache", v.cachePart],
    ["sname", v.snameVal],
    ["suuid", sid],
    ["task", v.knTask],
    ["board", v.knBoard],
    ["label", v.ccxLabel],
  ];
  for (const [k, val] of kv) {
    if (val !== "") args.push("--token", `${k}=${val}`);
    else args.push("--clear-token", k);
  }
  // navigator が pane 行の表示名と検索に使う title。短くて価値の高い語を前に置く (herdr は 80 文字で切る)
  const roleWord = v.roleMark !== "" && !v.roleMark.startsWith("🎭") ? v.ccxRole : "";
  const title = joinParts(v.snameVal, roleWord, v.knRef, pr, v.knTitleTask, v.prTitle);
  if (title !== "") args.push("--title", title);
  else args.push("--clear-title");

  // row_git の repo 名は session を始めた dir (project_dir、無ければ current_dir) の名前。ccx の repodir なら親の名前
  let root = v.projectDir !== "" ? v.projectDir : v.currentDir;
  while (root.length > 1 && root.endsWith("/")) root = root.slice(0, -1);
  let base = root.slice(root.lastIndexOf("/") + 1);
  if (root === "/") base = "/";
  if (root !== "" && isDirFile(`${root}/.git/ccx.json`)) {
    const parent = root.slice(0, root.lastIndexOf("/"));
    base = parent.slice(parent.lastIndexOf("/") + 1);
  }
  const repo = abbreviate(base);

  // 差分キャッシュ。先頭の rail-v4 は送る token の形の版
  const metaNew = [
    "rail-v4",
    pr,
    ci,
    v.branch,
    turns,
    turnsN,
    elapsedN,
    ctxTok,
    prtitle,
    v.snameVal,
    v.lTask,
    v.cachePart,
    title,
    v.ccxLabel,
    repo,
  ].join("|");
  const metaCache = herdrMetaFile(sid);
  if (metaNew !== stripNl(readFile(metaCache) ?? "")) {
    try {
      writeFileSync(metaCache, metaNew);
    } catch {
      // 書けなくても送る
    }
    detach([herdr, "pane", "report-metadata", v.pane, ...args], env);
    // 旧 rows の rail_* を消してから row_* を送る (1 pane 32 token の上限を超えないため。2 つの report を順に送る)
    // 行の名前・行頭・消す rail_* の表は core/herdr.ts の 1 つ (Devin の hook も同じ表を使う)
    const clear = RAIL_STALE_TOKENS.flatMap((k) => ["--clear-token", k]);
    const rowVals: Readonly<Record<string, string>> = {
      row_agent: "claude",
      row_git: repo,
      row_board: v.knBoard,
      row_task: v.knTask,
      row_name: v.snameVal,
      row_label: v.labelDisp,
      row_uuid: sid,
      row_pr: prtitle,
    };
    const rows = [...ROW_PREFIXES.map(([k, prefix]) => [k, rowValue(prefix, rowVals[k] ?? "")] as const), ...RAIL_FIXED].flatMap(([k, val]) => [
      "--token",
      `${k}=${val}`,
    ]);
    ctx.jobs.push({
      kind: "rail",
      clear: [herdr, "pane", "report-metadata", v.pane, "--source", "statusline-rail", ...clear],
      rows: [herdr, "pane", "report-metadata", v.pane, "--source", "statusline-rail", ...rows],
      metaCache,
    });
  }

  // $flags の後ろ 5 枠は pane ごとのファイルに置く (送るのは helper)。変わったときだけ書く
  const rcSidebar = rcSlot(v.rcRaw);
  const flagsRest = `${ccxdown}${pin}${retro}${v.prstate !== "" ? v.prstate : SLOT_EMPTY}${rcSidebar}`;
  const flagsFile = herdrSlotsFile(sid, v.pane);
  const curFlags = readFile(flagsFile);
  if (curFlags === undefined || flagsRest !== stripNl(curFlags)) {
    const tmp = `${flagsFile}.${process.pid}`;
    try {
      writeFileSync(tmp, flagsRest);
      renameSync(tmp, flagsFile);
    } catch {
      rmSync(tmp, { force: true });
    }
  }
  // helper の差分キャッシュと比べ、違うときだけ helper を呼ぶ。meta と archived は比べる直前に読み直す
  // (描画の途中で hook が marker を書き換えたのを拾うため)
  const stoppedCache = herdrStoppedCache(sid, v.pane);
  const meta = readStopped(homeOf(env), sid);
  const archived = isArchived(homeOf(env), sid);
  const cur = readFile(stoppedCache);
  // helper が書く形 (agents/claude/herdr-paths.ts の flagsCacheText) と同じ関数で組んで比べる
  if (cur === undefined || flagsCacheText(meta, archived, flagsRest) !== stripNl(cur)) {
    detach(stoppedTokenArgv(sid), env);
  }

  // rc の値は描画より後に着く。起動直後はまだつながっていないので、🔗 になるまで少し待ってから枠を書き直して送る。
  // 起こすのはセッションに 1 回 (mkdir が通った描画だけ)
  const triesRaw = env.CLAUDE_RC_SETTLE_TRIES || "9";
  const tries = /^\s*[+-]?\d+\s*$/.test(triesRaw) ? Number(triesRaw) : NaN;
  if (v.rcCan && v.rcRaw !== "🔗" && tries > 0) {
    let made = false;
    try {
      mkdirSync(rcSettleDir(sid));
      made = true;
    } catch {
      made = false;
    }
    if (made) {
      const sleepRaw = env.CLAUDE_RC_SETTLE_SLEEP || "10";
      const sleepSec = Number(sleepRaw);
      ctx.jobs.push({ kind: "settle", sid, flagsFile, tries, sleepSec: Number.isFinite(sleepSec) ? sleepSec : 10 });
    }
  }
}
