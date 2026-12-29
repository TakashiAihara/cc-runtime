// SessionStart: Bash tool の TMPDIR を <base>/claude-<uid>/tmp/<session id> に向け (CLAUDE_ENV_FILE に書く)、
// もう動いていないセッションの一時ファイルを裏で掃く (session-tmp-gc.ts)。
//
// TMPDIR が無いと、テストの mktemp / os.tmpdir() はみな /tmp 直下に書き、どのセッションのものか分からず誰も消さない
// (開発機で 14,052 件 / 2.6 GB)。セッションの名前のディレクトリの下なら、ta-session-done が空にし、
// sweep がセッションの終わった後に消す。harness のセッションのディレクトリの中ではなく隣に置くのは、
// そちらのパスが約 119 バイトで AF_UNIX の 108 バイトの上限を越えるため。
//
// Linux だけ。/proc が無いと sweep は生死を見分けられず走らないので、macOS の私用の /var/folders から
// TMPDIR を外すと共有の /tmp に積もるだけになる。
//
// CLAUDE_CODE_TMPDIR は harness が今使う基点 (CLAUDE_CODE_TMPDIR → TMPDIR → /tmp) で書き出す。Bash tool から起動した
// `claude` が TMPDIR を継いでこのセッションの下に木を作らないように (done が動いている子のファイルまで消す)。
import { accessSync, appendFileSync, constants, mkdirSync, openSync, closeSync, readdirSync, utimesSync } from "node:fs";
import { posix } from "node:path";
import { isDir } from "../../../core/fsx.ts";
import type { Handler } from "../../../core/io.ts";
import { str, parseJson } from "../../../core/payload.ts";
import { currentUid } from "../../../core/uid.ts";
import { homeOf, selfCommand, spawnDetached } from "../../../core/proc.ts";
import { sweepMain } from "./session-tmp-gc.ts";
import { isLowerUuid } from "../../../core/session-id.ts";

/** 切り離した sweep の入口 (settings.json からは呼ばない) */
const SWEEP = "__sweep";


const stamp = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

/** 毎回 source されるので、値の ' は閉じて escape して開き直す (shell として走らせない) */
const sq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** symlink を辿らずに . / .. と重ねた / と末尾の / を畳む (realpath -m -s、os.path.normpath と同じ) */
export function normalizeBase(base: string): string {
  const n = posix.normalize(base);
  return n.length > 1 ? n.replace(/\/+$/, "") : n;
}

function touch(p: string): void {
  try {
    const t = new Date();
    utimesSync(p, t, t);
  } catch {
    // 先に消えた
  }
}

export const sessionTmpdir: Handler = async (ctx) => {
  const env = ctx.env;
  if (ctx.argv[0] === SWEEP) return sweepMain(env);

  const proc = env.SESSION_TMP_GC_PROC || "/proc";
  try {
    accessSync(`${proc}/self/stat`, constants.R_OK);
  } catch {
    await ctx.stdin();
    return 0;
  }
  const input = parseJson(await ctx.stdin());
  const log = env.SESSION_TMP_GC_LOG || `${homeOf(env)}/.claude/session-tmp-gc.log`;
  const logLine = (msg: string) => {
    try {
      appendFileSync(log, `${stamp()} session-tmpdir: ${msg}\n`);
    } catch {
      // log も書けない
    }
  };
  // harness・session-tmp-gc と同じ順。空の値は無いものとして扱う
  const rawBase = env.CLAUDE_CODE_TMPDIR || env.TMPDIR || "/tmp";
  if (!rawBase.startsWith("/")) {
    logLine(`base ${rawBase} is not an absolute path, TMPDIR not set and the sweep skipped`);
    return 0;
  }
  const base = normalizeBase(rawBase);
  const uid = currentUid();
  if (!env.SESSION_TMP_GC_ROOT && uid === undefined) {
    // uid が取れないと claude-<uid> を決められない。0 (root の置き場) を当て推量しない
    logLine("cannot tell the uid, TMPDIR not set and the sweep skipped");
    return 0;
  }
  const root = env.SESSION_TMP_GC_ROOT || `${base}/claude-${uid}`;

  let sid = str(input, "session_id") ?? "";
  if (!isLowerUuid(sid)) sid = "";
  const t = `${root}/tmp/${sid}`;

  if (sid !== "") {
    // sweep が見る前に自分のディレクトリに触る: 長く idle した後に resume したセッションは古いディレクトリを持ち、
    // 別のセッションが起こした sweep はこちらの id を知らない。sweep は消す直前に上の mtime をもう一度見る
    let parents: string[] = [];
    try {
      parents = readdirSync(root).filter((n) => n.startsWith("-"));
    } catch {
      // root がまだ無い
    }
    for (const p of parents) {
      const d = `${root}/${p}/${sid}`;
      if (isDir(d)) touch(d);
    }
    if (isDir(t)) touch(t);
  }

  const envFile = env.CLAUDE_ENV_FILE ?? "";
  if (envFile !== "") {
    if (sid === "") {
      logLine("no uuid session id in the hook input, TMPDIR not set");
    } else {
      let made = true;
      try {
        mkdirSync(t, { recursive: true });
      } catch {
        made = false;
      }
      if (made) {
        try {
          appendFileSync(envFile, `export TMPDIR=${sq(t)} CLAUDE_CODE_TMPDIR=${sq(base)}\n`);
        } catch {
          // env file に書けない。TMPDIR は向かないだけ
        }
      } else {
        logLine(`cannot create ${t}`);
      }
    }
  }

  // sweep は切り離して走らせ、出力は log に足す。log を開けなければ sweep も起こさない (shell 版と同じ)
  let fd: number | undefined;
  try {
    fd = openSync(log, "a");
  } catch {
    fd = undefined;
  }
  if (fd !== undefined) {
    // sweep の root は session-tmp-gc と同じ決め方 (SESSION_TMP_GC_ROOT → 基点/claude-<uid>)。env で渡る
    await spawnDetached([...selfCommand(), "hook", "session-tmpdir", SWEEP], { env, newSession: false, outFd: fd });
    closeSync(fd);
  }
  return 0;
};
