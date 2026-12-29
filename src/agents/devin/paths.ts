// Devin の hook が書く置き場。Devin の session (slug の id) の状態は ~/.claude ではなく
// ${XDG_STATE_HOME:-~/.local/state}/devin/ に置く (/tmp ではなく永続の置き場。再起動後も残る)。
import { join } from "node:path";
import { homeOf } from "../../core/proc.ts";

type Env = Readonly<Record<string, string | undefined>>;

/** ${XDG_STATE_HOME:-~/.local/state}/devin。XDG_STATE_HOME が空なら無いのと同じに扱う */
export function devinStateDir(env: Env): string {
  const xdg = env.XDG_STATE_HOME;
  return join(xdg !== undefined && xdg !== "" ? xdg : join(homeOf(env), ".local", "state"), "devin");
}

/** session id の marker の置き場: <state>/devin/session-id/ */
export function sessionIdMarkerDir(env: Env): string {
  return join(devinStateDir(env), "session-id");
}

/**
 * ファイル名に入れる値: 英数字と _ . - 以外を _ にする。u flag で code point ごとに数える (絵文字は _ 1 つ。Python の re.sub と同じ)
 */
export function sanitize(s: string): string {
  return s.replace(/[^A-Za-z0-9_.-]/gu, "_");
}

/** done marker (🏁) の flag の置き場: <state>/devin/session-done/<sid>。sid は devin-session-done と同じ規則で名前にする。. と .. は undefined */
export function sessionDoneFlagPath(env: Env, sid: string): string | undefined {
  const name = sanitize(sid);
  if (name === "." || name === "..") return undefined;
  return join(devinStateDir(env), "session-done", name);
}

/**
 * Devin の sessions.db。CHISEL_SESSION_DB → DEVIN_SESSIONS_DIR/cli/sessions.db → ${XDG_DATA_HOME:-~/.local/share}/devin/cli/sessions.db
 * (空の値は無いのと同じに扱う)
 */
export function sessionsDbPath(env: Env): string {
  if (env.CHISEL_SESSION_DB) return env.CHISEL_SESSION_DB;
  if (env.DEVIN_SESSIONS_DIR) return join(env.DEVIN_SESSIONS_DIR, "cli", "sessions.db");
  const data = env.XDG_DATA_HOME || join(homeOf(env), ".local", "share");
  return join(data, "devin", "cli", "sessions.db");
}

/**
 * session ごとの状態のファイル: <state>/devin/<kind>/<sid>。sid は名前に使うので sanitize する
 * (hook herdr の session-stopped / session-ended / last-active / posttool-report など)
 */
export function devinStateFile(env: Env, kind: string, sid: string): string {
  // join で繋ぐと "." / ".." / 空の sid が親の dir に畳まれるので、python 版 (os.path.join) と同じく文字列で繋ぐ
  return `${join(devinStateDir(env), kind)}/${sanitize(sid)}`;
}
