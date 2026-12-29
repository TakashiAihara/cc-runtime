// statusline の入力 JSON から使う項目を抜く。shell 版の 1 回の jq (to_entries | @tsv) と同じ結果にする:
// - 値は jq の tostring (数は数の表記、object は JSON) で文字列にし、タブ・改行を空白に潰す
// - @tsv を通ったので \ は倍になっている (出力の printf "%b" が 1 つに戻す。shell 版と同じ形で持つ)
// - jq は型の違う所を引くとまるごと落ちる (例: model が文字列で .model.display_name)。そのときはどの項目も空になる
//   (spec の todo「1 つの項目の型が違っても他の項目は出す」は shell 版の挙動のまま)
// - JSON でない入力でも何も取れないだけで、描画は続ける

/** jq の値 */
type J = null | boolean | number | string | J[] | { [k: string]: J };

class JqError extends Error {}

/** jq の `.a.b.c`。null は null を返し、object でも null でもないものを引くと落ちる */
function path(v: J, ...keys: string[]): J {
  let cur: J = v;
  for (const k of keys) {
    if (cur === null) return null;
    if (typeof cur !== "object" || Array.isArray(cur)) throw new JqError(k);
    cur = Object.hasOwn(cur, k) ? (cur[k] ?? null) : null;
  }
  return cur;
}

/** jq の `a // b` (false と null を無いとみなす) */
const alt = (a: J, b: J): J => (a === null || a === false ? b : a);

/** jq の tostring */
export function jqToString(v: J): string {
  if (typeof v === "string") return v;
  if (typeof v === "number") return jqNum(v);
  return JSON.stringify(v);
}

/** jq の数の表記。整数は小数点なし、指数は e+NN / e-NN の 2 桁 */
export function jqNum(n: number): string {
  if (!Number.isFinite(n)) return n > 0 ? "1.7976931348623157e+308" : n < 0 ? "-1.7976931348623157e+308" : "null";
  const s = String(n);
  return s.replace(/e([+-])(\d)$/, "e$10$2");
}

export type Fields = {
  current_dir: string;
  model: string;
  vim_mode: string;
  effort_level: string;
  session_name: string;
  thinking_enabled: string;
  fast_mode: string;
  agent_name: string;
  ctx_used_pct: string;
  output_style: string;
  cc_version: string;
  native_pr_number: string;
  native_pr_review: string;
  project_dir: string;
  total_duration_ms: string;
  total_api_duration_ms: string;
  rate_5h: string;
  rate_5h_reset: string;
  rate_7d: string;
  rate_7d_reset: string;
  context_window_size: string;
  session_id: string;
  transcript_path: string;
};

const EMPTY: Fields = {
  current_dir: "",
  model: "",
  vim_mode: "",
  effort_level: "",
  session_name: "",
  thinking_enabled: "",
  fast_mode: "",
  agent_name: "",
  ctx_used_pct: "",
  output_style: "",
  cc_version: "",
  native_pr_number: "",
  native_pr_review: "",
  project_dir: "",
  total_duration_ms: "",
  total_api_duration_ms: "",
  rate_5h: "",
  rate_5h_reset: "",
  rate_7d: "",
  rate_7d_reset: "",
  context_window_size: "",
  session_id: "",
  transcript_path: "",
};

/** 1 つの値を shell 版の変数に入る形にする (tostring → タブ・改行を空白 → @tsv の \ の倍化) */
const field = (v: J): string => jqToString(v).replace(/[\t\n\r]/g, " ").replaceAll("\\", "\\\\");

export function parseInput(text: string): Fields {
  // shell 版は `input=$(cat)` から echo で jq に渡す。前後の空白だけの入力は jq に何も渡らないのと同じ
  let root: J;
  try {
    if (text.trim() === "") return { ...EMPTY };
    root = JSON.parse(text) as J;
  } catch {
    return { ...EMPTY };
  }
  try {
    const f: Fields = {
      current_dir: field(alt(path(root, "workspace", "current_dir"), path(root, "cwd"))),
      model: field(alt(path(root, "model", "display_name"), "")),
      vim_mode: field(alt(path(root, "vim", "mode"), "")),
      effort_level: field(alt(path(root, "effort", "level"), "")),
      session_name: field(alt(path(root, "session_name"), "")),
      thinking_enabled: field(path(root, "thinking", "enabled")),
      fast_mode: field(path(root, "fast_mode")),
      agent_name: field(alt(path(root, "agent", "name"), "")),
      ctx_used_pct: field(alt(path(root, "context_window", "used_percentage"), "")),
      output_style: field(alt(path(root, "output_style", "name"), "")),
      cc_version: field(alt(path(root, "version"), "")),
      native_pr_number: field(alt(path(root, "pr", "number"), "")),
      native_pr_review: field(alt(path(root, "pr", "review_state"), "")),
      project_dir: field(alt(path(root, "workspace", "project_dir"), "")),
      total_duration_ms: field(alt(path(root, "cost", "total_duration_ms"), 0)),
      total_api_duration_ms: field(alt(path(root, "cost", "total_api_duration_ms"), 0)),
      rate_5h: field(alt(path(root, "rate_limits", "five_hour", "used_percentage"), "")),
      rate_5h_reset: field(alt(path(root, "rate_limits", "five_hour", "resets_at"), "")),
      rate_7d: field(alt(path(root, "rate_limits", "seven_day", "used_percentage"), "")),
      rate_7d_reset: field(alt(path(root, "rate_limits", "seven_day", "resets_at"), "")),
      context_window_size: field(alt(path(root, "context_window", "context_window_size"), 0)),
      session_id: field(alt(path(root, "session_id"), "unknown")),
      transcript_path: field(alt(path(root, "transcript_path"), "")),
    };
    // current_usage の 4 項目は shell 版も取るだけで使っていないが、型が違えば jq ごと落ちるのは同じにする
    for (const k of ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]) {
      path(root, "context_window", "current_usage", k);
    }
    // jq の `// empty` は false も空にするので、生で読んで "null" だけ空にする
    if (f.thinking_enabled === "null") f.thinking_enabled = "";
    if (f.fast_mode === "null") f.fast_mode = "";
    return f;
  } catch (e) {
    if (e instanceof JqError) return { ...EMPTY };
    throw e;
  }
}

/** jq 互換の読み方を他の所 (ccx-agent / kaneo / akapen の JSON) でも使う */
export { path as jqPath, alt as jqAlt, JqError, type J };
