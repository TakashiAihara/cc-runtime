// herdr への報告で、Claude Code と Devin のどちらも使う形 (pane id の扱い・repo の短縮名・sidebar の空き枠)。
// 置き場 (/tmp/claude-herdr-* など) は主体ごとに違うので、ここには持たない (agents/<主体>/ に置く)。

/**
 * /tmp の名前に入れる pane id。英数字以外を _ にする (shell の `${pane//[^A-Za-z0-9]/_}`)。
 * shell は UTF-8 のロケールで 1 文字を 1 つの _ にするので、ここも code point ごとに置き換える
 */
export function paneKey(pane: string): string {
  return pane.replace(/[^A-Za-z0-9]/gu, "_");
}

/**
 * workspace の label に出す repo の短縮名。後ろの数字は残す (claude-config85 -> cfg85)。知らない名前はそのまま。
 * hook (herdr-workspace-sid-label) と statusline の herdr report が同じ名前を出すよう、ここの 1 つを使う
 * (shell 版は hook-scripts/herdr-workspace-sid-label.sh と statusline-command.sh に同じ abbreviate() を持っていた)
 */
export function abbreviate(d: string): string {
  const m = /^(.*[^0-9])([0-9]+)$/s.exec(d);
  const base = m ? (m[1] ?? "") : d;
  const suffix = m ? (m[2] ?? "") : "";
  const abbr = base === "claude-config" ? "cfg" : base;
  return `${abbr}${suffix}`;
}

/** 空きの 1 枠 (U+2800 を 2 文字)。枠が空くと後ろの列が左右にずれるので、空きもこの幅で埋める */
export const BLANK_SLOT = "\u2800\u2800";

/** statusline がまだ描いていない pane の 5 枠 */
export const BLANK_SLOTS5 = BLANK_SLOT.repeat(5);

// ── $flags の先頭 2 枠 (活動・スコープ) と並べ替え用の st ─────────────────────────
// 表の正本は claude-config の hook-scripts/herdr-stopped-token.sh。Claude Code の hook (herdr-stopped-token)・statusline の L0・
// Devin の hook (herdr) が同じ表を使う。

/** 活動の印・st (状態の数字 1 桁)・done のとき st を 7 に沈めるか */
export type Activity = { readonly icon: string; readonly st: number; readonly sink: boolean };

/**
 * 止まった理由 (Claude Code は meta `stopped`、Devin は session-stopped/<sid> の中身) → 活動。
 * working 🏃 6 / user 🤔 1 / unexpected 🚨 2 / reported 📭 4 / external ✋ 5 / それ以外 (unknown・空・無い) ❔ 3。
 * 沈めるのは 📭 / ✋ / ❔ (人が今見る必要の無いもの。作業中・あなた待ち・予期せぬ停止は沈めない)
 */
export function activityOf(stopped: string): Activity {
  switch (stopped) {
    case "working":
      return { icon: "🏃", st: 6, sink: false };
    case "user":
      return { icon: "🤔", st: 1, sink: false };
    case "unexpected":
      return { icon: "🚨", st: 2, sink: false };
    case "reported":
      return { icon: "📭", st: 4, sink: true };
    case "external":
      return { icon: "✋", st: 5, sink: true };
    default:
      return { icon: "❔", st: 3, sink: true };
  }
}

/** スコープの枠 (done なら 🏁、無ければ空き) と st (done で沈む活動なら 7) */
export function scopeOf(act: Activity, done: boolean): { scope: string; st: number } {
  return { scope: done ? "🏁" : BLANK_SLOT, st: done && act.sink ? 7 : act.st };
}

// ── agents の 2 行目以降 (row_*) ─────────────────────────────────────────
// 1 行ぶんを丸ごと持つ token の行頭 (罫線 + 絵文字)。herdr/config.toml の rows がそのまま置く。
// herdr は token の間に必ず " · " を入れ、rows にリテラルも書けないので、絵文字と値は 1 token にまとめる
// (値は 絵文字 + 半角空白 + 値。空なら絵文字だけ)。

/** row_* の名前と行頭。この順に送る */
export const ROW_PREFIXES: ReadonlyArray<readonly [string, string]> = [
  ["row_agent", "├💻"],
  ["row_git", "├🐙"],
  ["row_board", "├🧩"],
  ["row_task", "├📋"],
  ["row_name", "├📝"],
  ["row_label", "├👉"],
  ["row_uuid", "├🆔"],
  ["row_pr", "└🔀"],
];

/** row_label の行頭 (label の書き手が label と一緒に送る) */
export const ROW_LABEL_PREFIX = ROW_PREFIXES.find(([k]) => k === "row_label")![1];

/**
 * row_* より前の旧 rows ($mid / $last を使うもの) のために送り続ける固定の値。
 * TODO: 全 client の config.toml が row_* の rows になったら外す
 */
export const RAIL_FIXED: ReadonlyArray<readonly [string, string]> = [
  ["mid", "├"],
  ["last", "└"],
];

/**
 * 旧 rows の rail_* 8 個。herdr は 1 つの pane に token を 32 個までしか持たせず (超える report は丸ごと拒否される)、
 * 消さないと herdr の再起動まで残って row_* と合わせて上限を超える。消す 8 個と row_* の 10 個は 1 report の 16 個に収まらないので、
 * 消す report を先に送り、続けて row_* の report を送る (新しい key を足す report が、必ず消した後になる)
 */
export const RAIL_STALE_TOKENS: readonly string[] = [
  "rail_agent",
  "rail_git",
  "rail_board",
  "rail_task",
  "rail_name",
  "rail_label",
  "rail_uuid",
  "rail_pr",
];

/** row_* の値: 行頭 + 半角空白 + 値。値が空なら行頭だけ (末尾に空白を残さない) */
export function rowValue(prefix: string, value: string): string {
  return value === "" ? prefix : `${prefix} ${value}`;
}

// ── role の印 ────────────────────────────────────────────────────
/** ccx の declared role → 絵文字。表に無い値は 🎭 を頭に添えて値をそのまま出す */
export const ROLE_MARKS: Readonly<Record<string, string>> = { manager: "🧭", impl: "🔧", research: "🔬", review: "🧐", ops: "🚒" };

/** role の印。空なら空 */
export function roleMark(role: string): string {
  if (role === "") return "";
  return Object.hasOwn(ROLE_MARKS, role) ? (ROLE_MARKS[role] ?? "") : `🎭${role}`;
}

/** role が表にある値か (navigator の title にその語を添えるのは表の値だけ) */
export function isKnownRole(role: string): boolean {
  return Object.hasOwn(ROLE_MARKS, role);
}
