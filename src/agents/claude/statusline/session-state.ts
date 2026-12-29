// このセッションの状態: ccx-agent に 1 回だけ聞く分 (📌 / 📒 / role / label / 💓) と、
// ローカルのファイルから決める分 (活動 🏃🤔🚨📭✋❔ / スコープ 🏁)、kaneo の着手中のタスク。
//
// ccx-agent の答えを読む規則は shell 版の jq と同じにする。読めない (agent が居ない / 入っていない / 返事が JSON でない /
// 形が違って jq が落ちる) ときはどれも 🛰️✗ 1 つに畳む。印が消えたのが「立っていない」のか「読めていない」のかを分けるため。
import { jqAlt, jqPath, jqToString, JqError, type J } from "./input.ts";
import { readFile } from "./cache.ts";
import { capture, which, type Env } from "./proc.ts";
import { stripNl } from "./sh.ts";
import { activityOf } from "../../../core/herdr.ts";

export type AgentState = {
  /** 🛰️✗ (聞けなかった) か "" */
  down: string;
  pin: string;
  /** retro-fork の最新の区間の印 (sidebar の retro 枠の元) */
  retroInd: string;
  /** L0 に出す retro-fork の警告 (履歴に反映されていない marker) */
  retroL0: string;
  /** L0b の 1 行 */
  retroLine: string;
  role: string;
  label: string;
  beats: string;
};

const EMPTY_AGENT: AgentState = { down: "", pin: "", retroInd: "", retroL0: "", retroLine: "", role: "", label: "", beats: "" };

/** jq の [[:cntrl:]] (Cc: U+0000-001F, U+007F-009F) を空白に潰す。ESC が端末に届くと表示を乗っ取れる */
export const cntrlToSpace = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");

/** jq の fromdateiso8601 (strptime "%Y-%m-%dT%H:%M:%SZ")。読めなければ落ちる */
function fromIso(s: J): number {
  if (typeof s !== "string") throw new JqError("fromdateiso8601");
  const m = /^\s*(\d+)-(\d+)-(\d+)T(\d+):(\d+):(\d+)Z$/.exec(s);
  if (!m) throw new JqError("fromdateiso8601");
  const n = m.slice(1).map(Number) as [number, number, number, number, number, number];
  return Date.UTC(n[0], n[1] - 1, n[2], n[3], n[4], n[5]) / 1000;
}

/** RETRO_FORK_TIMEOUT を秒にする (hook と同じ規則。10 進の 1〜86400 以外は既定の 3600) */
function retroLimit(raw: string | undefined): number {
  const v = raw === undefined || raw === "" ? "3600" : raw;
  if (!/^[0-9]+$/.test(v)) return 3600;
  if (v.length > 6) return 3600;
  const n = Number(v);
  return n >= 1 && n <= 86400 ? n : 3600;
}

type Hist = {
  n: string;
  s: string;
  t: string | null;
};

/** ccx-agent status の答えから印を作る (shell 版の jq の写し)。jq が落ちる形なら投げる */
export function readAgentStatus(json: string, env: Env, nowMs: number): AgentState {
  let root: J;
  try {
    root = JSON.parse(json) as J;
  } catch {
    throw new JqError("parse");
  }
  const now = nowMs / 1000;
  const limit = retroLimit(env.RETRO_FORK_TIMEOUT) + 300;
  const md = jqPath(root, "declared", "metadata");
  const m: Record<string, J> = md !== null && typeof md === "object" && !Array.isArray(md) ? md : {};
  const rf = jqToString(jqAlt(m["retro-fork"] ?? null, ""));
  const histRaw = jqToString(jqAlt(m["retro-fork-hist"] ?? null, ""));
  const h: Hist[] = [];
  for (const w of histRaw.split(" ")) {
    const c = /^(?<n>[0-9]+):(?<s>[a-z]+)(@(?<t>.*))?$/.exec(w);
    if (c?.groups) h.push({ n: c.groups.n ?? "", s: c.groups.s ?? "", t: c.groups.t ?? null });
  }
  const rfAge = (e: Hist) => now - fromIso(e.t);
  const rfSym = (e: Hist): string => {
    if (e.s === "done") return "✓";
    if (e.s === "partial") return "½";
    if (e.s === "started") {
      try {
        return rfAge(e) > limit ? "✗" : "⏳";
      } catch {
        return "✗";
      }
    }
    return "✗";
  };
  const rfPad = (n: number) => (n < 10 ? `0${n}` : String(n));
  const rfDur = (x: number): string => {
    const f = Math.floor(x);
    if (f < 60) return "<1m";
    if (f < 3600) return `${Math.floor(f / 60)}m`;
    return `${Math.floor(f / 3600)}h${rfPad(Math.floor((f % 3600) / 60))}m`;
  };
  let ind = "";
  if (rf.startsWith("done")) ind = "";
  else if (rf.startsWith("partial")) ind = "📒½";
  else if (rf.startsWith("failed")) ind = "📒✗";
  else if (rf.startsWith("skipped")) ind = "📒-";
  else if (rf.startsWith("started")) {
    try {
      ind = now - fromIso(rf.split(" ")[1] ?? null) > limit ? "📒✗" : "📒⏳";
    } catch {
      ind = "📒✗";
    }
  }
  // compact#? の failed / skipped と、hist に無い・hist の状態が marker と違う区間は L0b に出ないので、L0 に残す
  const rw = rf.split(" ");
  const cf = rw[2] ?? "";
  let l0 = ind;
  if (/^compact#[0-9]+$/.test(cf)) {
    const num = Number(cf.slice("compact#".length));
    if (h.some((e) => Number(e.n) === num && e.s === rw[0])) l0 = "";
  }
  let line = "";
  try {
    const e = h.map((x) => ({ ...x, y: rfSym(x) }));
    if (e.length > 0) {
      // jq の max_by は同じ値のときに後ろのものを返す
      let last = e[0];
      for (const x of e) if (last === undefined || Number(x.n) >= Number(last.n)) last = x;
      const cnt = (y: string) => e.filter((x) => x.y === y).length;
      if (last !== undefined) {
        line =
          `📒 retro fork ${e.length}回  ✓${cnt("✓")} ⏳${cnt("⏳")} ✗${cnt("✗")} ½${cnt("½")}` +
          `  · 最新 #${last.n} ${last.y}` +
          (last.y === "⏳" ? ` ${rfDur(rfAge(last))}` : "");
      }
    }
  } catch {
    line = "";
  }
  const hb = jqPath(root, "heartbeat");
  let beats = "";
  if (hb !== null && typeof hb === "object" && !Array.isArray(hb)) {
    const b = hb.beatsSinceReal;
    if (typeof b === "number" && b >= 0) beats = jqToString(b);
  }
  const clean = (s: string) => cntrlToSpace(s);
  return {
    down: "",
    pin: clean(Object.hasOwn(m, "pinned") ? "📌" : ""),
    retroInd: clean(ind),
    retroL0: clean(l0),
    retroLine: clean(line),
    role: clean(jqToString(jqAlt(jqPath(root, "declared", "role"), ""))),
    label: clean(jqToString(jqAlt(jqPath(root, "declared", "label"), ""))),
    beats: clean(beats),
  };
}

/**
 * ccx-agent に 1 回だけ聞く。timeout は agent の既定と同じ 500ms を明示で固定する (shell 版と同じ argv)。
 * 聞けない理由 (居ない / 入っていない / id が不正 / 返事が読めない) はどれも 🛰️✗
 */
export async function askAgent(sid: string, env: Env, nowMs: number): Promise<AgentState> {
  const down = { ...EMPTY_AGENT, down: "🛰️✗" };
  const bin = which("ccx-agent", env);
  if (bin === undefined) return down;
  const r = await capture([bin, "status", "--session", sid, "--json", "--timeout", "500ms"], env);
  const out = stripNl(r.stdout);
  if (r.code !== 0 || out === "") return down;
  try {
    return readAgentStatus(out, env, nowMs);
  } catch {
    return down;
  }
}

export const NO_AGENT = EMPTY_AGENT;

/** 活動 (L0 の先頭) を meta/stopped の中身から決める。表は core/herdr.ts の activityOf (hook と Devin の hook も同じ表) */
export function activityMark(stopped: string): string {
  return activityOf(stopped).icon;
}

/** ~/.claude/sessions/<id>/meta/stopped の中身 (末尾の改行を落とす)。読めなければ "" */
export function readStopped(home: string, sid: string): string {
  return stripNl(readFile(`${home}/.claude/sessions/${sid}/meta/stopped`) ?? "");
}

// ── kaneo の着手中のタスク ────────────────────────────────
export type KaneoTask = {
  num: string;
  board: string;
  slug: string;
  title: string;
};

/** jq の @tsv の 1 つの値 (\ と制御の 3 文字をエスケープする) */
const tsv = (s: string): string => s.replaceAll("\\", "\\\\").replaceAll("\t", "\\t").replaceAll("\n", "\\n").replaceAll("\r", "\\r");

/**
 * `kaneo session attach` が書く ~/.config/kaneo/sessions/<id>.json。shell 版は jq の @tsv で 1 度に読み、
 * \\ を \ に戻して生の文字列にしていた (タブ・改行は \t / \n の 2 文字のまま残る)。同じ値にする
 */
export function readKaneo(home: string, sid: string): KaneoTask | undefined {
  const text = readFile(`${home}/.config/kaneo/sessions/${sid}.json`);
  if (text === undefined) return undefined;
  let row: string[];
  try {
    const root = JSON.parse(text) as J;
    const cell = (v: J): string => {
      if (v !== null && typeof v === "object") throw new JqError("@tsv");
      return tsv(v === null ? "" : jqToString(v));
    };
    const ws = jqPath(root, "workspaceName");
    const pj = jqPath(root, "projectName");
    const board = [ws, pj]
      .filter((x) => x !== null && x !== "")
      .map((x) => {
        if (typeof x === "object") throw new JqError("join");
        return jqToString(x);
      })
      .join("/");
    row = [cell(jqAlt(jqPath(root, "number"), "")), tsv(board), cell(jqAlt(jqPath(root, "projectSlug"), "")), cell(jqAlt(jqPath(root, "title"), ""))];
  } catch {
    return undefined;
  }
  const un = (s: string) => s.replaceAll("\\\\", "\\");
  return { num: row[0] ?? "", board: un(row[1] ?? ""), slug: un(row[2] ?? ""), title: un(row[3] ?? "") };
}
