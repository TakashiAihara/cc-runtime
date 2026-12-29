// hook の結果 (exit code / stdout / stderr / 所要時間 / 受けた signal) を収集基盤に送るラッパー。shell 版 hook-scripts/hook-run。
// settings.json の command を `cc-runtime hook hook-run '<元のコマンド文字列>'` に包んで使う。
//
// Claude Code から見える挙動 (stdout / stderr / exit code / signal での終わり方) は変えない。
// Claude Code は hook を `/bin/sh -c` で走らせるので、元のコマンドも sh -c で走らせる
// (bash -c にすると dash では通らない構文が通り、手元だけで動く hook が混ざる)。
// 出力はファイルに溜めて、終わってから byte 単位でそのまま返す。
// 送信は切り離したプロセス (別の session / process group) でやる: Claude Code は stdout / stderr の pipe が閉じるまで待つので、
// 送信が pipe を握ったままだと hook が遅く見える。group を分けるのは、Claude Code が hook の group を KILL しても送信が巻き込まれず、
// 作業場所が残らないようにするため。
//
// 渡されたコマンドを走らせられない状態 (引数違い) は黙って素通りさせず exit 2 で止める。
// 記録が取れないだけの状態 (送信失敗) は hook の結果を変えない。
import { closeSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
import type { Handler } from "../../../core/io.ts";
import { selfCommand } from "../../../core/self.ts";
import { pyTryLoads, WALKED_MAX_DEPTH } from "../../../core/py-json-loads.ts";
import { isDict, PyNum, type PyVal } from "../../../core/py-value.ts";
import { jqCompact } from "./collect-jq.ts";
import { collectSend } from "./collect-send.ts";

type Env = Readonly<Record<string, string | undefined>>;

/** wrapper が受けて記録する signal (shell 版の trap と同じ 3 つ) */
const TRAPPED = { TERM: "SIGTERM", INT: "SIGINT", HUP: "SIGHUP" } as const;
type Trapped = keyof typeof TRAPPED;

/** record に入れる出力の上限 (byte)。2048 byte への切り詰めはマスクの後に collect-send がやる */
const HEAD_BYTES = 262144;

/** 送り手 (hook-run:send) に渡す、親で決まった値 */
type Meta = {
  cmd: string;
  ec: number;
  sig: Trapped | null;
  durationMs: number;
  startMs: number;
};

const int = (n: number): PyNum => new PyNum(String(n), n, false);

const signum = (name: string): number => osConstants.signals[name as NodeJS.Signals] ?? 0;

/** Bun の signalCode (名前か番号) を名前と番号にする */
function signalOf(code: NodeJS.Signals | number | null): { name: NodeJS.Signals; num: number } | null {
  if (code === null) return null;
  if (typeof code === "number") {
    const name = (Object.keys(osConstants.signals) as NodeJS.Signals[]).find((k) => osConstants.signals[k] === code);
    return name === undefined ? null : { name, num: code };
  }
  return { name: code, num: signum(code) };
}

/** shell の `sh`。PATH に無ければ /bin/sh */
const shPath = (env: Env): string => Bun.which("sh", { PATH: env.PATH ?? "" }) ?? "/bin/sh";

/** fd に全部書く。読み手が居なければ (EPIPE) 諦める。pipe が詰まっていれば (EAGAIN) 待って続ける */
function writeAll(fd: number, buf: Uint8Array): void {
  let off = 0;
  while (off < buf.length) {
    try {
      off += writeSync(fd, buf, off, buf.length - off);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EAGAIN") {
        Bun.sleepSync(1);
        continue;
      }
      return;
    }
  }
}

/** ファイルの先頭 n byte */
function headBytes(path: string, n: number): Uint8Array {
  const fd = openSync(path, "r");
  try {
    const buf = new Uint8Array(n);
    let got = 0;
    while (got < n) {
      const r = readSync(fd, buf, got, n - got, null);
      if (r === 0) break;
      got += r;
    }
    return buf.subarray(0, got);
  } finally {
    closeSync(fd);
  }
}

/** 子の終わり方を自分の終わり方にする: signal で死んだなら同じ signal で死ぬ */
async function dieLike(sig: NodeJS.Signals, fallback: number): Promise<number> {
  process.kill(process.pid, sig);
  // 既定の動作に戻してあるので、ここで死ぬ。届かなかったときだけ exit code で返す
  await Bun.sleep(1000);
  return fallback;
}

/**
 * 作業場所を作れないとき: shell 版は `exec sh -c "$CMD"` で包まずに走らせる。
 * exec はできないので、stdin / stdout / stderr を継いで走らせ、子の終わり方 (exit code / signal) をそのまま写す。
 * group への signal は子が自分で受けるので、wrapper は受けても死なずに子を待つ
 */
async function runUnwrapped(cmd: string, env: Env): Promise<number> {
  const noop = () => {};
  for (const s of Object.values(TRAPPED)) process.on(s, noop);
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn([shPath(env), "-c", cmd], { argv0: "sh", env: { ...env }, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    await child.exited;
  } finally {
    for (const s of Object.values(TRAPPED)) process.off(s, noop);
  }
  const died = signalOf(child.signalCode);
  if (died !== null) return await dieLike(died.name, 128 + died.num);
  return child.exitCode ?? 1;
}

export const hookRun: Handler = async (ctx) => {
  if (ctx.argv.length !== 1) {
    ctx.err("usage: hook-run <command>\n");
    return 2;
  }
  const cmd = ctx.argv[0]!;
  const env = ctx.env;

  let dir: string;
  try {
    dir = mkdtempSync(join(env.TMPDIR || "/tmp", "hook-run."));
  } catch {
    return await runUnwrapped(cmd, env);
  }

  // shortcut: stdin を読んでいる間や子を起こす前の signal では作業場所が残る (shell 版と同じ)。残骸が問題になったら先に後始末を張る
  // stdin は Ctx を通さず byte のまま読む (Ctx は文字列にするので NUL や不正な UTF-8 が化ける)
  const input = process.stdin.isTTY ? new Uint8Array() : await Bun.stdin.bytes();
  const inPath = join(dir, "in");
  const outPath = join(dir, "out");
  const errPath = join(dir, "err");
  writeFileSync(inPath, input);

  const startMs = Date.now();
  let sig: Trapped | null = null;
  let ignoring = false;
  const handlers = Object.fromEntries(
    (Object.keys(TRAPPED) as Trapped[]).map((k) => [
      k,
      () => {
        if (!ignoring) sig = k;
      },
    ]),
  ) as Record<Trapped, () => void>;
  for (const k of Object.keys(TRAPPED) as Trapped[]) process.on(TRAPPED[k], handlers[k]);

  // 子は前面で走らせ、wrapper と同じ process group に置く。Claude Code は hook の group に TERM を送り 5 秒後に KILL を送るので、
  // group を分けると wrapper を介した hook だけ止まり方が変わる。group への signal は子が自分で受け、wrapper は受けたことだけを残す。
  // 子の stdin / stdout / stderr はファイル (直に走らせたときと違い pipe ではない。shell 版と同じ)
  let ec: number;
  const inFd = openSync(inPath, "r");
  const outFd = openSync(outPath, "w");
  const errFd = openSync(errPath, "w");
  try {
    const child = Bun.spawn([shPath(env), "-c", cmd], { argv0: "sh", env: { ...env }, stdin: inFd, stdout: outFd, stderr: errFd });
    await child.exited;
    ec = child.exitCode ?? 128 + (signalOf(child.signalCode)?.num ?? 0);
  } catch {
    // sh を起こせなかった。shell 版の「command not found」と同じ 127
    ec = 127;
  } finally {
    closeSync(inFd);
    closeSync(outFd);
    closeSync(errFd);
  }
  const durationMs = Date.now() - startMs;
  // 子と同時に届いた group の signal を拾いきってから、以後の signal は無視する (shell 版の trap '' TERM INT HUP)。
  // 出力を返している最中に signal で死ぬと出力が欠ける。直に走らせた hook はこの時点で終わっていて、全文が届いていた
  await new Promise((r) => setTimeout(r, 0));
  ignoring = true;

  writeAll(1, readFileSync(outPath));
  writeAll(2, readFileSync(errPath));

  const meta: Meta = { cmd, ec, sig, durationMs, startMs };
  try {
    writeFileSync(join(dir, "meta.json"), JSON.stringify(meta));
    // 送り手は別の session (process group) に置き、終わりを待たない。送り手は送り終えたら作業場所を消す
    const sender = Bun.spawn([...selfCommand(), "hook", "hook-run:send", dir], {
      env: { ...env },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      detached: true,
    });
    sender.unref();
  } catch {
    // 送れないだけ。hook の結果は変えない
    rmSync(dir, { recursive: true, force: true });
  }

  for (const k of Object.keys(TRAPPED) as Trapped[]) process.off(TRAPPED[k], handlers[k]);
  // 子が wrapper の受けた signal で死んだなら、wrapper も同じ signal で死ぬ (Claude Code が直接走らせたときと同じ形で見える)。
  // shortcut: wrapper が signal を受けていないのに子が自分に signal を送って死んだ場合は、signal 死でなく exit 128+N で終わる。
  // Claude Code がその違いを区別するようになったら子の死に方を再現する
  // sig は signal の handler が書き換える。TS の絞り込みが null に固定しないよう、関数越しに読む
  const got = ((): Trapped | null => sig)();
  if (got !== null && ec === 128 + signum(TRAPPED[got])) return await dieLike(TRAPPED[got], ec);
  return ec;
};

/**
 * 切り離された送り手 (`cc-runtime hook hook-run:send <作業場所>`)。record を組み立てて collect-send に渡し、作業場所を消す。
 * hook-run だけが起こす内部の口
 */
export const hookRunSend: Handler = async (ctx) => {
  const dir = ctx.argv[0];
  if (!dir) return 2;
  try {
    const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as Meta;
    const dec = new TextDecoder("utf-8");
    // 入力が JSON の object でなければ識別子は null (jq の try fromjson catch null)
    // shell 版の jq の fromjson は桁の多い整数も読むので、桁の上限は掛けない (id が null になる)。
    // ただし拾う key (session_id など) の値そのものが 4300 桁を越える整数だと、record は collectSend の読み直し
    // (桁の上限あり) で落ち、record ごと送られない
    const parsed = pyTryLoads(dec.decode(readFileSync(join(dir, "in"))), { depth: WALKED_MAX_DEPTH, digits: Number.POSITIVE_INFINITY });
    const i = isDict(parsed) ? parsed : new Map<string, PyVal>();
    const pick = (k: string): PyVal => i.get(k) ?? null;
    // 先頭 262144 byte で切るので UTF-8 の途中で切れることがある。不正な byte は U+FFFD にして通す (jq と同じ)
    const rec = new Map<string, PyVal>();
    const set = (k: string, v: PyVal) => rec.set(k, v);
    set("_kind", "hook_result");
    set("session_id", pick("session_id"));
    set("hook_event_name", pick("hook_event_name"));
    set("tool_name", pick("tool_name"));
    set("tool_use_id", pick("tool_use_id"));
    set("command", meta.cmd);
    set("exit_code", int(meta.ec));
    set("signal", meta.sig);
    set("duration_ms", int(meta.durationMs));
    set("started_at", new Date(meta.startMs).toISOString());
    set("stdout", dec.decode(headBytes(join(dir, "out"), HEAD_BYTES)));
    set("stderr", dec.decode(headBytes(join(dir, "err"), HEAD_BYTES)));
    set("stdout_bytes", int(statSync(join(dir, "out")).size));
    set("stderr_bytes", int(statSync(join(dir, "err")).size));
    // 送信のたびにセッションの redact map を書き換えさせない。map の書き込みには lock が無く、
    // Bash 1 回で走る hook の数だけ並ぶと、モデルに見せる側の masker と競合する
    await collectSend(jqCompact(rec), { ...ctx.env, CLAUDE_REDACT_MAP: join(dir, "redact-map.json") });
  } catch {
    // record を作れなければ送らない
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return 0;
};
