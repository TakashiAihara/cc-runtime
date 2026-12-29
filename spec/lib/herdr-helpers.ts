// herdr / ccx / shell 版の判定し直しの子 (python3) の偽物と、sidebar の印の形。
// stopped-marker-clear.sh / herdr-stopped-token.sh / herdr-workspace-sid-label.sh のテストが共有する。
// 判定し直しの子を待たせるための、本物の排他を持つもの (holdHostLock) も置く。Devin の spec も使う。
// 偽物は sb.stub の上に、env で切り替える振る舞いだけを足す (記録は sb.stub が先頭で取る)。
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { envFor } from "./run.ts";
import { type Sandbox, sysbin } from "./sandbox.ts";
import { waitFor } from "./wait.ts";

/** 空きの 1 枠 (U+2800 を 2 文字)。見えない文字なので符号位置で書く */
export const BLANK = "\u2800\u2800";
/** statusline がまだ描いていない pane の 5 枠 */
export const BLANK5 = BLANK.repeat(5);
/** キャッシュの先頭の形式の印 */
export const FLAGS_FORMAT = "flags-v3";

/**
 * herdr の偽物。env で振る舞いを変える:
 *   FAKE_HERDR_FAIL=1        失敗で返す
 *   FAKE_HERDR_HANG=1 / term 30 秒固まる (term は TERM を無視する)
 *   FAKE_HERDR_SLOW_FIRST=1  この箱で最初の呼び出しだけ 1 秒かかる
 *   FAKE_HERDR_DELAY=<秒>    毎回これだけかかる
 * 終わりまで走った呼び出しは calls/herdr.done に 1 行残す (呼び手が送信を待ったかを見る)
 */
export function stubHerdr(sb: Sandbox): void {
  sb.stub("herdr", {
    body: [
      '[ -n "${FAKE_HERDR_FAIL:-}" ] && exit 1',
      'case "${FAKE_HERDR_HANG:-}" in term) trap "" TERM; exec sleep 30 ;; ?*) exec sleep 30 ;; esac',
      'n=$(cat "$SPEC_CALLS/herdr.count" 2>/dev/null || echo 0); echo $((n + 1)) > "$SPEC_CALLS/herdr.count"',
      '[ -n "${FAKE_HERDR_SLOW_FIRST:-}" ] && [ "$n" = 0 ] && sleep 1',
      'sleep "${FAKE_HERDR_DELAY:-0}"',
      'echo done >> "$SPEC_CALLS/herdr.done"',
      "exit 0",
    ].join("\n"),
  });
}

/** 終わりまで走った herdr の呼び出しの数 */
export function herdrDone(sb: Sandbox): number {
  const p = join(sb.callsDir, "herdr.done");
  return existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).length : 0;
}

/**
 * ccx の偽物。`ccx session meta set <key>=<value> <sid>` / `unset <key> <sid>` を
 * HOME/.claude/sessions/<sid>/meta/<key> の読み書きにする (本物と同じ置き場)。
 *   FAKE_CCX_HANG=1 / term  30 秒固まる (term は TERM を無視する)
 */
export function stubCcx(sb: Sandbox): void {
  sb.stub("ccx", {
    body: [
      'case "${FAKE_CCX_HANG:-}" in term) trap "" TERM; exec sleep 30 ;; ?*) exec sleep 30 ;; esac',
      'if [ "$1 $2" = "session meta" ]; then',
      '  f="$HOME/.claude/sessions/$5/meta/${4%%=*}"',
      '  case "$3" in',
      '    set) mkdir -p "${f%/*}" && printf "%s" "${4#*=}" > "$f" ;;',
      '    unset) rm -f "$HOME/.claude/sessions/$5/meta/$4" ;;',
      "  esac",
      "fi",
      "exit 0",
    ].join("\n"),
  });
}

/**
 * shell 版が判定し直しの子 (stop-continuation-guard.py) を起こす python3 の偽物。Bun 版は呼ばない。
 * 自分の session id を calls/python3.sid に書き、FAKE_PY_DELAY 秒待ってから calls/python3.done を置く
 */
export function stubGuardPython(sb: Sandbox): void {
  sb.stub("python3", {
    body: [
      // session id は stat の 6 番目。2 番目の (comm) は空白を含みうるので、最後の ") " の後から数える (4 番目)
      'sed \'s/.*) //\' /proc/$$/stat 2>/dev/null | cut -d " " -f 4 > "$SPEC_CALLS/python3.sid"',
      'sleep "${FAKE_PY_DELAY:-0}"',
      'echo done >> "$SPEC_CALLS/python3.done"',
    ].join("\n"),
  });
}

export function pythonDone(sb: Sandbox): boolean {
  return existsSync(join(sb.callsDir, "python3.done"));
}

export function pythonSid(sb: Sandbox): string {
  const p = join(sb.callsDir, "python3.sid");
  return existsSync(p) ? readFileSync(p, "utf8").trim() : "";
}

/** session の印の置き場 (ccx の meta と done marker) */
export function sessionFiles(sb: Sandbox, sid: string) {
  const dir = join(sb.home, ".claude", "sessions", sid);
  return { meta: join(dir, "meta", "stopped"), archived: join(dir, "archived") };
}

/** meta/stopped を書く。null なら消す。書き方は本物の ccx の読み手に合わせ、末尾の改行は付けても付けなくてよい */
export function setMeta(sb: Sandbox, sid: string, value: string | null, trailingNewline = true): void {
  const { meta } = sessionFiles(sb, sid);
  if (value === null) {
    rmSync(meta, { force: true });
    return;
  }
  mkdirSync(join(meta, ".."), { recursive: true });
  writeFileSync(meta, trailingNewline ? `${value}\n` : value);
}

export function readMeta(sb: Sandbox, sid: string): string | null {
  const { meta } = sessionFiles(sb, sid);
  return existsSync(meta) ? readFileSync(meta, "utf8").replace(/\n$/, "") : null;
}

export function setArchived(sb: Sandbox, sid: string, on: boolean): void {
  const { archived } = sessionFiles(sb, sid);
  if (on) {
    mkdirSync(join(archived, ".."), { recursive: true });
    writeFileSync(archived, "");
  } else rmSync(archived, { force: true });
}

/** テストごとに違う pane id (/tmp の決め打ちの置き場がテストの間でぶつからないように) */
export const newPaneId = (): string => `wT:p${Math.floor(Math.random() * 1e9)}`;

/**
 * pane ごとに /tmp に置かれるファイル。名前の pane の部分は英数字以外を _ にする。
 * cache = 送った元の値の差分キャッシュ、slots = statusline が置く 5 枠、lock = 送信の直列化
 */
export function paneFiles(sid: string, pane: string) {
  const p = pane.replace(/[^A-Za-z0-9]/g, "_");
  const cache = `/tmp/claude-herdr-stopped-${sid}-${p}`;
  return { cache, lock: `${cache}.lock`, slots: `/tmp/claude-herdr-slots-${sid}-${p}` };
}

/** /tmp の決め打ちの置き場を後で消すよう箱に登録する */
export function registerPaneFiles(sb: Sandbox, sid: string, pane: string) {
  const f = paneFiles(sid, pane);
  for (const p of [f.cache, f.lock, f.slots]) sb.cleanupLater(p);
  return f;
}

/** herdr に送る $flags と st の argv */
export function flagsArgv(pane: string, icon: string, st: number, opts: { scope?: string; slots?: string } = {}): string[] {
  const scope = opts.scope ?? BLANK;
  const slots = opts.slots ?? BLANK5;
  return ["pane", "report-metadata", pane, "--source", "flags", "--token", `flags=${icon}${scope}${slots}`, "--token", `st=${st}`];
}

/** 差分キャッシュの中身 (形式の印 / meta の生の文字列 / archived の有無 / 5 枠) */
export function cacheText(meta: string, archived: boolean, slots: string = BLANK5): string {
  return `${FLAGS_FORMAT}\n${meta}\n${archived ? 1 : 0}\n${slots}`;
}

export function readIfExists(p: string): string | null {
  return existsSync(p) ? readFileSync(p, "utf8") : null;
}

/** 判定し直しの子が取るホスト 1 本の排他のファイル (Claude Code と Devin の子が共有する) */
function hostLockPath(sb: Sandbox): string {
  return join(sb.home, ".cache", "claude-config", "stop-guard-rejudge.lock");
}

/**
 * ホスト 1 本の排他 (flock(2)) を seconds 秒持つプロセスを起こし、取れてから返す (bash の hold_host_lock)。
 * 1 プロセスで持つので、pid を kill すれば放れる。HOME は箱なので、残っても dispose が止める。
 * exited は抜けた時刻 (performance.now())
 */
export async function holdHostLock(sb: Sandbox, seconds: number): Promise<{ pid: number; exited: Promise<number> }> {
  const lock = hostLockPath(sb);
  mkdirSync(dirname(lock), { recursive: true });
  const ready = sb.path(`hostlock-ready-${performance.now()}`);
  const proc = Bun.spawn(
    [
      join(sysbin(), "python3"),
      "-c",
      'import fcntl,sys,time; f=open(sys.argv[1],"a"); fcntl.flock(f,fcntl.LOCK_EX); open(sys.argv[2],"w").close(); time.sleep(float(sys.argv[3]))',
      lock,
      ready,
      String(seconds),
    ],
    { env: envFor(sb, {}), stdin: "ignore", stdout: "ignore", stderr: "ignore" },
  );
  const exited = proc.exited.then(() => performance.now());
  if (!(await waitFor(() => existsSync(ready), 5000, 20))) throw new Error("ホストの排他を取れない");
  return { pid: proc.pid, exited };
}
