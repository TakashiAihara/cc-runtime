// hook を外から叩くための箱。1 テスト 1 箱で、HOME / TMPDIR / PATH / env を全部ここで決める。
//
// 親セッションの env は継がない。継ぐとテストが渡し忘れた値 (CLAUDE_CODE_SESSION_ID /
// HERDR_PANE_ID / TMUX) をセッションが満たし、セッション内では通って素のシェルと CI でだけ落ちる。
// 本物への書き込みも起こす (claude-md/negative-control.md)。
//
// PATH は「偽物の bin」→「system の道具だけを集めた bin」の順。/usr/local/bin や ~/.local/bin は
// 入れない: そこには herdr / ccx / claude / akapen など本物に書く道具がいる。それらは偽物を置いた
// ときだけ見え、置かなければ「入っていない機械」として振る舞う。
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { REPO } from "./repo.ts";
import { IMPL } from "./targets.ts";

// system の bin から外すもの。外の世界に触る道具と、個人の道具が紛れ込んだときの保険
const DENY = new Set([
  "curl", "wget", "ssh", "scp", "sftp", "nc", "ncat", "netcat", "socat", "telnet", "rsync",
  "gh", "claude", "herdr", "ccx", "ccx-agent", "akapen", "kaneo", "fuda", "devin", "rtk", "cswap",
  "ntfy", "infisical", "notify-send", "osascript", "open", "xdg-open", "sudo", "su", "shutdown", "reboot",
]);

// system の道具の置き場。macOS では jq / python3 が MacPorts (/opt/local/bin) や Homebrew にいるので、
// いまの PATH から名前で引いて足す
const SYSTEM_DIRS = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const EXTRA_TOOLS = ["jq", "python3", "perl", "git", "bash", "realpath", "timeout", "flock"];

let sysbinCache: string | undefined;

const myUid = (): number => (typeof process.getuid === "function" ? process.getuid() : -1);

/**
 * 使い回してよい sysbin の置き場か。共有の /tmp では別のユーザーが同じ名前の dir を先に作り、
 * 毒入りの道具への symlink を並べておける (CWE-377)。symlink でない本物の dir で、自分の uid のもの、
 * group / other が書けず、作り終えた印 (.ready) があるときだけ使う
 */
export function isSafeCacheDir(dir: string): boolean {
  try {
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    const uid = myUid();
    if (uid >= 0 && st.uid !== uid) return false;
    if ((st.mode & 0o022) !== 0) return false;
    const ready = lstatSync(join(dir, ".ready"));
    return ready.isFile() && (uid < 0 || ready.uid === uid);
  } catch {
    return false;
  }
}

/** 中身を変えたら置き場の名前も変わるように、system の道具の名前の一覧と、PATH から引く道具の実体を key に混ぜる */
function sysbinKey(): string {
  const h = new Bun.CryptoHasher("sha256");
  h.update([process.env.PATH ?? "", ...EXTRA_TOOLS, ...[...DENY].sort()].join("\0"));
  for (const src of SYSTEM_DIRS) {
    h.update(`\0dir:${src}\0`);
    try {
      h.update(readdirSync(src).sort().join("\0"));
    } catch {
      // 無い dir
    }
  }
  for (const name of EXTRA_TOOLS) h.update(`\0tool:${name}=${resolveFromPath(name) ?? ""}`);
  return h.digest("hex").slice(0, 12);
}

/** 作りかけのまま残った .work-* を消す (kill で止められた実行が残したもの)。自分のもので 10 分より古いものだけ */
function sweepStaleWork(prefix: string): void {
  const base = tmpdir();
  let names: string[];
  try {
    names = readdirSync(base);
  } catch {
    return;
  }
  const uid = myUid();
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.includes(".work-")) continue;
    const p = join(base, name);
    try {
      const st = lstatSync(p);
      if (!st.isDirectory() || (uid >= 0 && st.uid !== uid)) continue;
      if (Date.now() - st.mtimeMs < 10 * 60_000) continue;
      rmSync(p, { recursive: true, force: true });
    } catch {
      // 並走する別の実行が先に消した
    }
  }
}

function fillSysbin(work: string): void {
  for (const src of SYSTEM_DIRS) {
    if (!existsSync(src)) continue;
    for (const name of readdirSync(src)) {
      if (DENY.has(name) || existsSync(join(work, name))) continue;
      try {
        symlinkSync(join(src, name), join(work, name));
      } catch {
        // 同名の衝突や読めないものは飛ばす
      }
    }
  }
  for (const name of EXTRA_TOOLS) {
    if (existsSync(join(work, name))) continue;
    const found = resolveFromPath(name);
    if (found) symlinkSync(found, join(work, name));
  }
  writeFileSync(join(work, ".ready"), "");
}

/** この実行だけで使う置き場を消す (共有の置き場を使えなかったとき) */
function removeOnExit(dir: string): void {
  process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
}

/**
 * system の道具だけを symlink で集めた bin。
 * 作るのに数百 ms かかり、テスト実行のたびに作って捨てると bun test では後始末が走らず /tmp に積もる。
 * 置き場を uid と「PATH・除外リスト・system の dir の名前の一覧」の hash で決め打ちにして、次の実行でも使い回す。
 * 決め打ちの置き場が使えない (他人のもの・他人が書ける・作りかけ) ときは、この実行だけの置き場を作る
 */
export function sysbin(): string {
  if (sysbinCache) return sysbinCache;
  const prefix = `cc-spec-sysbin-${myUid()}-`;
  const dir = join(tmpdir(), `${prefix}${sysbinKey()}`);
  if (isSafeCacheDir(dir)) {
    sysbinCache = dir;
    return dir;
  }
  sweepStaleWork(prefix);
  // 並走する別のテスト実行と取り合わないよう、別名で作ってから rename で置く (mkdtemp は 0700)
  const work = mkdtempSync(`${dir}.work-`);
  try {
    fillSysbin(work);
  } catch (e) {
    rmSync(work, { recursive: true, force: true });
    throw e;
  }
  if (!existsSync(dir)) {
    try {
      renameSync(work, dir);
    } catch {
      // 並走する別の実行が先に置いた (下で確かめる)
    }
  }
  if (isSafeCacheDir(dir)) {
    if (existsSync(work)) rmSync(work, { recursive: true, force: true });
    sysbinCache = dir;
    return dir;
  }
  // 決め打ちの置き場は使えない。作ったものをこの実行だけで使う
  if (!existsSync(work)) throw new Error(`sysbin を置けない: ${dir}`);
  removeOnExit(work);
  sysbinCache = work;
  return work;
}

function resolveFromPath(name: string): string | undefined {
  for (const d of (process.env.PATH ?? "").split(delimiter)) {
    // 作業環境が git を wrapper で包んでいることがある (rm-guard など)。.claude の下は使わない
    if (!d || d.includes("/.claude/")) continue;
    const p = join(d, name);
    if (existsSync(p)) return p;
  }
  return undefined;
}

export type StubSpec = {
  /** 呼ばれたときに stdout に出す文字列 */
  stdout?: string;
  /** 呼ばれたときに stderr に出す文字列 */
  stderr?: string;
  /** 終了コード (既定 0) */
  exit?: number;
  /** stdin を記録するか (既定 true)。stdin を閉じない呼び手に置くときは false */
  captureStdin?: boolean;
  /** 上を使わずに中身を自分で書く (sh)。呼び出しの記録は先頭で必ず取る */
  body?: string;
};

export type StubCall = {
  argv: string[];
  stdin: string;
  cwd: string;
};

export class Sandbox {
  readonly root: string;
  readonly home: string;
  readonly tmp: string;
  readonly bin: string;
  readonly callsDir: string;
  readonly env: Record<string, string>;
  private readonly extraCleanup: string[] = [];

  constructor(opts: { env?: Record<string, string>; linkClaude?: boolean } = {}) {
    this.root = mkdtempSync(join(tmpdir(), "cc-spec-"));
    this.home = join(this.root, "home");
    this.tmp = join(this.root, "tmp");
    this.bin = join(this.root, "bin");
    this.callsDir = join(this.root, "calls");
    for (const d of [this.home, this.tmp, this.bin, this.callsDir]) mkdirSync(d, { recursive: true });
    if (opts.linkClaude !== false) this.linkClaude();
    this.env = {
      HOME: this.home,
      USER: "spec",
      LOGNAME: "spec",
      SHELL: "/bin/sh",
      LANG: "C.UTF-8",
      TMPDIR: this.tmp,
      PATH: `${this.bin}${delimiter}${sysbin()}`,
      // 偽物の stub が記録を書く先
      SPEC_CALLS: this.callsDir,
      ...opts.env,
    };
  }

  /**
   * ~/.claude を本番と同じ形 (repo への symlink) にする。bin/install と同じ張り方。
   * settings.json だけは写しにする: symlink のままだと、~/.claude/settings.json を書くテストが repo の本物を書き換える
   */
  linkClaude(): void {
    const dot = join(this.home, ".claude");
    mkdirSync(dot, { recursive: true });
    // shell 版は ~/.claude/hook-scripts/ 越しに隣の script を探すので、bin/install と同じく repo へ張る。
    // Bun 版は 1 本のバイナリなので張らない (張ると shell 版に頼っていても気づけない)
    if (IMPL === "shell") {
      for (const name of ["hook-scripts", "statusline-command.sh"]) {
        const p = join(dot, name);
        if (!existsSync(p)) symlinkSync(join(REPO, name), p);
      }
    }
    const settings = join(dot, "settings.json");
    if (!existsSync(settings)) copyFileSync(join(REPO, "settings.json"), settings);
  }


  path(...parts: string[]): string {
    return join(this.root, ...parts);
  }

  write(relPath: string, content: string, mode?: number): string {
    const p = join(this.root, relPath);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, content);
    if (mode !== undefined) chmodSync(p, mode);
    return p;
  }

  /** PATH の先頭に偽物の道具を置く。呼ばれると calls/<name>.jsonl に argv / stdin / cwd を残す */
  stub(name: string, spec: StubSpec = {}): void {
    const capture = spec.captureStdin !== false;
    const log = join(this.callsDir, `${name}.jsonl`);
    const lines = [
      "#!/bin/sh",
      // stdin は先に吸う。吸わずに抜けると、書いている側が SIGPIPE で死ぬ
      capture ? '__in=$(cat; printf .); __in=${__in%.}' : "__in=",
      // jq は system のものを絶対パスで呼ぶ。jq 自体を偽物にしたテストで、記録が自分を呼び返さないように
      `${shq(join(sysbin(), "jq"))} -n -c --arg stdin "$__in" --arg cwd "$PWD" '{argv: $ARGS.positional, stdin: $stdin, cwd: $cwd}' --args -- "$@" >> ${shq(log)}`,
    ];
    if (spec.body !== undefined) {
      lines.push(spec.body);
    } else {
      if (spec.stdout !== undefined) lines.push(`printf '%s' ${shq(spec.stdout)}`);
      if (spec.stderr !== undefined) lines.push(`printf '%s' ${shq(spec.stderr)} >&2`);
      lines.push(`exit ${spec.exit ?? 0}`);
    }
    writeFileSync(join(this.bin, name), `${lines.join("\n")}\n`);
    chmodSync(join(this.bin, name), 0o755);
  }

  /** stub の呼ばれた記録。呼ばれていなければ空 */
  calls(name: string): StubCall[] {
    const log = join(this.callsDir, `${name}.jsonl`);
    if (!existsSync(log)) return [];
    return readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => {
        const o = JSON.parse(l) as { argv: string[]; stdin: string; cwd: string };
        // jq の --args は `--` も positional に入れる
        return { ...o, argv: o.argv[0] === "--" ? o.argv.slice(1) : o.argv };
      });
  }

  /** 箱の外 (/tmp 直下など、script が決め打ちで書く先) に作られるものを後で消す */
  cleanupLater(p: string): void {
    this.extraCleanup.push(p);
  }

  /**
   * 箱から切り離されて残ったプロセス (箱の HOME か SPEC_CALLS を env に持つもの) を KILL し、居なくなるまで少し待つ。
   * SPEC_CALLS も見るのは、HOME を差し替えて起こしたプロセスを漏らさないため。
   * hook が detach した送信や、偽物の道具の sleep が、消した箱に書き続けないように。/proc の無いホストでは何もしない
   */
  killStrays(maxWaitMs = 1000): void {
    const end = performance.now() + maxWaitMs;
    for (;;) {
      const pids = pidsWithEnv(`HOME=${this.home}`, `SPEC_CALLS=${this.callsDir}`);
      if (pids.length === 0 || performance.now() >= end) return;
      for (const p of pids) {
        try {
          process.kill(p, "SIGKILL");
        } catch {
          // 先に終わった
        }
      }
      Bun.sleepSync(20);
    }
  }

  dispose(): void {
    this.killStrays();
    for (const p of this.extraCleanup) rmSync(p, { recursive: true, force: true });
    rmSync(this.root, { recursive: true, force: true });
  }
}

/**
 * env に HOME=<home> を持つプロセスの pid (この test runner 自身は除く)。
 * 箱の HOME は mkdtemp の一意な名前なので、これで箱から起きたプロセス (detach された孫も含む) を拾える。
 * 死んで回収待ちのもの (zombie) は environ が空なので入らない。/proc の無いホストでは空
 */
export function pidsWithHome(home: string): number[] {
  return pidsWithEnv(`HOME=${home}`);
}

/** env に wants のどれかを持つプロセスの pid (この test runner 自身は除く) */
function pidsWithEnv(...wants: string[]): number[] {
  if (!existsSync("/proc/self/environ")) return [];
  const out: number[] = [];
  let names: string[];
  try {
    names = readdirSync("/proc");
  } catch {
    return [];
  }
  for (const name of names) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try {
      if (readFileSync(`/proc/${name}/environ`, "latin1").split("\0").some((e) => wants.includes(e))) out.push(Number(name));
    } catch {
      // 消えた / 読めないプロセスは飛ばす
    }
  }
  return out;
}

/** sh の単一引用符で包む */
export function shq(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}
