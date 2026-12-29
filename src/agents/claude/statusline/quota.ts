// 残量の書き方: 🚦 の窓 (Claude と他社の枠)、モデル別の週次枠、Devin の 🧮、CodeRabbit の 🐇。
// キャッシュは /tmp の予測できるパスにあり他のプロセスも書けるので、算術や出力に使う前に形を検査し、外れた値は飛ばす (shell 版と同じ)。
import { C_Q, C_RED, C_RESET, gradColor } from "./colors.ts";
import { arith, idiv, jstHM, jstMD, jstMDHM, padStartBytes, readArray, readFields, testInt } from "./sh.ts";

const p2 = (n: number) => String(n).padStart(2, "0");

/**
 * 使用率の窓 1 つを "<label>:<使用率> (<残り> → <リセット時刻>)" にする (fmt_window)。
 * 日単位の窓 (label が d で終わる) は残りを 0d00h00m、時刻に日付を付ける。reset が空なら残りを出さない。
 * reset が整数でなく算術で落ちる形なら undefined (shell 版はそこで命令ごと打ち切られる)
 */
export function fmtWindow(label: string, pctRaw: string, reset: string, now: number): string | undefined {
  const dot = pctRaw.lastIndexOf(".");
  const pct = dot < 0 ? pctRaw : pctRaw.slice(0, dot);
  const color = gradColor(pct, 50, 80);
  let s = "";
  if (reset !== "") {
    const r = arith(reset);
    if (r === undefined) return undefined;
    if (r - now > 0) {
      const left = r - now;
      if (label.endsWith("d")) {
        s = `${idiv(left, 86400)}d${p2(idiv(left % 86400, 3600))}h${p2(idiv(left % 3600, 60))}m`;
        s += ` → ${jstMDHM(r)}`;
      } else {
        s = `${idiv(left, 3600)}h${p2(idiv(left % 3600, 60))}m`;
        s += ` → ${jstHM(r)}`;
      }
      s = ` (${s})`;
    }
  }
  return `${label}:${color}${padStartBytes(pct, 3)}%${C_RESET}${s}`;
}

/**
 * provider 1 つ分の窓 ("5h:2:<epoch>;7d:0:<epoch>") を並べる (quota_wins)。own なら Claude と同じ書き方 (fmtWindow)。
 * それ以外は 50% を超えた窓にだけリセット時刻を付け、レーン付きの窓 (G5h / C7d) は G(5h 7d) に括る
 */
export function quotaWins(own: boolean, val: string, now: number): string {
  let str = "";
  let lane = "";
  for (const w of readArray(val, ";")) {
    const [label = "", pct = "", reset = ""] = readFields(w, ":", 3);
    if (pct === "") continue;
    if (own) {
      const fw = fmtWindow(label, pct, reset, now);
      if (fw === undefined) continue;
      str = str === "" ? fw : `${str} ${fw}`;
      continue;
    }
    const color = gradColor(pct, 50, 80);
    let at = "";
    const pn = testInt(pct);
    if (pn !== undefined && pn >= 50 && reset !== "") {
      const r = arith(reset);
      // date -d @<reset> が読めない値なら → だけが残る
      const rn = /^-?\d+$/.test(reset) ? Number(reset) : undefined;
      if (r !== undefined) at = `→${rn === undefined ? "" : r - now > 86400 ? jstMD(rn) : jstHM(rn)}`;
      else at = "→";
    }
    let wLane = "";
    let name = label;
    const m = /^([A-Z]+)([0-9].*)$/.exec(label);
    if (m) {
      wLane = m[1] ?? "";
      name = m[2] ?? "";
    }
    let piece = `${name}:${color}${pct}%${C_RESET}${at}`;
    if (wLane !== lane) {
      if (lane !== "") str += ")";
      if (wLane !== "") piece = `${wLane}(${piece}`;
      lane = wLane;
    }
    str = str === "" ? piece : `${str} ${piece}`;
  }
  if (lane !== "") str += ")";
  return str;
}

const NUM10 = "(0|[1-9][0-9]{0,9})";

/** モデル別の週次枠 (claude-usage-refresh の 1 行) を窓にする (scoped_wins)。"?" は model: に赤い ? */
export function scopedWins(val: string, now: number): string {
  if (val === "") return "";
  if (val === "?") return `model:${C_Q}`;
  const nameRe = /^[A-Za-z0-9._-]{1,32}$/;
  const numRe = new RegExp(`^${NUM10}$`);
  const optRe = new RegExp(`^(${NUM10})?$`);
  let out = "";
  for (const w of readArray(val, ";")) {
    const [name = "", pct = "", reset = "", used = "", allow = ""] = readFields(w, ":", 5);
    if (!nameRe.test(name) || !numRe.test(pct)) continue;
    if (!optRe.test(reset) || !optRe.test(used) || !optRe.test(allow)) continue;
    let piece = fmtWindow(name, pct, "", now) ?? "";
    if (used !== "" && allow !== "") piece += ` ${used}/${allow}%`;
    out = out === "" ? piece : `${out} ${piece}`;
  }
  return out;
}

/** token 数を 1.5M / 335K / 999 にする */
function devinTok(n: number): string {
  if (n >= 1000000) return `${idiv(n, 1000000)}.${idiv(n % 1000000, 100000)}M`;
  if (n >= 1000) return `${idiv(n, 1000)}K`;
  return String(n);
}

/**
 * Devin CLI の直近 60 分の使用量 (devin-usage-refresh の 1 行) を 🧮 の中身にする (devin_wins)。モデルごとに行を分ける。
 * 出力 token の推定上限が分かっているモデル (swe-2-1-max の 430K) だけ残りを添える (1 割以下は赤)
 */
export function devinWins(val: string): string {
  if (val === "" || val === "-") return "";
  const re = /^[A-Za-z0-9._-]{1,32}:(0|[1-9][0-9]{0,11}):(0|[1-9][0-9]{0,11}):(0|[1-9][0-9]{0,11})$/;
  let out = "";
  for (const w of readArray(val, ";")) {
    if (!re.test(w)) continue;
    const [model = "", req = "", tok = "", outTok = ""] = readFields(w, ":", 4);
    let piece = `devin ${model} ${req} req/hour in: ${devinTok(Number(tok))} tokens`;
    piece += ` out: ${devinTok(Number(outTok))} tokens`;
    const limit = model === "swe-2-1-max" ? 430000 : undefined;
    if (limit !== undefined) {
      const o = Number(outTok);
      const remaining = limit > o ? limit - o : 0;
      let r = devinTok(remaining);
      if (remaining * 10 <= limit) r = `${C_RED}${r}${C_RESET}`;
      piece += ` 残 ${r} tokens`;
      piece += ` (推定上限 ${devinTok(limit)})`;
    }
    out = out === "" ? piece : `${out}\n🧮 ${piece}`;
  }
  return out === "" ? `devin:${C_Q}` : out;
}

/**
 * CodeRabbit の残り回数 ("<残り>/<上限> <満タンに戻る epoch>" / "-" / "?" / "login") を 🐇 の中身にする
 */
export function crPart(usage: string, now: number): string {
  const m = /^([0-9]+)\/([0-9]+) ([0-9]+)$/.exec(usage);
  if (m && Number(m[2]) > 0) {
    const rem = Number(m[1]);
    const lim = Number(m[2]);
    const full = Number(m[3]);
    const color = gradColor(100 - idiv(rem * 100, lim), 50, 80);
    let s = `cr ${color}${m[1]}/${m[2]}${C_RESET}`;
    if (rem < lim && full - now > 0) {
      const left = full - now;
      s += ` (${idiv(left, 3600)}h${p2(idiv(left % 3600, 60))}m → ${jstHM(full)})`;
    }
    return s;
  }
  if (usage === "login") return `cr:${C_RED}login?${C_RESET}`;
  if (usage !== "" && usage !== "-") return `cr ${C_Q}`;
  return "";
}
