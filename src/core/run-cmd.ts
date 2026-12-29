// hook が外の道具 (git / ccx / cc-pull など) を叩くときの共通の形。shell の `cmd > x 2>> y`、`$(cmd 2>&1)`、
// `timeout N cmd` を TS で同じに振る舞わせる。
//   - 道具は env の PATH で引く (shell と同じく、hook が足した PATH の先頭が効く)。見つからなければ 127
//   - 取り込む出力は一時ファイルで受ける。pipe で受けると、道具が切り離した孫が pipe を握ったまま残ったときに
//     EOF が来ず、hook が止まる (shell の $(...) も同じ穴を持つが、Claude Code を止めない方を取る)
//   - timeout は GNU timeout と同じく、期限で TERM を送って 124 を返す。孫 (git-remote-https など) も止めるよう
//     別の process group で起こし、group ごと撃つ。KILL には上げない (shell 版が `-k` 無しの `timeout` だったため)
// `timeout -k` の写しは core/proc.ts の runTimed、perl alarm の写しは agents/claude/statusline/proc.ts の capture。3 つの違いは core/proc.ts の頭に書いた
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { spawnEnv } from "./proc.ts";
import { commandV } from "./which.ts";

export type Env = Readonly<Record<string, string | undefined>>;

/** 出力の行き先。"capture" は結果に入れる。appendTo は `>> file` (開けなければ shell と同じく道具を走らせずに 1) */
export type Sink = "capture" | "ignore" | "inherit" | { appendTo: string };

export type CmdOptions = {
  env: Env;
  cwd?: string;
  stdout?: Sink;
  /** "merge" は `2>&1` (stdout と同じ先へ、順序を保って) */
  stderr?: Sink | "merge";
  /** GNU `timeout <秒>` と同じ */
  timeoutSec?: number;
};

export type CmdResult = {
  /** exit code。見つからない 127、実行できない 126、signal で死んだら 128+番号、期限切れは 124 */
  code: number;
  stdout: string;
  stderr: string;
};

/**
 * env の PATH で道具を引く (`command -v`、core/which.ts の commandV)。"/" を含む名前は確かめずにそのまま返し、
 * 起こせるかは spawn に任せる (shell が `./x` を PATH を引かずにそのまま exec するのと同じ)。
 * 以前は Bun.which で PATH の空の要素 (今のディレクトリ) を飛ばしていたので、shell 版と同じく引くよう揃えた
 */
export function which(name: string, env: Env, cwd?: string): string | undefined {
  if (name.includes("/")) return name;
  return commandV(name, env, cwd);
}

/** spawn に渡す env (undefined の key を落とす)。core/proc.ts の spawnEnv と同じもの */
const cleanEnv = spawnEnv;

function signalCode(sig: string | number | null | undefined): number {
  if (typeof sig === "number") return 128 + sig;
  if (typeof sig === "string") {
    const n = (constants.signals as Record<string, number | undefined>)[sig];
    if (n !== undefined) return 128 + n;
  }
  return 1;
}

/** 出力先の fd を用意する。後始末 (close / 一時 dir の削除) は cleanup に積む */
class Sinks {
  private readonly fds: number[] = [];
  private dir: string | undefined;
  private readonly files: Record<"out" | "err", string | undefined> = { out: undefined, err: undefined };

  open(which: "out" | "err", sink: Sink): number | "ignore" | "inherit" {
    if (sink === "ignore" || sink === "inherit") return sink;
    if (sink === "capture") {
      this.dir ??= mkdtempSync(join(tmpdir(), "cc-runtime-cmd-"));
      const p = join(this.dir, which);
      this.files[which] = p;
      const fd = openSync(p, "w");
      this.fds.push(fd);
      return fd;
    }
    const fd = openSync(sink.appendTo, "a");
    this.fds.push(fd);
    return fd;
  }

  read(which: "out" | "err"): string {
    const p = this.files[which];
    if (p === undefined) return "";
    try {
      return readFileSync(p, "utf8");
    } catch {
      return "";
    }
  }

  close(): void {
    for (const fd of this.fds.splice(0)) {
      try {
        closeSync(fd);
      } catch {
        // 閉じ済み
      }
    }
    if (this.dir !== undefined) rmSync(this.dir, { recursive: true, force: true });
  }
}

type Prepared = {
  argv: string[];
  stdio: ["ignore", number | "ignore" | "inherit", number | "ignore" | "inherit"];
  sinks: Sinks;
};

function prepare(argv: readonly string[], opts: CmdOptions): Prepared | CmdResult {
  const [name, ...args] = argv;
  if (name === undefined) return { code: 127, stdout: "", stderr: "" };
  const bin = which(name, opts.env, opts.cwd);
  if (bin === undefined) return { code: 127, stdout: "", stderr: "" };
  const sinks = new Sinks();
  try {
    const out = sinks.open("out", opts.stdout ?? "ignore");
    const errSink = opts.stderr ?? "ignore";
    const err = errSink === "merge" ? out : sinks.open("err", errSink);
    return { argv: [bin, ...args], stdio: ["ignore", out, err], sinks };
  } catch {
    // 出力先を開けない: shell の redirect の失敗と同じく、道具は走らせない
    sinks.close();
    return { code: 1, stdout: "", stderr: "" };
  }
}

function isResult(x: Prepared | CmdResult): x is CmdResult {
  return "code" in x;
}

/** 道具を 1 つ走らせて終わりを待つ */
export async function runCmd(argv: readonly string[], opts: CmdOptions): Promise<CmdResult> {
  const prep = prepare(argv, opts);
  if (isResult(prep)) return prep;
  const { sinks } = prep;
  try {
    let proc: Bun.Subprocess;
    try {
      proc = Bun.spawn(prep.argv, {
        env: cleanEnv(opts.env),
        ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
        stdio: prep.stdio,
        // timeout で孫ごと撃てるよう、期限のある道具だけ別の group (session) で起こす
        detached: opts.timeoutSec !== undefined,
      });
    } catch {
      return { code: 126, stdout: "", stderr: "" };
    }
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (opts.timeoutSec !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          process.kill(-proc.pid, "SIGTERM");
        } catch {
          proc.kill("SIGTERM");
        }
      }, opts.timeoutSec * 1000);
    }
    await proc.exited;
    clearTimeout(timer);
    const code = timedOut ? 124 : (proc.exitCode ?? signalCode(proc.signalCode));
    return { code, stdout: sinks.read("out"), stderr: sinks.read("err") };
  } finally {
    sinks.close();
  }
}

/** 期限の要らない道具を同期で走らせる (signal handler の中など、await を挟みたくないところ用) */
export function runCmdSync(argv: readonly string[], opts: Omit<CmdOptions, "timeoutSec">): CmdResult {
  const prep = prepare(argv, opts);
  if (isResult(prep)) return prep;
  const { sinks } = prep;
  try {
    let r: { exitCode: number | null; signalCode?: string | number | null | undefined };
    try {
      r = Bun.spawnSync(prep.argv, {
        env: cleanEnv(opts.env),
        ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
        stdio: prep.stdio,
      });
    } catch {
      return { code: 126, stdout: "", stderr: "" };
    }
    const code = r.exitCode ?? signalCode(r.signalCode);
    return { code, stdout: sinks.read("out"), stderr: sinks.read("err") };
  } finally {
    sinks.close();
  }
}
