// 🎮 外部の計算基盤: Modal の課金 / さくら高火力 DOK の今月分 / Jev の残り credits / Paperspace の Notebook。
// 取得はどれも *-refresh の道具が持ち、ここはキャッシュを読んで形を検査して出すだけ (取得は裏)。
import { isFile } from "../../../core/fsx.ts";
import { bgCached, fileMtime, readFile, touch, type CacheCtx } from "./cache.ts";
import { C_GREEN, C_Q, C_RED, C_RESET, C_YELLOW, gradColor } from "./colors.ts";
import { detach, which } from "./proc.ts";
import { idiv, jstOf, jstYM, readArray, readFields, testInt } from "./sh.ts";

/** modal:$<日>/日 $<月>/月 残$<無料枠の残り>。取得は modal-cost-refresh を自前のロックで裏に回す */
export function modalPart(ctx: CacheCtx): string {
  const env = ctx.env;
  const bin = which("modal-cost-refresh", env);
  if (bin === undefined) return "";
  const cache = env.MODAL_COST_CACHE || "/tmp/claude-modal-billing";
  const lock = `${cache}.lock`;
  const age = (p: string) => (isFile(p) ? ctx.now - fileMtime(p, ctx.now) : 999999);
  // TTL とは別に lock を持つ (無いと TTL 切れ中の毎描画で refresh が多重に起きる)。lock はファイルの mtime で 120 秒
  if (age(cache) >= 900 && age(lock) >= 120) {
    touch(lock);
    detach([bin], env);
  }
  if (!isFile(cache)) return "";
  const [today = "", month = ""] = readFields(readFile(cache) ?? "", "|", 2);
  if (today === "auth") return `modal:${C_RED}login?${C_RESET}`;
  if (month === "") return "";
  const color = gradColor(month, 10, 25, true);
  let free = "";
  // 月額は小数 2 桁。セントの整数にして引く。形が違う値は無料枠を出さない
  if (/^[0-9]+\.[0-9][0-9]$/.test(month)) {
    let r = 3000 - Number(month.replace(".", ""));
    if (r >= 0) free = " 残";
    else {
      free = " 超";
      r = -r;
    }
    free = `${free}$${idiv(r, 100)}.${idiv(r % 100, 10)}${r % 10}`;
  }
  return `modal:${color}$${today}/日 $${month}/月${free}${C_RESET}`;
}

/** dok:¥<今月分>/月 ▶<動いているタスク>。取得した月が今月でなければ出さず、1 時間更新できていなければ ? */
export function dokPart(ctx: CacheCtx): string {
  if (which("sakura-cost-refresh", ctx.env) === undefined) return "";
  const val = bgCached(ctx, ctx.env.SAKURA_COST_CACHE || "/tmp/claude-sakura-billing", 900, { f: "cmd", argv: ["sakura-cost-refresh"] }, true);
  const [at = "", yen = "", active = ""] = readFields(val, "|", 3);
  if (!/^[0-9]+$/.test(at) || !/^-?[0-9]+$/.test(yen)) return "";
  if (jstYM(Number(at)) !== jstYM(ctx.now)) return "";
  let s = `dok:${gradColor(yen, 1000, 3000, true)}¥${yen}/月${C_RESET}`;
  const act = testInt(active === "" ? "0" : active);
  if (act !== undefined && act > 0) s += ` ▶${active}`;
  if (ctx.now - Number(at) >= 3600) s += ` ${C_Q}`;
  return s;
}

/** jev:残$<残高> (cookie〜M/D)。login は jev:login?、2 時間更新できていなければ ? */
export function jevPart(ctx: CacheCtx): string {
  if (which("jev-credits-refresh", ctx.env) === undefined) return "";
  const val = bgCached(ctx, ctx.env.JEV_CREDITS_CACHE || "/tmp/claude-jev-credits", 1800, { f: "cmd", argv: ["jev-credits-refresh"] }, true);
  const [at = "", state = "", bal = "", exp = ""] = readFields(val, "|", 4);
  const num = /^(0|[1-9][0-9]{0,11})$/;
  if (!num.test(at) || !num.test(exp)) return "";
  let s = "";
  if (state === "login" && bal === "") {
    s = `jev:${C_RED}login?${C_RESET}`;
  } else if (state === "ok" && /^-?[0-9]{1,9}\.[0-9][0-9]$/.test(bal)) {
    const abs = bal.replace(/^-/, "");
    let c = Number(abs.replace(".", ""));
    if (abs !== bal) c = -c;
    const col = c >= 100 ? C_GREEN : c >= 25 ? C_YELLOW : C_RED;
    s = `jev:${col}残$${bal}${C_RESET}`;
    const e = Number(exp);
    if (e > ctx.now && e - ctx.now <= 259200) {
      const j = jstOf(e);
      s += ` cookie〜${j.m}/${j.d}`;
    }
  }
  if (s !== "" && ctx.now - Number(at) >= 7200) s += ` ${C_Q}`;
  return s;
}

/**
 * paperspace:▶<machine> あと<残り> / ■ / <state>:<machine>、Notebook が無ければ paperspace:-。
 * CLI が無ければ paperspace:cli?、認証エラーは login?、20 分古ければ ?、6 時間古ければ中身を出さず paperspace:?。
 * 状態が読めたら今月の利用時間 (Nh/月) を後ろに足す
 */
export function paperspacePart(ctx: CacheCtx): string {
  const env = ctx.env;
  const now = ctx.now;
  if (which("paperspace", env) === undefined) return `paperspace:${C_RED}cli?${C_RESET}`;
  if (which("paperspace-status-refresh", env) === undefined) return "";
  const val = bgCached(ctx, env.PAPERSPACE_STATUS_CACHE || "/tmp/claude-paperspace-status", 300, { f: "cmd", argv: ["paperspace-status-refresh"] }, true);
  const [at = "", nbsRaw = ""] = readFields(val, "|", 2);
  // 旧形式 ("<epoch>|<一覧>|<空き数>") の 3 列目を拾わない
  const nbs = nbsRaw.split("|")[0] ?? "";
  const atOk = /^[0-9]+$/.test(at);
  if (atOk && nbs === "auth") return `paperspace:${C_RED}login?${C_RESET}`;
  if (atOk && now - Number(at) >= 21600) return `paperspace:${C_Q}`;
  if (!atOk) return "";
  let items = "";
  for (const nb of readArray(nbs, ",")) {
    const [state = "", machine = "", shut = ""] = readFields(nb, ":", 3);
    let piece: string;
    if (state === "Running") {
      piece = `▶${machine}`;
      if (/^[0-9]+$/.test(shut)) {
        let left = idiv(Number(shut) - now, 60);
        if (left < 0) left = 0;
        piece += ` あと${idiv(left, 60)}h${String(left % 60).padStart(2, "0")}m`;
      }
    } else if (state === "Cancelled" || state === "Stopped") {
      piece = "■";
    } else {
      piece = `${state}:${machine}`;
    }
    items += items === "" ? piece : ` ${piece}`;
  }
  let s = `paperspace:${items === "" ? "-" : items}`;
  if (now - Number(at) >= 1200) s += ` ${C_Q}`;
  if (which("paperspace-usage-refresh", env) !== undefined) {
    const ttl = s.includes("▶") ? 1800 : 10800;
    const pu = bgCached(ctx, env.PAPERSPACE_USAGE_CACHE || "/tmp/claude-paperspace-usage", ttl, { f: "cmd", argv: ["paperspace-usage-refresh"] }, true);
    const [puAt = "", ym = "", h = "", k = ""] = readFields(pu, "|", 4);
    if (/^[0-9]+$/.test(puAt) && now - Number(puAt) < 86400) {
      if (ym === "auth" && h === "") s += ` h/月:${C_RED}login?${C_RESET}`;
      else if (ym === "unsupported" && h === "") s += ` h/月:${C_RED}cli?${C_RESET}`;
      else if (ym === jstYM(now) && /^-?[0-9]+(\.[0-9])?$/.test(h) && /^[0-9]+$/.test(k)) {
        s += ` ${h}h/月`;
        if (Number(k) > 0) s += `(不明${k})`;
        if (now - Number(puAt) >= ttl * 4) s += C_Q;
      }
    }
  }
  return s;
}
