// bin/devin-herdr (Devin の hook `herdr`) を外から叩くための箱の中身。claude-config の tests/devin-herdr.sh の
// 前置き (1〜315 行) を写したもの。herdr-events / herdr-pr-ci / herdr-guards のテストが共有する。
//
// 使い方:
//
//   let sb: Sandbox; let fx: HerdrFixture;
//   beforeEach(() => { sb = new Sandbox(); fx = new HerdrFixture(sb); });
//   afterEach(() => sb.dispose());
//
//   const r = await fx.run("UserPromptSubmit", { session_id: SID, hook_event_name: "UserPromptSubmit" });
//   expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync /)).toBe(true);
//   const rail = fx.reports({ source: "ta:devin-rail" });   // 構造で見るとき (seq は bigint)
//
// - fx.run(event, payload, { env, keepCache, keepCalls, prefix }) は bash の run() と同じ env で
//   devinHookCommand("herdr", event) を走らせる。走らせる前に herdr の記録と ~/.cache (gh の結果 cache と
//   workspace 名の cache) を消す。gh / ccx-agent の記録は消さない (bash と同じ。要るなら fx.gh.resetCalls() など)
// - fx.runChild("_label" | "_owns", sid, { pane: "set" | "none" | "noenv", prefix }) は bash の run_child。
//   herdr と ccx-agent の記録を消してから、stdin を空で走らせる。fx.startChild は同じものを裏で起こす
// - prefix に [fx.fakeDevin(), "-p"] を渡すと、comm=devin の親の子として走る (-p の除外の検査)
// - 偽物の振る舞いは fx.herdr / fx.ccx / fx.gh / fx.git の関数で切り替える (中身は箱の ctl/ の印ファイル)
// - herdr の記録は fx.calls() (argv を読んだ HerdrCall の列、呼ばれた順) と fx.lines() (argv を空白で
//   つないだ 1 行。bash の `echo "$*"` と同じ形なので、bash の grep -E をほぼそのまま正規表現にできる)
// - 状態の置き場は fx.statePath(kind, sid) (= ~/.local/state/devin/<kind>/<sid>)。XDG_STATE_HOME は既定で空
// - git の偽物は記録を取らない (sb.calls("git") は空)。遅くする切り替えだけを持つ
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { envFor, type RunOptions, type RunResult, run } from "../../lib/run.ts";
import { type Sandbox, shq, sysbin } from "../../lib/sandbox.ts";
import { devinHookCommand } from "../../lib/targets.ts";

/** bash の run() が渡す pane / workspace / session と、偽の project の did */
export const PANE = "w1:p1";
export const WORKSPACE = "w1";
export const SID = "sid1";
export const DID = "01ABCDEFGHJKMN";
/** 偽の project の origin (gh の slug は o/r) と作業ブランチ */
export const SLUG = "o/r";
export const BRANCH = "work";
/** 偽の sessions.db の sid1 の題 */
export const TITLE = "テストタイトル";

/** 空きの 1 桁 (U+2800)。flags は 7 枠 × 2 桁 */
export const B = "\u2800";

/** $flags の値。活動 + スコープ + 空き 6 桁 + prstate + 空き 2 桁 (bin/devin-herdr の _flags_value と同じ並び) */
export function flagsOf(act: string, scope: string = B + B, pr = "🔨"): string {
  return act + scope + B.repeat(6) + pr + B.repeat(2);
}

/** bash の check_flags_at の期待値の表 (名前 → $flags の値) */
export const FLAGS = {
  empty: B.repeat(14),
  work: flagsOf("🏃"),
  defbr: flagsOf("🏃", B + B, B + B),
  approved: flagsOf("🏃", B + B, "🟢"),
  workdone: flagsOf("🏃", "🏁"),
  doneunk: flagsOf("❔", "🏁"),
  userdone: flagsOf("🤔", "🏁"),
  unexpdone: flagsOf("🚨", "🏁"),
  reporteddone: flagsOf("📭", "🏁"),
  externaldone: flagsOf("✋", "🏁"),
  unk: flagsOf("❔"),
  user: flagsOf("🤔"),
  unexp: flagsOf("🚨"),
  reported: flagsOf("📭"),
  external: flagsOf("✋"),
} as const;
export type FlagsName = keyof typeof FLAGS;

/** 偽の gh の応答 (bash の gh-mode と同じ名前。意味は stubGh の説明) */
export type GhMode =
  | "fail" | "none" | "pr" | "pr-pass" | "draft" | "merged" | "fork" | "ownfork" | "ownfapiafail"
  | "botap" | "nullap" | "nochecks" | "authfail" | "slow";

/** herdr の 1 回の呼び出しを読んだもの */
export type HerdrCall = {
  /** 記録の中の位置 (0 から、呼ばれた順) */
  index: number;
  argv: string[];
  /** argv を空白でつないだもの (bash の `echo "$*"`) */
  line: string;
  /** pane / workspace */
  scope: string;
  /** report-metadata / get / rename */
  verb: string;
  /** pane id / workspace id */
  target: string;
  source: string | undefined;
  agent: string | undefined;
  /** --seq の値 (19 桁の time_ns なので bigint)。無ければ undefined */
  seq: bigint | undefined;
  /** --token k=v を順に */
  tokens: Array<[string, string]>;
  /** --clear-token k を順に */
  clears: string[];
  title: string | undefined;
  displayAgent: string | undefined;
  stateLabels: string[];
  /** 値を取らない --clear-title などを順に */
  switches: string[];
  /** 上のどれでもない引数 (workspace rename の新しい名前など) */
  rest: string[];
};

const VALUE_OPTS = new Set(["--source", "--agent", "--seq", "--token", "--clear-token", "--title", "--display-agent", "--state-label"]);

/** herdr の argv を読む */
export function parseHerdrCall(argv: string[], index = 0): HerdrCall {
  const c: HerdrCall = {
    index,
    argv,
    line: argv.join(" "),
    scope: argv[0] ?? "",
    verb: argv[1] ?? "",
    target: argv[2] ?? "",
    source: undefined,
    agent: undefined,
    seq: undefined,
    tokens: [],
    clears: [],
    title: undefined,
    displayAgent: undefined,
    stateLabels: [],
    switches: [],
    rest: [],
  };
  for (let i = 3; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (VALUE_OPTS.has(a) && i + 1 < argv.length) {
      const v = argv[++i] ?? "";
      switch (a) {
        case "--source": c.source = v; break;
        case "--agent": c.agent = v; break;
        case "--seq": c.seq = /^\d+$/.test(v) ? BigInt(v) : undefined; break;
        case "--token": {
          const eq = v.indexOf("=");
          c.tokens.push(eq < 0 ? [v, ""] : [v.slice(0, eq), v.slice(eq + 1)]);
          break;
        }
        case "--clear-token": c.clears.push(v); break;
        case "--title": c.title = v; break;
        case "--display-agent": c.displayAgent = v; break;
        case "--state-label": c.stateLabels.push(v); break;
      }
    } else if (a.startsWith("--")) c.switches.push(a);
    else c.rest.push(a);
  }
  return c;
}

/** token の値 (同じ名前が 2 つあれば最初)。無ければ undefined */
export function tokenOf(c: HerdrCall, name: string): string | undefined {
  return c.tokens.find(([k]) => k === name)?.[1];
}

/** 1 report の token の set + clear の数 (herdr は 16 個までしか受けない) */
export function tokenCount(c: HerdrCall): number {
  return c.tokens.length + c.clears.length;
}

/** label の report (ta:devin-label) の argv。label が null なら clear の形 */
export function isLabelReport(c: HerdrCall, label: string | null): boolean {
  const tail = label ? ["--token", `label=${label}`, "--token", `row_label=├👉 ${label}`] : ["--clear-token", "label", "--token", "row_label=├👉"];
  const head = ["pane", "report-metadata", PANE, "--source", "ta:devin-label", "--agent", "devin", "--seq"];
  return (
    c.argv.length === head.length + 1 + tail.length &&
    head.every((v, i) => c.argv[i] === v) &&
    /^\d{19}$/.test(c.argv[head.length] ?? "") &&
    tail.every((v, i) => c.argv[head.length + 1 + i] === v)
  );
}

/** gh の結果 cache の鍵 (sha1("<slug>@<branch>") の先頭 16 桁)。cache は <dir>/devin-herdr/pr-<key>.json */
export function prCacheKey(slug = SLUG, branch = BRANCH): string {
  return createHash("sha1").update(`${slug}@${branch}`).digest("hex").slice(0, 16);
}

// ---- 偽の devin (comm=devin の親)。要るテストだけが箱の中で compile する ----

const FAKE_DEVIN_C = String.raw`#include <unistd.h>
#include <sys/wait.h>
#include <string.h>
int main(int argc, char **argv) {
    int i = 1;
    while (i < argc && (argv[i][0] == '-' || strcmp(argv[i], "acp") == 0)) i++;
    if (i >= argc) return 1;
    pid_t pid = fork();
    if (pid == 0) { execvp(argv[i], &argv[i]); _exit(127); }
    int st; waitpid(pid, &st, 0);
    if (WIFEXITED(st)) return WEXITSTATUS(st);
    return 128;
}
`;

/**
 * 偽の devin を dir に compile する。C compiler が無ければ投げる。
 * 箱の中に作る (bun test では process の exit の後始末が走らず、/tmp に置くと積もる)。compile は 0.1 秒ほど
 */
function buildFakeDevin(dir: string): string {
  const cc = process.env.CC || Bun.which("cc") || Bun.which("gcc") || Bun.which("clang");
  if (!cc) throw new Error("偽の devin を作る C compiler が無い");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "fakedevin.c"), FAKE_DEVIN_C);
  const out = join(dir, "devin");
  const r = Bun.spawnSync([cc, "-O2", "-o", out, join(dir, "fakedevin.c")], { stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`偽の devin の compile に失敗: ${r.stderr.toString()}`);
  return out;
}

// ---- 偽物の中身 ----

/** 記録の行 (sb.stub と同じ形。sb.calls(name) で読める)。stdin は取らない (どの偽物も stdin を読まない) */
function recordLine(sb: Sandbox, name: string): string {
  const log = join(sb.callsDir, `${name}.jsonl`);
  return `${shq(join(sysbin(), "jq"))} -n -c --arg stdin "" --arg cwd "$PWD" '{argv: $ARGS.positional, stdin: $stdin, cwd: $cwd}' --args -- "$@" >> ${shq(log)}`;
}

function writeFake(sb: Sandbox, name: string, lines: string[]): void {
  const p = join(sb.bin, name);
  writeFileSync(p, `#!/usr/bin/env bash\n${lines.join("\n")}\n`);
  chmodSync(p, 0o755);
}

/**
 * herdr の偽物。引数を記録する。印ファイル (ctl/) で振る舞いを変える:
 *   herdr-slow             記録の前に 0.2 秒寝る (持ち時間が足りない report は timeout で記録されない)
 *   herdr-fail-rail-clear  ta:devin-rail の rail_* を消すだけの report (--token を持たない) を失敗させる
 *   pane-get-out / -rc     `pane get` はその中身を出し、その exit code (既定 0) で終わる
 *   report-rc              `pane report-metadata` をその exit code で終える
 */
function stubHerdr(sb: Sandbox, ctl: string): void {
  const C = shq(ctl);
  writeFake(sb, "herdr", [
    `C=${C}`,
    '[ -f "$C/herdr-slow" ] && sleep 0.2',
    recordLine(sb, "herdr"),
    'if [ -f "$C/herdr-fail-rail-clear" ] && [[ "$*" == *"--source ta:devin-rail"* ]] && [[ "$*" == *"--clear-token rail_agent"* ]] && [[ "$*" != *"--token "* ]]; then exit 1; fi',
    'if [ "$1 $2" = "pane get" ]; then',
    '  cat "$C/pane-get-out" 2>/dev/null',
    '  exit "$(cat "$C/pane-get-rc" 2>/dev/null || echo 0)"',
    "fi",
    '[ "$1 $2" = "pane report-metadata" ] && [ -f "$C/report-rc" ] && exit "$(cat "$C/report-rc")"',
    "exit 0",
  ]);
}

/**
 * ccx-agent の偽物。引数を記録し、印ファイル (ctl/) で答えを決める:
 *   ccx-agent-hold         ccx-agent-release ができるまで (最大 5 秒) 答えずに待つ
 *   ccx-agent-rc           ccx-agent-out を出したうえで、その exit code で終わる
 *   ccx-agent-out.<N>      N 回目 (記録の行数) の答え。無ければ ccx-agent-out、それも無ければ label も role も空の declared
 */
function stubCcxAgent(sb: Sandbox, ctl: string): void {
  const log = shq(join(sb.callsDir, "ccx-agent.jsonl"));
  writeFake(sb, "ccx-agent", [
    `C=${shq(ctl)}`,
    recordLine(sb, "ccx-agent"),
    'if [ -f "$C/ccx-agent-hold" ]; then for _ in $(seq 250); do [ -f "$C/ccx-agent-release" ] && break; sleep 0.02; done; fi',
    'if [ -f "$C/ccx-agent-rc" ]; then [ -f "$C/ccx-agent-out" ] && cat "$C/ccx-agent-out"; exit "$(cat "$C/ccx-agent-rc")"; fi',
    `n=$(wc -l < ${log} | tr -d '[:space:]')`,
    `if [ -f "$C/ccx-agent-out.$n" ]; then cat "$C/ccx-agent-out.$n"; elif [ -f "$C/ccx-agent-out" ]; then cat "$C/ccx-agent-out"; else echo '{"declared":{"label":"","role":""}}'; fi`,
  ]);
}

/**
 * gh の偽物。引数を記録し、ctl/gh-mode で応答を切り替える (無ければ fail):
 *   fail = exit 1 / none = PR 0 件 / pr = open + 人間の approve + CI 失敗 / pr-pass = 同じ PR で CI 成功 /
 *   draft = draft PR / merged = merge 済み PR (題に改行) / fork = 他人の fork からの open PR (除外される) /
 *   ownfork = 自分 (gh api user = octocat) の fork からの open PR / ownfapiafail = ownfork と同じ一覧で gh api user が失敗 /
 *   botap = approve が bot だけ / nullap = approve の author が null / nochecks = pr checks が check 0 件 (rc=1・stderr に理由) /
 *   authfail = pr checks が認証切れ (rc=1・別の stderr) / slow = 全部 sleep 30 (exec で置き換える)
 */
function stubGh(sb: Sandbox, ctl: string): void {
  writeFake(sb, "gh", [
    `C=${shq(ctl)}`,
    recordLine(sb, "gh"),
    String.raw`mode="$(cat "$C/gh-mode" 2>/dev/null || echo fail)"
[ "$mode" = fail ] && exit 1
[ "$mode" = slow ] && exec sleep 30
if [ "$1 $2" = "api user" ]; then
  [ "$mode" = ownfapiafail ] && exit 1
  echo octocat; exit 0
fi
if [ "$1 $2" = "pr list" ]; then
  st=all; prev=""
  for a in "$@"; do [ "$prev" = "--state" ] && st="$a"; prev="$a"; done
  case "$mode" in
    none) json='[]'; fst='' ;;
    draft) json='[{"number":7,"isDraft":true,"state":"OPEN","title":"下書きPR","latestReviews":[]}]'; fst=OPEN ;;
    merged) json='[{"number":9,"isDraft":false,"state":"MERGED","title":"済んだ\nPR","latestReviews":[]}]'; fst=MERGED ;;
    fork) json='[{"number":5,"isDraft":false,"state":"OPEN","isCrossRepository":true,"headRepositoryOwner":{"login":"other-user"},"title":"forkのPR","latestReviews":[]}]'; fst=OPEN ;;
    ownfork|ownfapiafail) json='[{"number":46,"isDraft":false,"state":"OPEN","isCrossRepository":true,"headRepositoryOwner":{"login":"octocat"},"title":"自分のforkのPR","latestReviews":[]}]'; fst=OPEN ;;
    botap) json='[{"number":43,"isDraft":false,"state":"OPEN","title":"botだけapprove","latestReviews":[{"state":"APPROVED","author":{"login":"coderabbitai[bot]"}}]}]'; fst=OPEN ;;
    nullap) json='[{"number":44,"isDraft":false,"state":"OPEN","title":"null author approve","latestReviews":[{"state":"APPROVED","author":null}]}]'; fst=OPEN ;;
    *) json='[{"number":42,"isDraft":false,"state":"OPEN","title":"テストPRタイトル","latestReviews":[{"state":"APPROVED","author":{"login":"human-reviewer"}},{"state":"COMMENTED","author":{"login":"coderabbitai[bot]"}}]}]'; fst=OPEN ;;
  esac
  [ "$st" = open ] && [ "$fst" != OPEN ] && json='[]'
  echo "$json"
  exit 0
fi
if [ "$1 $2" = "pr checks" ]; then
  [ "$mode" = nochecks ] && { echo "no checks reported on the 'x' branch" >&2; exit 1; }
  [ "$mode" = authfail ] && { echo "HTTP 401: Bad credentials" >&2; exit 1; }
  case "$mode" in
    pr-pass) echo '[{"bucket":"pass"},{"bucket":"pass"}]' ;;
    *) echo '[{"bucket":"fail"}]' ;;
  esac
  exit 0
fi
exit 1`,
  ]);
}

/**
 * git の偽物。本物の git に渡す (記録は取らない)。印ファイル (ctl/):
 *   git-slow         symbolic-ref 以外の呼び出しの前に 1.5 秒寝る (bin/devin-herdr の git の timeout 2 秒より短い)
 *   git-symref-hang  symbolic-ref だけ 3 秒寝る (timeout を超える)
 */
function stubGit(sb: Sandbox, ctl: string): void {
  writeFake(sb, "git", [
    `C=${shq(ctl)}`,
    '[ -f "$C/git-slow" ] && [ "$3" != symbolic-ref ] && sleep 1.5',
    '[ -f "$C/git-symref-hang" ] && [ "$3" = symbolic-ref ] && exec sleep 3',
    `exec ${shq(join(sysbin(), "git"))} "$@"`,
  ]);
}

/** sessions.db (Devin の実スキーマの要る列だけ) を作る。sid1 は題つき、2 時間前に始まり、人の入力 2 件 */
export function createSessionsDb(path: string, now = Math.floor(Date.now() / 1000)): void {
  const db = new Database(path, { create: true });
  try {
    db.run("create table sessions(id text primary key, title text, created_at integer, last_activity_at integer)");
    db.run("create table prompt_history(id integer primary key autoincrement, content text, session_id text, is_shell integer)");
    db.run("insert into sessions values('sid1', ?, ?, ?)", [TITLE, now - 7200, now]);
    db.run(
      "insert into prompt_history(content, session_id, is_shell) values('PROMPT-OLD','sid1',0),('PROMPT-MID-7','sid1',0),('SHELL-LAST','sid1',1),('PROMPT-OTHER','sid-other',0)",
    );
  } finally {
    db.close();
  }
}

/** sqlite の db に書く (path が無ければ作る) */
export function withDb(path: string, fn: (db: Database) => void): void {
  const db = new Database(path, { create: true });
  try {
    fn(db);
  } finally {
    db.close();
  }
}

export type HerdrRunOptions = {
  /** bash の run() の $3 (後勝ち)。undefined の key は消す */
  env?: Record<string, string | undefined>;
  /** ~/.cache を消さない */
  keepCache?: boolean;
  /** herdr の記録を消さない */
  keepCalls?: boolean;
  /** hook の前に置く argv (偽の devin の下で走らせるとき: [fx.fakeDevin(), "-p"]) */
  prefix?: string[];
  timeoutMs?: number;
};

/** _label / _owns の pane の env: set = HERDR_ENV=1 と HERDR_PANE_ID、none = pane 無し、noenv = HERDR_ENV 無し */
export type ChildPaneEnv = "set" | "none" | "noenv";

export class HerdrFixture {
  readonly sb: Sandbox;
  /** 印ファイルの置き場 */
  readonly ctl: string;
  /** 偽の ccx repodir (.git/ccx.json を持つ git repo)。basename が DID、親の basename が claude-config */
  readonly proj: string;
  /** 偽の sessions.db (CHISEL_SESSION_DB) */
  readonly db: string;

  constructor(sb: Sandbox) {
    this.sb = sb;
    this.ctl = sb.path("ctl");
    mkdirSync(this.ctl, { recursive: true });
    stubHerdr(sb, this.ctl);
    stubCcxAgent(sb, this.ctl);
    stubGh(sb, this.ctl);
    stubGit(sb, this.ctl);
    this.proj = sb.path("work", "claude-config", DID);
    this.makeProject();
    this.db = sb.path("sessions.db");
    createSessionsDb(this.db);
    // 判断モデルの外の provider は業務の語のリストが読めないと全件送らない。語の無いリストを置く
    sb.write("home/.config/claude-config/forbidden-words.txt", "# なし\nzzqx-no-such-word\n");
  }

  private makeProject(): void {
    mkdirSync(join(this.proj, ".git"), { recursive: true });
    writeFileSync(join(this.proj, ".git", "ccx.json"), '{"schema":1}\n');
    const git = join(sysbin(), "git");
    const env = { HOME: this.sb.home, PATH: this.sb.env.PATH ?? "", GIT_CONFIG_NOSYSTEM: "1", LANG: "C.UTF-8" };
    for (const args of [
      ["init", "-q", "-b", BRANCH],
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init", "--allow-empty"],
      ["remote", "add", "origin", `https://github.com/${SLUG}.git`],
    ]) {
      const r = Bun.spawnSync([git, "-C", this.proj, ...args], { env, stderr: "pipe" });
      if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
    }
  }

  /** bash の run() が hook に渡す env (箱の env に重ねる分)。XDG_* は空 = HOME (箱) の下を見る */
  env(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
    return {
      HERDR_ENV: "1",
      HERDR_PANE_ID: PANE,
      HERDR_WORKSPACE_ID: WORKSPACE,
      HERDR_SOCKET_PATH: this.sb.path("herdr.sock"),
      XDG_RUNTIME_DIR: "",
      XDG_CONFIG_HOME: "",
      XDG_STATE_HOME: "",
      // 本物の Jev / 判断モデルに繋がない
      TYPESAFE_API_KEY: "",
      CLAUDE_STOP_GUARD_DISABLE: "",
      DECIDER_FREE_URL: "http://127.0.0.1:1/",
      DECIDER_LOCAL_URL: "http://127.0.0.1:1/",
      // 開発環境が files backend を export していても sqlite を見る
      DEVIN_SESSION_STORE: "",
      CHISEL_SESSION_DB: this.db,
      DEVIN_PROJECT_DIR: this.proj,
      ...extra,
    };
  }

  /** bash の run(): herdr の記録と ~/.cache を消してから `herdr <event>` に payload を流す */
  run(event: string, payload: string | object, opts: HerdrRunOptions = {}): Promise<RunResult> {
    if (!opts.keepCache) rmSync(join(this.sb.home, ".cache"), { recursive: true, force: true });
    if (!opts.keepCalls) this.resetCalls();
    const ro: RunOptions = { stdin: payload, env: this.env(opts.env) };
    if (opts.timeoutMs !== undefined) ro.timeoutMs = opts.timeoutMs;
    return run(this.sb, [...(opts.prefix ?? []), ...devinHookCommand("herdr", event)], ro);
  }

  private childEnv(pane: ChildPaneEnv): Record<string, string | undefined> {
    return this.env({
      HERDR_ENV: pane === "noenv" ? undefined : "1",
      HERDR_PANE_ID: pane === "none" ? undefined : PANE,
    });
  }

  /** bash の run_child: herdr と ccx-agent の記録を消し、`herdr <mode> <sid>` を stdin 空で走らせる */
  runChild(mode: "_label" | "_owns", sid: string, opts: { pane?: ChildPaneEnv; prefix?: string[] } = {}): Promise<RunResult> {
    this.resetCalls();
    this.ccx.resetCalls();
    return run(this.sb, [...(opts.prefix ?? []), ...devinHookCommand("herdr", mode, sid)], { env: this.childEnv(opts.pane ?? "set") });
  }

  /** runChild と同じものを裏で起こす (記録は消さない)。exited は exit code */
  startChild(mode: "_label" | "_owns", sid: string, opts: { pane?: ChildPaneEnv } = {}): { exited: Promise<number | null> } {
    const proc = Bun.spawn(devinHookCommand("herdr", mode, sid), {
      cwd: this.sb.home,
      env: envFor(this.sb, this.childEnv(opts.pane ?? "set")),
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    return { exited: proc.exited.then(() => proc.exitCode) };
  }

  /** comm=devin の偽物を箱に写したもの (name で別名: notdevin / devin-foo)。argv の - で始まる語と acp を飛ばし、残りを子で走らせる */
  fakeDevin(name = "devin"): string {
    const dir = this.sb.path("fakedevin");
    const built = join(dir, "devin");
    if (!existsSync(built)) buildFakeDevin(dir);
    const p = join(dir, name);
    if (!existsSync(p)) {
      copyFileSync(built, p);
      chmodSync(p, 0o755);
    }
    return p;
  }

  // ---- 記録 ----

  /** herdr の記録を消す (run は既定で消す) */
  resetCalls(): void {
    rmSync(join(this.sb.callsDir, "herdr.jsonl"), { force: true });
  }

  /** herdr の呼び出し (呼ばれた順) */
  calls(): HerdrCall[] {
    return this.sb.calls("herdr").map((c, i) => parseHerdrCall(c.argv, i));
  }

  /** argv を空白でつないだ行 (bash の calls ファイルの行) */
  lines(): string[] {
    return this.calls().map((c) => c.line);
  }

  /** どれかの行が re に当たる (bash の check) */
  has(re: RegExp): boolean {
    return this.lines().some((l) => re.test(l));
  }

  /** pane report-metadata の行のどれかが re に当たる (bash の check_pane) */
  paneHas(re: RegExp): boolean {
    return this.lines().some((l) => l.startsWith("pane report-metadata") && re.test(l));
  }

  /** report-metadata の呼び出し。scope (pane / workspace) と source で絞る */
  reports(filter: { scope?: string; source?: string } = {}): HerdrCall[] {
    return this.calls().filter(
      (c) =>
        c.verb === "report-metadata" &&
        (filter.scope === undefined || c.scope === filter.scope) &&
        (filter.source === undefined || c.source === filter.source),
    );
  }

  /** pane の report で、source が source のものの --clear-token を全部集めて昇順にしたもの (bash の clears_are) */
  paneClears(source: string): string[] {
    return this.reports({ scope: "pane", source })
      .filter((c) => c.target === PANE)
      .flatMap((c) => c.clears)
      .sort();
  }

  /** $flags を載せた pane の report の値 (呼ばれた順) */
  flagsValues(): string[] {
    return this.reports({ scope: "pane" })
      .map((c) => tokenOf(c, "flags"))
      .filter((v): v is string => v !== undefined);
  }

  /** label の report (ta:devin-label) */
  labelReports(): HerdrCall[] {
    return this.reports({ scope: "pane", source: "ta:devin-label" });
  }

  /** どの report も token の set + clear が limit 個以下で、report が 1 つ以上ある (bash の reports_within_limit) */
  reportsWithinLimit(limit = 16): boolean {
    const rs = this.reports();
    return rs.length > 0 && rs.every((c) => tokenCount(c) <= limit);
  }

  // ---- 状態の置き場 ----

  /** ~/.local/state/devin/<kind>/<sid> (sid は bin/devin-herdr と同じく [^A-Za-z0-9_.-] を _ に) */
  statePath(kind: string, sid: string, stateHome = join(this.sb.home, ".local", "state")): string {
    return join(stateHome, "devin", kind, sid.replace(/[^A-Za-z0-9_.-]/g, "_"));
  }

  /** 状態のファイルを書く (null なら消す) */
  setState(kind: string, sid: string, content: string | null): void {
    const p = this.statePath(kind, sid);
    if (content === null) {
      rmSync(p, { force: true });
      return;
    }
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  }

  readState(kind: string, sid: string): string | null {
    const p = this.statePath(kind, sid);
    return existsSync(p) ? readFileSync(p, "utf8") : null;
  }

  /** kaneo session attach のローカル記録 (~/.config/kaneo/sessions/<sid>.json)。null なら消す */
  kaneoAttach(sid: string, record: object | null): void {
    const p = join(this.sb.home, ".config", "kaneo", "sessions", `${sid}.json`);
    if (record === null) {
      rmSync(p, { force: true });
      return;
    }
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify(record));
  }

  /** gh の結果 cache (<base>/devin-herdr/<name>) に {at: 今, value} を書く。base は XDG_RUNTIME_DIR に渡す dir */
  writeGhCache(base: string, name: string, value: unknown, at = Date.now() / 1000): void {
    mkdirSync(join(base, "devin-herdr"), { recursive: true });
    writeFileSync(join(base, "devin-herdr", name), JSON.stringify({ at, value }));
  }

  // ---- 偽物の切り替え ----

  private flag(name: string, on: boolean, content = ""): void {
    const p = join(this.ctl, name);
    if (on) writeFileSync(p, content);
    else rmSync(p, { force: true });
  }

  readonly herdr = {
    /** rail_* を消すだけの report を失敗させる */
    failRailClear: (on: boolean) => this.flag("herdr-fail-rail-clear", on),
    /** `pane get` の stdout と exit code。stdout が null なら出さない (既定) */
    paneGet: (stdout: string | null, rc = 0) => {
      this.flag("pane-get-out", stdout !== null, `${stdout ?? ""}\n`);
      this.flag("pane-get-rc", stdout !== null, String(rc));
    },
    /** `pane report-metadata` の exit code。null で戻す */
    reportRc: (rc: number | null) => this.flag("report-rc", rc !== null, String(rc ?? "")),
    /** 記録の前に 0.2 秒寝る */
    slow: (on: boolean) => this.flag("herdr-slow", on),
  };

  readonly ccx = {
    /** declared の label / role を答える (exit 0) */
    declared: (label: string, role: string) => {
      this.flag("ccx-agent-rc", false);
      this.flag("ccx-agent-out", true, `${JSON.stringify({ declared: { label, role } })}\n`);
    },
    /** 既定の答え (label も role も空) に戻す */
    reset: () => {
      this.flag("ccx-agent-rc", false);
      this.flag("ccx-agent-out", false);
    },
    /** 答えの中身をそのまま (末尾に改行を足す) */
    out: (text: string) => this.flag("ccx-agent-out", true, `${text}\n`),
    /** n 回目 (記録の行数) の答え。null で消す */
    outAt: (n: number, text: string | null) => this.flag(`ccx-agent-out.${n}`, text !== null, `${text ?? ""}\n`),
    /** exit code (ccx-agent-out を出したうえで)。null で戻す */
    rc: (rc: number | null) => this.flag("ccx-agent-rc", rc !== null, String(rc ?? "")),
    /** 答えを止める / 答えさせる */
    hold: (on: boolean) => {
      this.flag("ccx-agent-release", false);
      this.flag("ccx-agent-hold", on);
    },
    release: () => this.flag("ccx-agent-release", true),
    calls: (): string[][] => this.sb.calls("ccx-agent").map((c) => c.argv),
    resetCalls: () => rmSync(join(this.sb.callsDir, "ccx-agent.jsonl"), { force: true }),
  };

  readonly gh = {
    mode: (m: GhMode) => this.flag("gh-mode", true, m),
    calls: (): string[][] => this.sb.calls("gh").map((c) => c.argv),
    resetCalls: () => rmSync(join(this.sb.callsDir, "gh.jsonl"), { force: true }),
  };

  readonly git = {
    /** symbolic-ref 以外を 1.5 秒遅らせる */
    slow: (on: boolean) => this.flag("git-slow", on),
    /** symbolic-ref だけ 3 秒寝る */
    symrefHang: (on: boolean) => this.flag("git-symref-hang", on),
  };
}

/** herdr の `pane get` の答え (pane の agent session が sid) */
export function paneOwnerJson(sid: string): string {
  return JSON.stringify({
    id: "cli:pane:get",
    result: { pane: { agent_session: { agent: "devin", kind: "id", source: "herdr:devin", value: sid } } },
    type: "pane_info",
  });
}
