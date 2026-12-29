// 28 個の event の入口 (shell 版 hook-scripts/<Event>.sh)。どれも payload をマスクしてから収集に送る。
// 個別の event ごとに送信を書くと送る前のマスクを 28 か所に複製することになるので、送信は collect-send に集めている。
// SessionStart は resume で akapen の文書を戻し、SessionEnd は akapen-gc でセッションの後片付けをする。それ以外は送るだけ。
import { closeSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { Ctx, Handler } from "../../../core/io.ts";
import { homeOf } from "../../../core/proc.ts";
import { chompAll } from "../../../core/shell-env.ts";
import { akapenGc } from "./akapen-gc.ts";
import { collectSend, isoSecondsUtc } from "./collect-send.ts";

type Env = Readonly<Record<string, string | undefined>>;

/** Claude Code の hook の event。順は spec/lib/targets.ts の SHELL_HOOKS と同じ */
export const EVENT_NAMES = [
  "ConfigChange",
  "CwdChanged",
  "Elicitation",
  "ElicitationResult",
  "FileChanged",
  "InstructionsLoaded",
  "Notification",
  "PermissionDenied",
  "PostCompact",
  "PostToolBatch",
  "PostToolUse",
  "PostToolUseFailure",
  "PreCompact",
  "PreToolUse",
  "SessionEnd",
  "SessionStart",
  "Setup",
  "Stop",
  "StopFailure",
  "SubagentStart",
  "SubagentStop",
  "TaskCompleted",
  "TaskCreated",
  "TeammateIdle",
  "UserPromptExpansion",
  "UserPromptSubmit",
  "WorktreeCreate",
  "WorktreeRemove",
] as const;

/** INPUT=$(cat) (末尾の改行は落ちる) */
const readInput = async (ctx: Ctx) => chompAll(await ctx.stdin());

/**
 * `jq -r '.<key> // empty'` を $(...) で受けた値。読めない・無い・null・false は undefined。
 * 文字列以外は jq -r が書く形 (数はそのまま、object は字下げした JSON)
 */
function jqField(input: string, key: string): string | undefined {
  let v: unknown;
  try {
    v = JSON.parse(input);
  } catch {
    return undefined;
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) return undefined;
  const x = (v as Record<string, unknown>)[key];
  if (x === undefined || x === null || x === false) return undefined;
  const s = typeof x === "string" ? x : typeof x === "object" ? JSON.stringify(x, null, 2) : String(x);
  return chompAll(s);
}

/** hook の log (~/.claude/akapen-gc.log) を追記で開く。開けなければ sh と同じく stderr に書いて undefined */
function openLog(ctx: Ctx): number | undefined {
  const log = join(homeOf(ctx.env), ".claude", "akapen-gc.log");
  try {
    return openSync(log, "a");
  } catch (e) {
    ctx.err(`cc-runtime: cannot create ${log}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}\n`);
    return undefined;
  }
}

const write = (fd: number, s: string) => {
  try {
    writeSync(fd, s);
  } catch {
    // log に書けなくても hook は止めない
  }
};

/** 送るだけの入口 (shell 版は `exec collect-send.sh`。引数は渡さず stdin だけを継ぐ) */
const sendOnly: Handler = async (ctx) => {
  await collectSend(await readInput(ctx), ctx.env);
  return 0;
};

/**
 * `timeout 10 akapen restore <id>`。timeout は自分の process group を作り、時間切れで group ごと TERM を送る。
 * 同じく別の group で起こし、10 秒で group に TERM を送る (KILL はしない。timeout も送らない)
 */
async function akapenRestore(akapen: string, sessionId: string, fd: number, env: Env): Promise<void> {
  try {
    const p = Bun.spawn([akapen, "restore", sessionId], {
      argv0: "akapen",
      env: { ...env },
      stdin: "inherit",
      stdout: fd,
      stderr: fd,
      detached: true,
    });
    const timer = setTimeout(() => {
      try {
        process.kill(-p.pid, "SIGTERM");
      } catch {
        // もう居ない
      }
    }, 10_000);
    await p.exited;
    clearTimeout(timer);
  } catch {
    // 走らせられなくても SessionStart は止めない
  }
}

/**
 * SessionStart: resume のときは、SessionEnd (akapen-gc) が登録を外した akapen の文書を戻す。
 * SessionStart の stdout は model の context に入るので、restore の出力は log に逃がす
 */
const sessionStart: Handler = async (ctx) => {
  const input = await readInput(ctx);
  await collectSend(input, ctx.env);
  const source = jqField(input, "source");
  const sessionId = jqField(input, "session_id");
  if (source !== "resume" || !sessionId) return 0;
  const akapen = Bun.which("akapen", { PATH: ctx.env.PATH ?? "" });
  const fd = openLog(ctx);
  if (fd === undefined) return 0;
  try {
    if (akapen === null) {
      write(fd, `${isoSecondsUtc()}\t${sessionId}\trestore skipped: akapen is not on the hook PATH\n`);
    } else {
      write(fd, `${isoSecondsUtc()}\t${sessionId}\trestore\n`);
      await akapenRestore(akapen, sessionId, fd, ctx.env);
    }
  } finally {
    closeSync(fd);
  }
  return 0;
};

/**
 * SessionEnd: akapen-wait-comment (と旧 1 文書モードの akapen) をセッションと一緒に閉じ、akapen serve に登録した文書も外す
 * (resume で SessionStart が restore する)。akapen serve 自体はホストの全セッションのものなので止めない。
 * 閉じるのはこのセッションが起動・登録したものだけ (判定は akapen-gc.ts)
 */
const sessionEnd: Handler = async (ctx) => {
  const input = await readInput(ctx);
  await collectSend(input, ctx.env);
  const sessionId = jqField(input, "session_id");
  const cwd = jqField(input, "cwd");
  if (!sessionId) return 0;
  const fd = openLog(ctx);
  if (fd === undefined) return 0;
  try {
    write(fd, `${isoSecondsUtc()}\t${sessionId}\tsession\n`);
    // akapen-gc (Python) の stdout はファイルに向くと溜まって最後に出る。stderr は行ごとにすぐ出る
    const outLines: string[] = [];
    await akapenGc(sessionId, cwd || undefined, ctx.env, {
      out: (l) => outLines.push(`${l}\n`),
      err: (l) => write(fd, `${l}\n`),
    });
    if (outLines.length > 0) write(fd, outLines.join(""));
  } finally {
    closeSync(fd);
  }
  return 0;
};

/** event 名 → 入口。index.ts が `event:<Name>` で登録する */
export const EVENT_HOOKS: Readonly<Record<(typeof EVENT_NAMES)[number], Handler>> = Object.fromEntries(
  EVENT_NAMES.map((name) => [name, name === "SessionStart" ? sessionStart : name === "SessionEnd" ? sessionEnd : sendOnly]),
) as Record<(typeof EVENT_NAMES)[number], Handler>;
