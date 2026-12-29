// 1 回の描画。入力 JSON と /tmp のキャッシュ・ローカルのファイルから行を組み立て、printf "%b" と同じ形で出す。
//
// 行はカテゴリごとに 1 行で、空のカテゴリは行ごと出さない。横に伸ばさず行を増やすのは、行が端末幅に達すると
// statusline 自体が壊れるため (2026-07-25 に旧レイアウトで 145 桁 → 破綻)。行の並びと中身は shell 版
// (statusline-command.sh) と同じにする。説明の詳しいものは shell 版の各節のコメントにある。
//
// 外の道具は 3 通りに分ける:
// - 同期で聞く (毎描画): ccx-agent / git / akapen。互いに依らないので並べて走らせる
// - 裏で取る (cache.ts の bgCached): claude auth / gh / rc-status / cr / *-refresh など。描画はキャッシュを読むだけ
// - 置いていく (detach): herdr への report / modal-cost-refresh / herdr-stopped-token の hook
import { closeSync, openSync, readSync, renameSync, fstatSync, accessSync, constants, writeFileSync } from "node:fs";
import os from "node:os";
import { roleMark as roleMarkOf } from "../../../core/herdr.ts";
import { refreshHumanIdCache } from "../human-id-cache.ts";
import { isArchived } from "../herdr-paths.ts";
import type { Ctx } from "../../../core/io.ts";
import { pyStrip } from "../../../core/text.ts";
import { sessionFile, sessionStartFile } from "../paths.ts";
import { isFile } from "../../../core/fsx.ts";
import { bgCached, fileMtime, readFile, type CacheCtx } from "./cache.ts";
import { claudePid, fetchChannels, formatPss } from "./channels.ts";
import {
  C_AUX,
  C_BASE,
  C_BLUE,
  C_CYAN_B,
  C_GREEN,
  C_GREEN_B,
  C_MAGENTA,
  C_OFF,
  C_Q,
  C_RED,
  C_RED_B,
  C_RESET,
  C_YELLOW_B,
  gradColor,
} from "./colors.ts";
import { modalPart, dokPart, jevPart, paperspacePart } from "./compute.ts";
import { gitInfo, prState } from "./git.ts";
import { herdrReport } from "./herdr.ts";
import { jqAlt, jqPath, jqToString, type J } from "./input.ts";
import { parseInput } from "./input.ts";
import { awsPart, cpuPart, diskPart, dockerPart, loadPart, memPct, tmpPart } from "./metrics.ts";
import { capture, detach, selfCommand, which, type Env } from "./proc.ts";
import { crPart, devinWins, fmtWindow, quotaWins, scopedWins } from "./quota.ts";
import { activityMark, askAgent, cntrlToSpace, NO_AGENT, readKaneo, readStopped } from "./session-state.ts";
import { arith, fmtRound0, idiv, joinParts, padEndBytes, printfB, readArray, stripNl, testInt, trimSpace } from "./sh.ts";

const p2 = (n: number) => String(n).padStart(2, "0");

/** transcript の末尾 4096 バイトの最後の "timestamp" (最後のリクエストの時刻) */
function lastTimestamp(path: string): number | undefined {
  let fd: number;
  try {
    accessSync(path, constants.R_OK);
    fd = openSync(path, "r");
  } catch {
    return undefined;
  }
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(4096, size);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const ms = [...buf.toString("utf8").matchAll(/"timestamp":"([^"]*)"/g)];
    const ts = ms[ms.length - 1]?.[1];
    if (ts === undefined || ts === "") return undefined;
    const t = Date.parse(ts);
    return Number.isNaN(t) ? undefined : Math.floor(t / 1000);
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** このセッションが立てている akapen を 1 行 1 URL にする (毎描画で同期に聞く。0.03 秒で返る) */
async function akapenLines(sid: string, env: Env): Promise<string> {
  const bin = which("akapen", env);
  if (bin === undefined) return "";
  const r = await capture([bin, "list", "--session", sid, "--json"], env);
  let root: J;
  try {
    root = JSON.parse(r.stdout) as J;
  } catch {
    return "";
  }
  const items: J[] = Array.isArray(root) ? root : root !== null && typeof root === "object" ? Object.values(root) : [];
  if (!(Array.isArray(root) || (root !== null && typeof root === "object"))) return "";
  const lines: string[] = [];
  const clean = (s: string) => cntrlToSpace(s).trim();
  for (const it of items) {
    // jq は途中の要素で落ちると、それまでの行だけを出す
    try {
      const title = clean(jqToString(jqAlt(jqPath(it, "title"), "")));
      const fileParts = jqToString(jqAlt(jqPath(it, "file"), "")).split("/");
      const fileLast = fileParts.length > 0 && !(fileParts.length === 1 && fileParts[0] === "") ? (fileParts[fileParts.length - 1] ?? "") : "";
      const file = clean(fileLast);
      const name = [title, file].find((x) => x !== "") ?? "";
      const url = jqToString(jqPath(it, "url"));
      const un = jqAlt(jqPath(it, "unresolved"), 0);
      // jq の比較: 文字列は数より大きい
      const positive = typeof un === "number" ? un > 0 : typeof un === "string" || (typeof un === "object" && un !== null) || un === true;
      let line = positive ? `📕 ${url} (${jqToString(un)})` : `📕 ${url}`;
      if (name !== "") line += ` : ${name}`;
      lines.push(line);
    } catch {
      break;
    }
  }
  // 出力は printf "%b" を通るので \ を倍にして文字どおり出す
  return lines.join("\n").replaceAll("\\", "\\\\");
}

export async function renderStatusline(ctx: Ctx): Promise<void> {
  const env = ctx.env;
  const nowMs = Date.now();
  const now = Math.floor(nowMs / 1000);
  const f = parseInput(stripNl(await ctx.stdin()));
  const cctx: CacheCtx = { now, env, jobs: [] };
  const home = env.HOME ?? "";
  const username = env.USER || os.userInfo().username;
  let hostname = (env.HOSTNAME ?? os.hostname()).split(".")[0] ?? "";
  if (hostname === "") hostname = os.hostname().split(".")[0] ?? "";
  const sid = f.session_id;
  const sidOk = sid !== "" && sid !== "unknown";
  const currentDir = f.current_dir;

  // 互いに依らない同期の問い合わせは先に起こして並べる
  const agentP = sidOk ? askAgent(sid, env, nowMs) : Promise.resolve(NO_AGENT);
  const gitP = gitInfo(cctx, currentDir);
  const akapenP = sidOk ? akapenLines(sid, env) : Promise.resolve("");
  const memP = memPct(env);

  // claude auth の email (TTL 1 時間) とプラン名 (~/.claude.json、TTL 1 分)。config dir ごとに分ける
  const planCfg = env.CLAUDE_CONFIG_DIR || home;
  const cfgKey = planCfg.replaceAll("/", "_");
  const claudeEmail = bgCached(cctx, `/tmp/claude-auth-email-${cfgKey}`, 3600, { f: "auth-email" }, true);
  let planName = bgCached(cctx, env.CLAUDE_PLAN_CACHE || `/tmp/claude-plan-${cfgKey}`, 60, { f: "plan-name", cfg: planCfg }, true);
  if (planName === "-") planName = "";
  const rateLabel = `claude${planName !== "" ? `(${planName})` : ""}`;

  // 経過時間。開始時刻は session ごとのファイルに残す (resume で引き継ぐ)
  const startFile = sessionStartFile(sid);
  if (!isFile(startFile)) {
    try {
      // shell 版と同じく書く時点の時刻を取る (描画の頭の時刻と秒をまたぐと初回が ⏱ -1s になる。spec の todo のまま)
      writeFileSync(startFile, `${Math.floor(Date.now() / 1000)}\n`);
    } catch {
      // 書けなければ今を開始とする
    }
  }
  const startRaw = stripNl(readFile(startFile) ?? String(now));
  const startN = arith(startRaw);
  const sessionDuration = startN === undefined ? 0 : now - startN;

  // turn 数 (turn-counter hook が数える) と描画回数 (ここで数える)
  let turnCount = stripNl(readFile(sessionFile(sid, "turns")) ?? "");
  if (!/^[0-9]+$/.test(turnCount)) turnCount = "";
  const renderFile = sessionFile(sid, "renders");
  let renderCount = stripNl(readFile(renderFile) ?? "");
  const renderN = (/^[0-9]+$/.test(renderCount) ? Number(renderCount) : 0) + 1;
  renderCount = String(renderN);
  try {
    writeFileSync(renderFile, renderCount);
  } catch {
    // 書けなくても描く
  }
  // context 使用率は statusline の入力にしか無い。PreCompact hook が読むので残す
  if (f.ctx_used_pct !== "" && sidOk) {
    try {
      writeFileSync(sessionFile(sid, "ctx"), `${f.ctx_used_pct} ${f.context_window_size}`);
    } catch {
      // 書けなくても描く
    }
  }
  const sh = idiv(sessionDuration, 3600);
  const sm = idiv(sessionDuration % 3600, 60);
  const ss = sessionDuration % 60;
  const sessionTime = sh > 0 ? `${sh}h${p2(sm)}m${p2(ss)}s` : sm > 0 ? `${sm}m${p2(ss)}s` : `${ss}s`;

  // dir。ccx の repodir (<root>/<host>/<owner>/<repo>/<did>) は 🐙 に repo 名、実 dir は 📁 で行末に
  let dirDisplay = currentDir.slice(currentDir.lastIndexOf("/") + 1);
  let didPart = "";
  if (currentDir !== "" && isFile(`${currentDir}/.git/ccx.json`)) {
    const did = dirDisplay;
    const parent = currentDir.slice(0, Math.max(0, currentDir.lastIndexOf("/")));
    dirDisplay = parent.slice(parent.lastIndexOf("/") + 1);
    didPart = `📁 ${C_AUX}${did}${C_RESET}`;
  }

  // セッションの状態: ccx-agent の答え (📌 📒 role label 💓) と、ファイルから決める活動とスコープ
  const agent = await agentP;
  let stateInd = "";
  let scopeInd = "";
  if (sidOk) {
    stateInd = activityMark(readStopped(home, sid));
    if (isArchived(home, sid)) scopeInd = "🏁";
  }

  const g = await gitP;

  const cpu = cpuPart();
  const load = loadPart();
  const disk = diskPart();
  const tmp = tmpPart();
  const docker = dockerPart(cctx);
  const aws = awsPart(env);

  // 🚦 Claude の rate limit。7d があればモデル別の週次枠を後ろに足す
  let rateParts = "";
  if (f.rate_5h !== "") {
    const w = fmtWindow("5h", fmtRound0(f.rate_5h), f.rate_5h_reset, now);
    if (w !== undefined) rateParts = w;
  }
  if (f.rate_7d !== "") {
    const w = fmtWindow("7d", fmtRound0(f.rate_7d), f.rate_7d_reset, now);
    if (w !== undefined) {
      rateParts = rateParts === "" ? w : `${rateParts} ${w}`;
      if (which("claude-usage-refresh", env) !== undefined) {
        const scoped = bgCached(cctx, env.CLAUDE_USAGE_CACHE || `/tmp/claude-usage-${cfgKey}`, 300, { f: "cmd", argv: ["claude-usage-refresh"] }, true);
        if (scoped !== "") {
          const s = scopedWins(scoped, now);
          if (s !== "") rateParts += ` ${s}`;
        }
      }
    }
  }

  const gitPart = g.info !== "" ? `🌿 ${g.info.replace(/^ \| /, "")}` : "";
  const dirPart = `🐙 ${C_GREEN_B}${dirDisplay}${C_RESET}`;
  const hostPart = `🖥  ${C_RED_B}${hostname}${C_RESET}`;
  const userPart = `🧑 ${C_CYAN_B}${username}${C_RESET}`;

  // mode 系 (vim / agent / output style)
  let modePart = "";
  if (f.vim_mode !== "") modePart = f.vim_mode === "NORMAL" ? `${C_GREEN}[N]${C_RESET}` : `${C_BLUE}[I]${C_RESET}`;
  if (f.agent_name !== "") modePart = `${modePart} ${C_MAGENTA}[agent:${f.agent_name}]${C_RESET}`;
  if (f.output_style !== "" && f.output_style !== "default") modePart = `${modePart} ${C_AUX}[${f.output_style}]${C_RESET}`;
  modePart = modePart.replace(/^ /, "");

  // native の PR (.pr)
  let prPart = "";
  if (f.native_pr_number !== "") {
    const icon = f.native_pr_review === "approved" ? " 👍" : f.native_pr_review === "changes_requested" ? " ✋" : f.native_pr_review === "pending" || f.native_pr_review === "" ? "" : " 💬";
    prPart = `🔀 #${f.native_pr_number}${icon}`;
  }

  const elapsedPart = `⏱ ${sessionTime}`;
  const turnPart = turnCount !== "" ? `💬 ${turnCount}` : "";
  const renderPart = `🖼 ${C_AUX}${renderCount}${C_RESET}`;
  let apiPart = "";
  const tdur = testInt(f.total_duration_ms === "" ? "0" : f.total_duration_ms);
  if (tdur !== undefined && tdur > 0) {
    const api = arith(f.total_api_duration_ms);
    if (api !== undefined) apiPart = `⏳ ${idiv(api * 100, tdur)}%`;
  }
  const verPart = f.cc_version !== "" ? `${C_AUX}v${f.cc_version}${C_RESET}` : "";

  // L2: role の絵文字 + session name + 👉 label
  const ccxRole = trimSpace(agent.role);
  // role の表は core/herdr.ts の 1 つ (Devin の hook も同じ表を使う)
  const roleMark = roleMarkOf(ccxRole);
  // session_name は @tsv で \ が倍になった形で届く。herdr に送る値は 1 つに戻す
  const sessionNameRaw = f.session_name.replaceAll("\\\\", "\\");
  let snameVal = sessionNameRaw;
  if (roleMark !== "") snameVal = `${roleMark}${sessionNameRaw !== "" ? ` ${sessionNameRaw}` : ""}`;
  const labelDisp = trimSpace(agent.label);
  let line0b = "";
  if (snameVal !== "" || labelDisp !== "") {
    const roleEsc = roleMark.replaceAll("\\", "\\\\");
    const head = `${roleEsc}${roleEsc !== "" && f.session_name !== "" ? " " : ""}${f.session_name}`;
    const labelEsc = labelDisp.replaceAll("\\", "\\\\");
    line0b = `📝 ${C_AUX}${head}${labelEsc !== "" ? `${head !== "" ? " " : ""}👉 ${labelEsc}` : ""}${C_RESET}`;
  }

  // L8 (Claude 設定) は model から
  let configPart = f.model !== "" ? `🤖 ${f.model.replace(/ \(.*$/s, "")}` : "";
  if (f.effort_level !== "") {
    const ec: Record<string, string> = { low: C_AUX, medium: "\x1b[36m", high: "\x1b[33m", xhigh: "\x1b[31m\x1b[1m", max: "\x1b[31m\x1b[1m" };
    const color = Object.hasOwn(ec, f.effort_level) ? (ec[f.effort_level] ?? "") : "\x1b[0m";
    configPart = `${configPart} 🧠 ${color}${f.effort_level}${C_RESET}`;
  }
  if (f.thinking_enabled !== "") {
    configPart = f.thinking_enabled === "true" ? `${configPart} ${C_MAGENTA}💭on${C_RESET}` : `${configPart} ${C_AUX}💭off${C_RESET}`;
  }
  if (f.fast_mode === "true") configPart = `${configPart} ${C_YELLOW_B}⚡fast${C_RESET}`;
  // ponytail (plugin が ~/.claude/.ponytail-active にモードを書く)
  const pony = `${home}/.claude/.ponytail-active`;
  if (isFile(pony)) {
    const mode = pyStrip((readFile(pony) ?? "").split("\n")[0] ?? "", " \t");
    if (mode === "" || mode === "full") configPart = `${configPart} ${C_GREEN}💤${C_RESET}`;
    else if (mode !== "off") configPart = `${configPart} ${C_YELLOW_B}💤${mode}${C_RESET}`;
  }

  // 📡 channel。キャッシュが「無し」のうちは作ってから 120 秒だけ毎描画で同期に取り直す (登録は起動直後の数秒で決まる)
  let channelsPart = "";
  if (sidOk) {
    const chDir = f.project_dir !== "" ? f.project_dir : currentDir;
    const chCache = `/tmp/claude-channels-${sid}`;
    if (!isFile(`${chCache}.since`)) {
      try {
        writeFileSync(`${chCache}.since`, "");
      } catch {
        // 書けなくても続ける
      }
    }
    const prev = (readFile(chCache) ?? "").split("\n")[0] ?? "";
    if (!isFile(chCache) || (prev === "-" && now - fileMtime(`${chCache}.since`, 0) < 120)) {
      const v = fetchChannels(env, chDir, sid, process.pid, 50);
      const tmp = `${chCache}.tmp.${process.pid}`;
      try {
        writeFileSync(tmp, v);
        renameSync(tmp, chCache);
      } catch {
        // 次の描画で
      }
    }
    const chVal = bgCached(cctx, chCache, 60, { f: "channels", dir: chDir, sid, pid: process.pid });
    if (chVal === "?") channelsPart = `📡 ${C_Q}`;
    else if (chVal !== "" && chVal !== "-") channelsPart = chVal;
  }
  if (channelsPart !== "") configPart = `${configPart} ${channelsPart}`;
  if (claudeEmail !== "") configPart = `${configPart} 👤 ${claudeEmail}`;

  const ratePart = rateParts !== "" ? `🚦 ${rateLabel} ${rateParts}` : "";

  // status.claude.com の Claude Code component。異常のときだけ出す
  const ccStatus = bgCached(cctx, "/tmp/claude-status", 300, { f: "cc-status" }, true);
  const statusMap: Record<string, string> = {
    degraded_performance: "🟡 CC degraded",
    partial_outage: "🟠 CC partial outage",
    major_outage: "🔴 CC major outage",
    under_maintenance: "🛠️ CC maintenance",
  };
  const statusPart = Object.hasOwn(statusMap, ccStatus) ? (statusMap[ccStatus] ?? "") : "";

  // 🐇 CodeRabbit の残り回数。cr が無ければ cr:cli? (git repo の中だけ)
  let cr = "";
  if (g.inRepo && which("cr", env) === undefined) cr = `cr:${C_RED}cli?${C_RESET}`;
  else if (g.inRepo && sidOk) cr = crPart(bgCached(cctx, sessionFile(sid, "cr-usage"), 300, { f: "cr-usage", dir: currentDir }), now);

  // 🧭 他社サブスクの枠 (ai-quota-refresh)。codexbar が無ければ codexbar:cli?
  let aqLines = "";
  const aqRest = new Map<string, string>();
  let noCodexbar = false;
  if (which("codexbar", env) === undefined) noCodexbar = true;
  else if (which("ai-quota-refresh", env) !== undefined) {
    const aq = bgCached(cctx, "/tmp/claude-ai-quota", 300, { f: "cmd", argv: ["ai-quota-refresh"] }, true);
    if (aq !== "") {
      for (const item of readArray(aq, "|")) {
        const eq = item.indexOf("=");
        const key = eq < 0 ? item : item.slice(0, eq);
        const val = eq < 0 ? item : item.slice(eq + 1);
        if (val === "") continue;
        // codex は今は出さない (取得は --table が使うので残っている)
        if (key === "codex") continue;
        const own = key === "codex" || key === "ocgo";
        const name = key === "ocgo" ? "oc(go)" : key;
        const pad = padEndBytes(name, [...rateLabel].length);
        if (val === "?") {
          if (own) aqLines = `${aqLines !== "" ? `${aqLines}\n` : ""}🚦 ${pad} ${C_Q}`;
          else aqRest.set(key, `${key} ${C_Q}`);
          continue;
        }
        const str = quotaWins(own, val, now);
        if (str === "") continue;
        if (own) aqLines = `${aqLines !== "" ? `${aqLines}\n` : ""}🚦 ${pad} ${str}`;
        else aqRest.set(key, `${key} ${str}`);
      }
    }
  }
  // 並びは agy → grok を先に固定する。知らない provider は後ろに付く
  let aqParts = "";
  for (const key of ["agy", "grok", ...aqRest.keys()]) {
    const v = aqRest.get(key);
    if (v === undefined || v === "") continue;
    aqParts = aqParts === "" ? v : `${aqParts}  ${v}`;
    aqRest.delete(key);
  }
  let aiQuotaPart = noCodexbar ? `🧭 codexbar:${C_RED}cli?${C_RESET}` : "";
  if (aqParts !== "") aiQuotaPart = `🧭 ${aqParts}`;

  // 🧮 Devin の直近 60 分 (DB の無いホストでは取りにも行かない)
  let devinPart = "";
  if (
    which("devin-usage-refresh", env) !== undefined &&
    which("sqlite3", env) !== undefined &&
    isFile(env.DEVIN_SESSIONS_DB || `${home}/.local/share/devin/cli/sessions.db`)
  ) {
    devinPart = devinWins(bgCached(cctx, env.DEVIN_USAGE_CACHE || "/tmp/claude-devin-usage", 60, { f: "cmd", argv: ["devin-usage-refresh"] }, true));
  }

  // 🫙 context と 🔥 prompt cache の期限
  let ctxPart = "";
  let ctxUsedInt = "";
  if (f.ctx_used_pct !== "") {
    ctxUsedInt = fmtRound0(f.ctx_used_pct);
    ctxPart = `🫙 ${gradColor(ctxUsedInt, 50, 80)}${ctxUsedInt}%${C_RESET}`;
  }
  const cacheTtl = (env.CLAUDE_CODE_PROMPT_CACHE_TTL || "1h") === "5m" ? 300 : 3600;
  let lastReq: number | undefined;
  if (f.transcript_path !== "") lastReq = lastTimestamp(f.transcript_path);
  const cacheUntil = (lastReq ?? now) + cacheTtl;
  const jst = new Date((cacheUntil + 9 * 3600) * 1000);
  const cachePart =
    cacheUntil > now ? `🔥→${jst.getUTCMonth() + 1}/${jst.getUTCDate()} ${p2(jst.getUTCHours())}:${p2(jst.getUTCMinutes())}` : "🧊 cold";
  ctxPart = ctxPart !== "" ? `${ctxPart} ${cachePart}` : cachePart;
  if (agent.beats !== "") ctxPart = `${ctxPart} 💓${agent.beats}`;

  // 💾 メモリ (+ 🐘 この claude プロセスだけの PSS)
  let memPart = "";
  const mem = await memP;
  if (mem !== "") {
    memPart = `💾 ${gradColor(mem, 70, 85, true)}${mem}%${C_RESET}`;
    let smaps = false;
    try {
      accessSync("/proc/self/smaps_rollup", constants.R_OK);
      smaps = true;
    } catch {
      smaps = false;
    }
    const cpid = sidOk && smaps ? claudePid(env, process.pid) : undefined;
    if (cpid !== undefined) {
      const pss = bgCached(cctx, sessionFile(sid.replace(/[^A-Za-z0-9_-]/gu, "_"), "pss"), 60, { f: "pss", pid: cpid });
      if (/^(0|[1-9][0-9]*)$/.test(pss)) {
        const mb = Number(pss);
        const color = mb >= 450 ? gradColor(mb, 450, 600, true) : "";
        memPart = `${memPart} 🐘 ${color}${formatPss(mb)}${C_RESET}`;
      } else {
        // 値が出るまでも同じ幅を取り、💿 から後ろをずらさない
        memPart = `${memPart}        `;
      }
    }
  }

  // 🎮 計算基盤
  const modal = modalPart(cctx);
  const dok = dokPart(cctx);
  const jev = jevPart(cctx);
  const ps = paperspacePart(cctx);

  // 🆔 session id。human id は cc-sid が読むのでキャッシュだけ置く
  let sidPart = "";
  if (sidOk) {
    // 置き場が無い・空なら導き直して書く (hook 用の humanId() は空を返すだけなので、こちらは別の関数)
    refreshHumanIdCache(sid);
    sidPart = `🆔 ${C_AUX}${sid}${C_RESET}`;
  }

  // 🔗 Remote Control。マシンで 1 本の共有キャッシュ (rc-status は全セッション分を 1 回で返す)
  let rcPart = "";
  let rcRaw = "";
  let rcCan = false;
  if (sidOk && which("rc-status", env) !== undefined) {
    rcCan = true;
    rcRaw = bgCached(cctx, `/tmp/claude-rc-${sid}`, 60, { f: "rc-state", sid });
    rcPart = rcRaw === "-" || rcRaw === "off" ? "" : rcRaw;
  }

  const akapen = await akapenP;
  const pane = env.HERDR_PANE_ID ?? "";
  const herdrPart = pane !== "" ? `🐑 ${C_MAGENTA}${pane}${C_RESET}` : "";

  const prstate = await prState(g, currentDir, home, env);

  const lStatus = joinParts(agent.down, stateInd, scopeInd, agent.pin, agent.retroL0, prstate);
  const lSession = joinParts(sidPart, herdrPart, elapsedPart, apiPart, turnPart, renderPart, ctxPart, rcPart);
  const lGit = joinParts(dirPart, gitPart, prPart, g.statePart, g.stashPart);
  const lPrTitle = g.prTitle !== "" ? `🔀 ${g.prTitle.replaceAll("\\", "\\\\")}` : "";

  // 📋 kaneo の着手中のタスク
  let lTask = "";
  let knTask = "";
  let knBoard = "";
  let knTitleTask = "";
  let knRef = "";
  if (sidOk) {
    const kn = readKaneo(home, sid);
    if (kn !== undefined && kn.num !== "") {
      lTask = `${kn.board !== "" ? `🧩 ${kn.board.replaceAll("\\", "\\\\")} ` : ""}📋 #${kn.num} ${kn.title.replaceAll("\\", "\\\\")}`;
      knTask = `#${kn.num} ${kn.title}`;
      knBoard = kn.board;
      knTitleTask = `📋 ${kn.board !== "" ? `${kn.board} ` : ""}#${kn.num} ${kn.title}`;
      if (kn.slug !== "") knRef = `${kn.slug}#${kn.num}`;
    }
  }
  const lEnv = joinParts(hostPart, userPart, cpu, load, memPart, disk, tmp, docker, aws, didPart);
  const lUsage = joinParts(ratePart, statusPart);
  const lConfig = joinParts(configPart, modePart, verPart);
  const lCr = cr !== "" ? `🐇 ${cr}` : "";
  const lDevin = devinPart !== "" ? `🧮 ${devinPart}` : "";
  let lCompute = "";
  for (const p of [modal, dok, jev, ps]) if (p !== "") lCompute += lCompute === "" ? p : `  ${p}`;
  if (lCompute !== "") lCompute = `🎮 ${lCompute}`;

  const output = [
    lStatus,
    agent.retroLine,
    lTask,
    line0b,
    lSession,
    lGit,
    lPrTitle,
    lEnv,
    lUsage,
    aqLines,
    aiQuotaPart,
    lCr,
    lCompute,
    lConfig,
    lDevin,
    akapen,
  ]
    .filter((l) => l !== "")
    .join("\\n");
  // 行末で切り詰めない (端末幅は変わるので、固定で切ると見えていた情報が消える)。地の色で始め、完全リセットで終わる
  ctx.out(printfB(`${C_BASE}${output}${C_OFF}`));

  // herdr の sidebar への metadata
  if (pane !== "") {
    herdrReport(
      cctx,
      {
        pane,
        sid,
        branch: g.branch,
        prNumber: g.prNumber,
        prTitle: g.prTitle,
        ciState: g.ciState,
        turnCount,
        sessionTime,
        sessionDuration,
        ctxUsedInt,
        cachePart,
        snameVal,
        roleMark,
        ccxRole,
        ccxLabel: agent.label,
        labelDisp,
        lTask,
        knTask,
        knBoard,
        knTitleTask,
        knRef,
        projectDir: f.project_dir,
        currentDir,
        agentDown: agent.down,
        pin: agent.pin,
        retroInd: agent.retroInd,
        prstate,
        rcRaw,
        rcCan,
      },
      isFile,
    );
  }

  // 裏の仕事は 1 本の子にまとめて渡す
  if (cctx.jobs.length > 0) detach([...selfCommand(), "statusline", "__bg", JSON.stringify(cctx.jobs)], env);
}

