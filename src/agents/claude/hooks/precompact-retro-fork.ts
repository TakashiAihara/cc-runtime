// PreCompact hook: compact が要約に畳む直前の区間を複製し、その複製を resume した子に retro を全量やらせる
// (ledger → retro の PR まで)。hook 自身は複製を置いたら子を detach して即 return する。
//
// 動機: goal 駆動の長いセッションは compact が何度も走り、要約より前の assistant 本文 (推論・判断・訂正) を内部 retro が
// 読めなくなる。PreCompact は compact の直前に走るので、ここで区間ごとに retro を済ませる。compact が N 回なら retro も PR も N 本。
// ただし subagent の compact でも親として呼ばれるので、親の tokens が閾値より十分下なら子を立てない。
// 保険として、区間の終端が前回の子と同じときも立てない (metadata `retro-fork-end`)。
//
// 複製 (--fork-session ではなく): 親の JSONL のうち直前の compact 境界以降 (無ければ全体) を新しい session id で同じ project dir に
// 写してから子を起動する。前回の子の終端が境界より後にあれば、その次の行から写す (終端までに始まった message の tool_use か
// その結果が終端より後に来るなら、tool_result と thinking を切り離さないようその message の頭から)。子は複製しか読まないので、
// hook が即 return して親の compact が JSONL に追記しても子の材料は変わらない。置き換えるのは sessionId のキーだけで、
// 本文やパスに出てくる親の id はそのまま残す (親の tool-results などのパスを壊さない)。
//
// 記録 (ccx の metadata。statusline と親の retro が読む。形は shell 版と同じ):
//   retro-fork       started <時刻> compact#N <子 id> <ledger>  →  done|partial|failed <時刻> compact#N <子 id> <ledger>
//                    (子を立てる前に失敗したら子 id の欄は `-`、session dir が作れなければ ledger の欄も `-`。skipped は下)
//   retro-fork-hist  区間ごとの `<N>:<状態>` を空白区切りで (started だけ `@<UTC 時刻>` 付き)
//   retro-fork-end / retro-fork-tokens  前回の子に渡した区間の終端の uuid と、そのときの tokens
// 判定は子の exit code ではなく ledger の compact#N の節の中身: `retro: ` 行まであれば done、4 節が揃えば partial、どちらも無ければ failed。
// hook は失敗しても非 0 を返さない (exit 2 は compact を止める)。
//
// 子を見届けるのは detach した runner。shell 版は自分を `--run` で呼び直していたが、Bun 版は同じバイナリを
// `cc-runtime hook precompact-retro-fork --run` で呼び直す (別の session に置き、親 claude の終了に巻き込まれない)。
// 受け渡しは env の RF_* (shell 版と同じ名前)。子に渡す env からは外す。
//
// 再帰: 子は RETRO_FORK=1 を持つので、子の PreCompact ではこの hook は何もしない。
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isDir, isFile } from "../../../core/fsx.ts";
import type { Handler } from "../../../core/io.ts";
import { computeHumanId } from "../../../core/human-id.ts";
import { liveCloneDir } from "../../../core/live-clone.ts";
import { absoluteHome, homeOf } from "../../../core/proc.ts";
import { sessionFile } from "../paths.ts";
import { runCmdSync } from "../../../core/run-cmd.ts";
import { selfCommand } from "../../../core/self.ts";
import { chompAll, utcStamp } from "../../../core/shell-env.ts";
import { withLedgerLock } from "./retro-fork-lock.ts";
import { retroForkPrompt } from "./retro-fork-prompt.ts";
import { PyError } from "../../../core/py-error.ts";
import { pyTryLoads } from "../../../core/py-json-loads.ts";
import { isDict, type PyDict, pyFloatRepr, pyGet, PyNum, pyStr, type PyVal } from "../../../core/py-value.ts";
import { pyTruthy } from "../../../core/text.ts";
import { eqStr, hashKey, pyDumps, readlines } from "./retro-fork-pyjson.ts";

// ---------------------------------------------------------------- 共通 (hook と runner)

type Common = {
  env: Record<string, string | undefined>;
  home: string;
  /** 子 claude のコマンド名 */
  claudeCmd: string;
  log: string;
  /** 子 1 本の上限 (秒) */
  limit: number;
  /** RETRO_FORK_TIMEOUT が 1〜86400 の秒数でなかったときの注記 (runner が log に残す) */
  limitNote: string | undefined;
};

function common(ctxEnv: Readonly<Record<string, string | undefined>>, isRunner: boolean): Common {
  const home = homeOf(ctxEnv);
  const env: Record<string, string | undefined> = { ...ctxEnv };
  // shell 版は hook-scripts/ の隣の bin/ (= live clone の bin) を PATH の先頭に足していた (cc-sid / cc-path などを子にも見せる)。
  // Bun 版は live clone の外にいるので、live clone を ~/.claude/CLAUDE.md から引いて同じ bin を足す。runner は hook の PATH を継ぐので足さない
  if (!isRunner) {
    const live = liveCloneDir(home);
    const bin = live === undefined ? undefined : join(live, "bin");
    if (bin !== undefined && isDir(bin)) env.PATH = `${bin}:${ctxEnv.PATH ?? ""}`;
  }
  // 子 1 本の上限。statusline は started が「これ + 300 秒」を越えたら書けなかった側に倒す (同じ変数を読む)。
  // 1〜86400 の 10 進の秒数だけを受け、それ以外は 3600 にする (statusline も同じ規則)。先頭の 0 は 10 進で読む
  const raw = ctxEnv.RETRO_FORK_TIMEOUT || "3600";
  let limit = 3600;
  let limitNote: string | undefined;
  if (/^[0-9]+$/.test(raw) && raw.length <= 6 && Number(raw) >= 1 && Number(raw) <= 86400) {
    limit = Number(raw);
  } else if (ctxEnv.RETRO_FORK_TIMEOUT) {
    limitNote = `RETRO_FORK_TIMEOUT=${ctxEnv.RETRO_FORK_TIMEOUT} is not 1-86400 seconds; using 3600`;
  }
  return {
    env,
    home,
    claudeCmd: ctxEnv.RETRO_FORK_CLAUDE || "claude",
    log: ctxEnv.RETRO_FORK_LOG || join(home, ".claude", "retro-fork.log"),
    limit,
    limitNote,
  };
}

/** `$(cat f 2>/dev/null)` */
function cat(f: string): string {
  try {
    return chompAll(readFileSync(f, "utf8"));
  } catch {
    return "";
  }
}

/** セッション 1 つ分の書き手 (log / ccx の metadata / 履歴) */
class Session {
  constructor(
    readonly c: Common,
    readonly sessionId: string,
  ) {}

  log(msg: string): void {
    try {
      appendFileSync(this.c.log, `${utcStamp()}\t${this.sessionId}\t${msg}\n`);
    } catch {
      // log を書けなくても compact は止めない
    }
  }

  /** shell の `cmd 2>> "$LOG"` で道具の stderr を log に足す */
  ccx(...args: string[]): boolean {
    return runCmdSync(["ccx", ...args], { env: this.c.env, stdout: "ignore", stderr: { appendTo: this.c.log } }).code === 0;
  }

  metaFile(key: string): string {
    return join(this.c.home, ".claude", "sessions", this.sessionId, "meta", key);
  }

  /** marker を書く。値は ccx session meta で書く (手で書いたファイルは ccx-center に届かない)。書けなくても compact は止めない */
  mark(value: string): void {
    if (!this.ccx("session", "meta", "set", `retro-fork=${value}`, this.sessionId)) this.log(`marker write failed: ${value}`);
  }

  /**
   * 履歴の 1 項目を置き換える。呼び手が ledger の lock を持っている間に呼ぶ。
   * ccx session meta に get は無いので、読むのは statusline と同じ実ファイル
   */
  histSet(n: number, entry: string): void {
    const cur = cat(this.metaFile("retro-fork-hist"));
    const items = [`${n}:${entry}`];
    for (const e of cur.split(/\s+/)) if (e !== "" && e.split(":")[0] !== String(n)) items.push(e);
    const value = sortN(items).join(" ");
    if (!this.ccx("session", "meta", "set", `retro-fork-hist=${value}`, this.sessionId)) this.log(`hist write failed: ${value}`);
  }

  /** ledger の lock を取って fn を走らせる (lock が 30 秒取れなければ log に残して lock なしで進む: shell 版と同じ) */
  locked<T>(ledger: string, what: string, runWithoutFile: boolean, fn: () => T): T | undefined {
    return withLedgerLock(`${ledger}.lock`, 30, runWithoutFile, () => this.log(`ledger lock timeout: ${what}`), fn);
  }
}

/** `LC_ALL=C sort -n` (頭の数で並べ、同じ数は行全体の byte 順) */
function sortN(items: string[]): string[] {
  const key = (s: string): number => {
    const m = /^\s*(-?[0-9]*(?:\.[0-9]+)?)/.exec(s);
    const v = m?.[1] !== undefined && /[0-9]/.test(m[1]) ? Number(m[1]) : 0;
    return Number.isNaN(v) ? 0 : v;
  };
  return [...items].sort((a, b) => key(a) - key(b) || (a < b ? -1 : a > b ? 1 : 0));
}

// ---------------------------------------------------------------- transcript を読む (shell 版の python を写したもの)

/**
 * transcript を 1 度だけ読んで行ごとに JSON にしたもの (読めない行は undefined)。shell 版は python を 4 本走らせて毎回読み直していたが、
 * 長いセッションの transcript は大きく hook の期限 (60 秒) があるので、判定 4 つ (tokens / retro 中か / 終端 / 開始時の cwd) で使い回す。
 * 複製だけは、親がその間に書き足した行も入れるよう、写す時点で読み直す (shell 版と同じ)
 */
function readTranscript(path: string): (PyVal | undefined)[] | undefined {
  try {
    return readlines(readFileSync(path)).map((l) => pyTryLoads(l));
  } catch {
    return undefined;
  }
}
type Parsed = ReturnType<typeof readTranscript>;

/** 数の値 (python の sum と同じく、True は 1、偽の値は 0。それ以外の型は落ちる) */
function numOf(v: PyVal | undefined): number {
  if (!pyTruthy(v)) return 0;
  if (v === true) return 1;
  if (v instanceof PyNum) return v.value;
  throw new PyError("TypeError", "unsupported operand");
}

/**
 * 親の最後の応答の tokens (input + cache_read + cache_creation)。API エラーの合成応答は usage が 0 なので、それで上書きしない。
 * 追記中の最後の行が文字の途中で切れていても、その行だけを読み捨てる。読めなければ "" (shell では 0 に倒す)
 */
function lastTokens(lines: Parsed): string {
  if (lines === undefined) return "";
  try {
    let last = 0;
    let isFloat = false;
    for (const d of lines) {
      if (!isDict(d) || !eqStr(d.get("type"), "assistant")) continue;
      const m = d.get("message");
      const mm: PyVal = pyTruthy(m) ? (m as PyVal) : new Map();
      const u0 = pyGet(mm, "usage");
      const u: PyVal = pyTruthy(u0) ? u0 : new Map();
      let n = 0;
      let f = false;
      for (const k of ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]) {
        const v = pyGet(u, k);
        // python の sum は小数が 1 つでも入れば小数になる (偽の 0.0 は `or 0` で整数の 0 に置き換わる)
        if (v instanceof PyNum && v.isFloat && pyTruthy(v)) f = true;
        n += numOf(v);
      }
      if (n !== 0) {
        last = n;
        isFloat = f;
      }
    }
    return isFloat ? pyFloatRepr(last) : String(last);
  } catch (e) {
    if (e instanceof PyError) return "";
    throw e;
  }
}

/** subagent の transcript (<transcript から .jsonl を外した dir>/subagents/*.jsonl) が 90 秒以内に書かれているか */
function subagentActive(transcript: string): boolean {
  const dir = join(transcript.replace(/\.jsonl$/, ""), "subagents");
  const now = Date.now();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return false;
  }
  // python の glob の "*" は . で始まる名前を拾わない
  return names
    .filter((n) => !n.startsWith(".") && n.endsWith(".jsonl"))
    .some((n) => {
      try {
        return now - statSync(join(dir, n)).mtimeMs < 90_000;
      } catch {
        // 走り終えた subagent の transcript が一覧の後に消えることがある
        return false;
      }
    });
}

/**
 * 親が自分で ta.session.retro を回している最中か。頭から 1 行ずつ読み、retro の呼び出しで「持っている」、
 * 新しい入力で「持っていない」に戻す。tool_result・通知・利用枠の再開・heartbeat・skill の本文・compact の要約は、
 * 作業中も自動で入るので新しい入力に数えない。--session 付きの呼び出しは別のセッションの retro なので数えない。
 * 読めなければ false (従来どおり子を立てる側に倒す)
 */
function retroOwned(lines: Parsed): boolean {
  if (lines === undefined) return false;
  try {
    let own = false;
    for (const d of lines) {
      if (!isDict(d)) continue;
      const t = d.get("type");
      const m = d.get("message");
      let c: PyVal | undefined = isDict(m) ? m.get("content") : undefined;
      if (eqStr(t, "assistant")) {
        if (
          Array.isArray(c) &&
          c.some((b) => {
            if (!isDict(b) || !eqStr(b.get("type"), "tool_use") || !eqStr(b.get("name"), "Skill")) return false;
            const input = b.get("input");
            if (!isDict(input) || !eqStr(input.get("skill"), "ta.session.retro")) return false;
            const args = input.get("args");
            return !pyStr(args).includes("--session");
          })
        ) {
          own = true;
        }
        continue;
      }
      let src: PyDict;
      if (eqStr(t, "user")) {
        src = d;
      } else if (eqStr(t, "attachment") && isDict(d.get("attachment")) && eqStr((d.get("attachment") as PyDict).get("type"), "queued_command")) {
        src = d.get("attachment") as PyDict;
        c = src.get("prompt");
      } else {
        continue;
      }
      const origin = src.get("origin");
      const kind = isDict(origin) ? origin.get("kind") : undefined;
      const allResults = Array.isArray(c) && c.length > 0 && c.every((b) => isDict(b) && eqStr(b.get("type"), "tool_result"));
      if (
        pyTruthy(d.get("isCompactSummary")) ||
        allResults ||
        eqStr(kind, "task-notification") ||
        eqStr(kind, "auto-continuation") ||
        (eqStr(kind, "channel") && typeof c === "string" && c.startsWith('<channel source="ccx" kind="heartbeat"')) ||
        (!pyTruthy(origin) && pyTruthy(src.get("isMeta")))
      ) {
        continue;
      }
      own = false;
    }
    return own;
  } catch (e) {
    if (e instanceof PyError) return false;
    throw e;
  }
}

/** 区間の終端 (最後の uuid)。壊れた行 (親が追記中の最後の行) は複製も読み捨てるので、終端も同じ規則で取る */
function lastUuid(lines: Parsed): string {
  if (lines === undefined) return "";
  let end: PyVal | undefined = "";
  for (const d of lines) {
    if (!isDict(d)) continue;
    const u = d.get("uuid");
    if (pyTruthy(u)) end = u;
  }
  return pyStr(end);
}

/** セッション開始時の cwd (最初に cwd を持つレコード)。読めなければ空 */
function sessionCwd(lines: Parsed): string {
  if (lines === undefined) return "";
  for (const d of lines) {
    if (d === undefined) continue;
    // python 版は object でない行で落ちて何も出さなかった
    if (!isDict(d)) return "";
    const cwd = d.get("cwd");
    if (pyTruthy(cwd)) return pyStr(cwd);
  }
  return "";
}

type CopyResult = {
  end: string;
  /** 前回の子の続きか (cont)、そのうえ前回の子に渡した行を重ねて写したか (overlap)。前回の子が無ければ空 */
  mode: "" | "cont" | "overlap";
};

/**
 * 区間の複製を <transcript の dir>/<child>.jsonl に書く。失敗したら投げる (書きかけの複製は消す:
 * 残すと resume の一覧に壊れたセッションが出る)
 */
function copySection(src: string, oldId: string, newId: string, prevEnd: string): CopyResult {
  const lines = readlines(readFileSync(src));
  let start = 0;
  // message ごとの最初の行 (並列の tool_use は同じ id の別の行に書かれ、thinking の行が同じ message の頭に来る)、
  // tool_use の id ごとのその行とその message の最初の行、tool_result が来た行。境界より前の行は写さないので境界で捨てる
  let firstRow = new Map<string, number>();
  let useRow = new Map<string, [number, number]>();
  let resultRow = new Map<string, number>();
  let p: number | undefined;
  lines.forEach((line, i) => {
    const d = pyTryLoads(line);
    if (!isDict(d)) return;
    const m = d.get("message");
    const c = isDict(m) ? m.get("content") : undefined;
    // message id の無い行は行ごとに別の message (None に潰すと無関係な行が同じ頭を持つ)
    const id = isDict(m) ? m.get("id") : undefined;
    const mid = pyTruthy(id) ? hashKey(id) : hashKey(i);
    if (!firstRow.has(mid)) firstRow.set(mid, i);
    for (const b of Array.isArray(c) ? c : []) {
      if (isDict(b) && eqStr(b.get("type"), "tool_use")) useRow.set(hashKey(b.get("id")), [i, firstRow.get(mid) ?? i]);
      else if (isDict(b) && eqStr(b.get("type"), "tool_result")) resultRow.set(hashKey(b.get("tool_use_id")), i);
    }
    if (eqStr(d.get("type"), "system") && eqStr(d.get("subtype"), "compact_boundary")) {
      start = i;
      p = undefined;
      firstRow = new Map();
      useRow = new Map();
      resultRow = new Map();
    } else if (prevEnd !== "" && eqStr(d.get("uuid"), prevEnd)) {
      p = i;
    }
  });
  if (p !== undefined) {
    // 前回の子に渡した区間を写し直さない。終端の次の行から写すが、終端までに始まった message の tool_use か
    // その結果が終端より後に来ているなら、その message の最初の行から写す (tool_result だけで始まる複製は resume が中身を
    // 読み捨て、extended thinking では tool_use と同じ message の thinking も API に返す必要があるため)
    const pp = p;
    const openHeads = [...useRow.entries()]
      .filter(([tid, [u, h]]) => h <= pp && pp < Math.max(u, resultRow.get(tid) ?? -1))
      .map(([, [, h]]) => h);
    start = openHeads.length > 0 ? Math.min(...openHeads) : pp + 1;
  }
  const mode: CopyResult["mode"] = p === undefined ? "" : start <= p ? "overlap" : "cont";
  const dst = join(dirname(src), `${newId}.jsonl`);
  let end: PyVal | undefined = "";
  let fd: number | undefined;
  try {
    fd = openSync(dst, "wx");
    for (const line of lines.slice(start)) {
      const d = pyTryLoads(line);
      // 親が追記中の最後の行は壊れていることがある。読み捨てる
      if (!isDict(d)) continue;
      if (eqStr(d.get("sessionId"), oldId)) d.set("sessionId", newId);
      appendFileSync(fd, `${pyDumps(d)}\n`);
      const u = d.get("uuid");
      if (pyTruthy(u)) end = u;
    }
    closeSync(fd);
    fd = undefined;
  } catch (e) {
    if (fd !== undefined) closeSync(fd);
    // python 版と同じく、作れなかった (既にあった) ときも含めて消す
    if (existsSync(dst)) rmSync(dst, { force: true });
    throw e;
  }
  return { end: pyStr(end), mode };
}

// ---------------------------------------------------------------- ledger

/** compact#N の節。次の区間の子が後ろに書き足していても、自分の見出しから次の区間の見出しの手前までしか見ない */
function section(ledger: string, n: number): string[] {
  let text: string;
  try {
    text = readFileSync(ledger, "utf8");
  } catch {
    return [];
  }
  const h = `compact#${n} `;
  let on = false;
  const out: string[] = [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (const line of lines) {
    // 区間の境界は `## … compact#<数字>` の見出しだけ。子の本文に `## ` で始まる引用が入っても割れない
    if (/^## .* compact#[0-9]+ /.test(line)) on = line.includes(h);
    if (on) out.push(line);
  }
  return out;
}

/** `retro: ` 行まであれば done、4 節が種類ごとに揃えば partial (ledger は揃ったが retro は途中)、どちらも無ければ failed */
function classify(ledger: string, n: number): "done" | "partial" | "failed" {
  const s = section(ledger, n);
  if (s.some((l) => l.startsWith("retro: "))) return "done";
  for (const h of ["判断", "訂正", "学び", "未完の作業"]) {
    const re = new RegExp(`^### ${h}[\\s]*$`);
    if (!s.some((l) => re.test(l))) return "failed";
  }
  return "partial";
}

// ---------------------------------------------------------------- runner (detach された側)

/** hook が env (RF_*) で渡した値で子を走らせ、ledger の中身で marker を閉じる */
async function runner(c: Common): Promise<number> {
  const e = c.env;
  const sessionId = e.RF_SESSION_ID ?? "";
  let cwd = e.RF_CWD ?? "";
  const sessionCwdV = e.RF_SESSION_CWD ?? "";
  const ledger = e.RF_LEDGER ?? "";
  const n = Number(e.RF_N ?? "0");
  const child = e.RF_CHILD ?? "";
  const prompt = e.RF_PROMPT ?? "";
  // 子に渡る env から外す (子のツールに受け渡しの値を漏らさない)。ccx もこの env で呼ぶ (shell 版の unset と同じ)
  for (const k of Object.keys(e)) if (k.startsWith("RF_")) delete e[k];
  const s = new Session(c, sessionId);
  // setsid nohup の下にいる。親 claude の HUP はここには届かないが、shell 版と同じく無視しておく
  process.on("SIGHUP", () => {});

  // child 行は ledger の末尾に追記するだけで、ledger を書き換えない (書き換えはその間に別の区間の子が書いた分を消す)。
  // 区間との対応は行の compact#N で取る。marker の確認と書き込みは hook の見出し追記と同じ lock の中で行う
  const closeSection = (st: string, line: string): void => {
    s.locked(ledger, `compact#${n}`, false, () => {
      try {
        appendFileSync(ledger, `${line}\n`);
      } catch {
        // 書けなくても marker は閉じる
      }
      s.histSet(n, st);
      // marker は最新の区間の状態を持つ。後の compact の子が既に started / 済みなら上書きしない
      const cur = cat(s.metaFile("retro-fork"));
      if (cur === "" || cur.includes(` compact#${n} `)) s.mark(`${st} ${utcStamp()} compact#${n} ${child} ${ledger}`);
      else s.log(`marker kept (newer): ${cur}`);
    });
    // 子のセッションは区間を閉じた時点で用済み。子は -p で自分の retro の Step 5 に届かないので、archived はここで立てる
    if (!s.ccx("session", "mark", "archived", child)) s.log(`archive failed: ${child}`);
  };

  let childPid: number | undefined;
  let resultPath: string | undefined;
  let killed = false;
  // TERM で止められても marker を閉じる (止まるのはホストの停止か明示的な kill のときだけ)
  const onKill = (): void => {
    if (killed) return;
    killed = true;
    if (childPid !== undefined) killGroup(childPid, "SIGTERM");
    if (resultPath !== undefined) rmSync(dirname(resultPath), { recursive: true, force: true });
    const st = classify(ledger, n);
    closeSection(st, `child: compact#${n} ${child} (${st}: killed)`);
    s.log(`${st} compact#${n} killed`);
    process.exit(0);
  };
  process.on("SIGTERM", onKill);
  const start = Math.floor(Date.now() / 1000);

  // 子の設定 (詳しい理由は shell 版の注記):
  //   --resume <複製>  --fork-session は付けない。複製は子専用なので、子はそこに書き足してよい
  //   RETRO_FORK=1 / DISABLE_COMPACT=1  再帰止めと、最初のターンで区間が要約に畳まれないための compact 止め
  //   CLAUDE_CODE_CHILD_SESSION / CLAUDE_CODE_SESSION_ID を外す (子が transcript を書かない / 親の id と取り違える)
  //   --setting-sources local + --settings <hooks>  user settings を外し、PreToolUse / PostToolUse の hook だけを渡す
  //   --strict-mcp-config / --dangerously-skip-permissions / 上限で TERM、60 秒後に KILL
  // 抽出に失敗したら、または PreToolUse が 1 本も残らなければ子を立てない (ゲートと redaction の無いまま全ツールで走らせない)
  // 子に渡す hooks は配線の起点なので、相対パスの HOME / CLAUDE_CONFIG_DIR からは引かない (settings.json が無いのと同じ)
  const rootHome = absoluteHome(c.home);
  const configDir = e.CLAUDE_CONFIG_DIR ? absoluteHome(e.CLAUDE_CONFIG_DIR) : rootHome === undefined ? undefined : join(rootHome, ".claude");
  const hooks = configDir === undefined ? undefined : childHooks(join(configDir, "settings.json"), c.log);
  if (hooks === undefined) {
    process.off("SIGTERM", onKill);
    closeSection("failed", `child: compact#${n} ${child} (failed: hooks unreadable)`);
    s.log(`failed compact#${n} hooks unreadable${configDir === undefined ? " (CLAUDE_CONFIG_DIR or HOME is not an absolute path)" : ""}`);
    return 0;
  }
  if (c.limitNote !== undefined) s.log(c.limitNote);
  s.log(`child compact#${n} limit=${c.limit}s`);
  // cwd は transcript の project dir に合わせる。resume はその dir から複製を探すので、親が後で別の dir に cd していても
  // transcript に記録されたセッション開始時の cwd を使う
  if (sessionCwdV !== "") cwd = sessionCwdV;
  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(e)) if (v !== undefined) childEnv[k] = v;
  delete childEnv.CLAUDE_CODE_CHILD_SESSION;
  delete childEnv.CLAUDE_CODE_SESSION_ID;
  childEnv.RETRO_FORK = "1";
  childEnv.DISABLE_COMPACT = "1";
  const argv = [
    "-p", "--resume", child, "--setting-sources", "local", "--settings", hooks, "--strict-mcp-config",
    "--dangerously-skip-permissions", "--output-format", "json", prompt,
  ];
  const { rc, result } = await runChild(c, childEnv, isDir(cwd) ? cwd : process.cwd(), argv, (pid, path) => {
    childPid = pid;
    resultPath = path;
  });
  if (killed) return await new Promise<number>(() => {});
  process.off("SIGTERM", onKill);
  const dur = Math.floor(Date.now() / 1000) - start;
  const st = classify(ledger, n);
  closeSection(st, `child: compact#${n} ${child} (${st}, rc=${rc}, ${dur}s)`);
  // 所要とコストの実測を区間ごとに残す
  s.log(`${st} compact#${n} child=${child} rc=${rc} dur=${dur}s ${summarize(result)}`);
  return 0;
}

function killGroup(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {
      // 先に終わった
    }
  }
}

/**
 * 子を走らせて終わりを待つ。`timeout -k 60 <上限> claude ...` と同じ: 上限で TERM、その 60 秒後も残っていれば KILL。
 * exit code も timeout と同じ (期限切れは 124、KILL まで要ったら 137、signal で死んだら 128+番号)。
 * 子の stdout (--output-format json の結果) は一時ファイルに受け、stderr は log に足す
 */
async function runChild(
  c: Common,
  env: Record<string, string>,
  cwd: string,
  args: string[],
  started: (pid: number, resultPath: string) => void,
): Promise<{ rc: number; result: string }> {
  const bin = Bun.which(c.claudeCmd, { PATH: env.PATH ?? "" });
  const dir = mkdtemp();
  const resultPath = join(dir, "result");
  const outFd = openSync(resultPath, "w");
  let errFd: number | "ignore" = "ignore";
  try {
    errFd = openSync(c.log, "a");
  } catch {
    // log を開けなければ捨てる
  }
  try {
    if (bin === null) return { rc: 127, result: "" };
    let proc: Bun.Subprocess;
    try {
      // 期限で孫ごと止められるよう、子は別の group (session) で起こす
      proc = Bun.spawn([bin, ...args], { env, cwd, stdio: ["ignore", outFd, errFd], detached: true });
    } catch {
      return { rc: 126, result: "" };
    }
    started(proc.pid, resultPath);
    let state = "running" as "running" | "term" | "kill";
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const termTimer = setTimeout(() => {
      state = "term";
      killGroup(proc.pid, "SIGTERM");
      killTimer = setTimeout(() => {
        state = "kill";
        killGroup(proc.pid, "SIGKILL");
      }, 60_000);
    }, c.limit * 1000);
    await proc.exited;
    clearTimeout(termTimer);
    clearTimeout(killTimer);
    let rc: number;
    if (state === "kill") rc = 137;
    else if (state === "term") rc = 124;
    else if (proc.exitCode !== null) rc = proc.exitCode;
    else rc = 128 + (typeof proc.signalCode === "string" ? (signalNumbers[proc.signalCode] ?? 0) : 0);
    let result = "";
    try {
      result = readFileSync(resultPath, "utf8");
    } catch {
      // 読めなければ空
    }
    return { rc, result };
  } finally {
    closeSync(outFd);
    if (typeof errFd === "number") closeSync(errFd);
    rmSync(dir, { recursive: true, force: true });
  }
}

const signalNumbers = osConstants.signals as Record<string, number | undefined>;

function mkdtemp(): string {
  return mkdtempSync(join(tmpdir(), "cc-runtime-retro-fork-"));
}

/** `jq -c '{num_turns, total_cost_usd, is_error, usage}'`。JSON の object でなければ空 */
function summarize(result: string): string {
  let v: unknown;
  try {
    v = JSON.parse(result);
  } catch {
    return "";
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) return "";
  const o = v as Record<string, unknown>;
  return JSON.stringify({
    num_turns: o.num_turns ?? null,
    total_cost_usd: o.total_cost_usd ?? null,
    is_error: o.is_error ?? null,
    usage: o.usage ?? null,
  });
}

/**
 * 子に渡す hooks: user settings の PreToolUse / PostToolUse だけ (herdr-state は親の pane を書き換えるので外す)。
 * shell 版の jq と同じく、読めない・形が違う・PreToolUse が 1 本も残らないときは undefined
 */
function childHooks(settingsPath: string, logPath: string): string | undefined {
  const fail = (msg: string): undefined => {
    try {
      appendFileSync(logPath, `jq: error: ${msg}\n`);
    } catch {
      // 書けなくてよい
    }
    return undefined;
  };
  let text: string;
  try {
    text = readFileSync(settingsPath, "utf8");
  } catch {
    return fail(`Could not open ${settingsPath}`);
  }
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    return fail(`${settingsPath} is not valid JSON`);
  }
  try {
    const top = index(root, "hooks");
    const pick = (k: string): unknown => {
      const v = index(top, k);
      return v === null || v === false ? [] : v;
    };
    const out: Record<string, unknown[]> = {};
    for (const k of ["PreToolUse", "PostToolUse"]) {
      out[k] = values(pick(k)).map((entry) => {
        const hs = values(index(entry, "hooks")).filter((h) => {
          const cmd = index(h, "command");
          const s = cmd === null || cmd === false ? "" : cmd;
          if (typeof s !== "string") throw new Error("cannot be matched, as it is not a string");
          return !/herdr-state/.test(s);
        });
        return setKey(entry, "hooks", hs);
      });
    }
    const count = (out.PreToolUse ?? []).reduce<number>((acc, entry) => acc + length(index(entry, "hooks")), 0);
    if (count <= 0) return fail("no PreToolUse hooks");
    return JSON.stringify({ hooks: { PreToolUse: out.PreToolUse, PostToolUse: out.PostToolUse } });
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}

/** jq の `.k` (null と object だけを引ける) */
function index(v: unknown, k: string): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v !== "object" || Array.isArray(v)) throw new Error(`Cannot index ${Array.isArray(v) ? "array" : typeof v} with "${k}"`);
  const o = v as Record<string, unknown>;
  return Object.hasOwn(o, k) ? o[k] : null;
}
/** jq の `.[]` (配列と object の値。それ以外は落ちる) */
function values(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (v !== null && typeof v === "object") return Object.values(v as Record<string, unknown>);
  throw new Error(`Cannot iterate over ${v === null ? "null" : typeof v}`);
}
/** jq の `.k = v` (null は object になる) */
function setKey(v: unknown, k: string, x: unknown): unknown {
  if (v === null) return { [k]: x };
  if (typeof v !== "object" || Array.isArray(v)) throw new Error(`Cannot index with "${k}"`);
  return { ...(v as Record<string, unknown>), [k]: x };
}
/** jq の length */
function length(v: unknown): number {
  if (v === null) return 0;
  if (Array.isArray(v)) return v.length;
  if (typeof v === "string") return [...v].length;
  if (typeof v === "number") return Math.abs(v);
  if (typeof v === "object") return Object.keys(v as object).length;
  throw new Error("boolean has no length");
}

// ---------------------------------------------------------------- hook (PreCompact)

/** jq -r '.x // empty' の値 (null と false は空) */
function field(d: unknown, k: string): string {
  if (d === null || typeof d !== "object" || Array.isArray(d)) return "";
  const v = (d as Record<string, unknown>)[k];
  if (v === undefined || v === null || v === false) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(v);
}

/** `TZ=Asia/Tokyo date +'%Y-%m-%d %H:%M JST'` (日本は夏時間が無いので +9 時間で足りる) */
function jstStamp(): string {
  const d = new Date(Date.now() + 9 * 3600_000).toISOString();
  return `${d.slice(0, 10)} ${d.slice(11, 16)} JST`;
}

export const precompactRetroFork: Handler = async (ctx) => {
  const isRunner = ctx.argv[0] === "--run";
  const c = common(ctx.env, isRunner);
  if (isRunner) return await runner(c);

  const input = await ctx.stdin();
  if (ctx.env.RETRO_FORK) return 0;
  let payload: unknown;
  try {
    payload = JSON.parse(input);
  } catch {
    payload = undefined;
  }
  const sessionId = field(payload, "session_id");
  const cwd = field(payload, "cwd");
  const transcript = field(payload, "transcript_path");
  const trigger = field(payload, "trigger");
  if (sessionId === "") return 0;
  const s = new Session(c, sessionId);
  const meta = (k: string) => cat(s.metaFile(k));

  // 親の context 使用量。statusline が毎描画で /tmp/claude-session-<id>-ctx に "<pct> <size>" を書く (hook 入力には使用率が無い)。
  // -p のセッションには statusline が無いので ?
  const ctxLine = cat(sessionFile(sessionId, "ctx"));
  const sp = ctxLine.indexOf(" ");
  let pct = sp >= 0 ? ctxLine.slice(0, sp) : ctxLine;
  let window = sp >= 0 ? ctxLine.slice(sp + 1) : ctxLine;
  if (pct === "" || pct === ctxLine) {
    pct = "?";
    window = "?";
  }
  const parsed = readTranscript(transcript);
  const tokens = lastTokens(parsed) || "0";

  // 親の compact でなければ子を立てない。subagent の auto compact でもこの hook は親の session_id / transcript_path で呼ばれ、
  // agent_id は PreCompact にだけ入らない (anthropics/claude-code#91910)。親の tokens が (autoCompactWindow − 33000) の 83% より
  // 下で、subagent の transcript が直近 90 秒以内に書かれていれば subagent の compact とみなす。窓が分からなければ判定を外す
  // REMOVE WHEN: PreCompact に agent_id が入るようになったら、agent_id の判定だけを残して tokens の判定を消す
  const agentId = field(payload, "agent_id");
  if (agentId !== "") {
    s.log(`skipped: subagent compact (agent_id ${agentId})`);
    return 0;
  }
  let win = ctx.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW || settingsWindow(join(ctx.env.CLAUDE_CONFIG_DIR || join(c.home, ".claude"), "settings.json"));
  // 数でなければ 0 (コマンドとしても評価しない)。10 桁以上は実在しない窓なので判定を外す
  if (!/^[0-9]+$/.test(win) || win.length > 9) win = "0";
  const threshold = Math.trunc(((Number(win) - 33000) * 83) / 100);
  if (trigger === "auto" && Number(tokens) < threshold && subagentActive(transcript)) {
    s.log(`skipped: not the parent's compact (tokens=${tokens} < (autoCompactWindow ${win} - 33000) * 83%)`);
    return 0;
  }

  // 親が自分で ta.session.retro を回している最中は、その区間の retro を親自身が持っている。子まで立てると二重に出荷する。
  // 手動の compact は人が区間を選んだものなので、常に立てる
  if (trigger === "auto" && retroOwned(parsed)) {
    s.log(`skipped: the parent is running ta.session.retro (tokens=${tokens} pct=${pct})`);
    ctx.out(`この区間の retro は実行中の親自身が持っていて、子は立てていない。compact 後も retro を続けるなら、要約に無い部分は transcript (${transcript}) の境界より前を読むこと。要約にこのパスを残すこと。\n`);
    return 0;
  }

  // 以降の道具 (ccx / runner / 子) は親の session id を CLAUDE_CODE_SESSION_ID で受け、hook 入力の cwd で走る
  c.env.CLAUDE_CODE_SESSION_ID = sessionId;
  try {
    process.chdir(cwd);
  } catch {
    // cd できなければそのまま (shell の `cd ... || true`)
  }
  // cc-sid <session id> と同じ sid (core/human-id.ts の導き方)
  const sid = computeHumanId(sessionId);

  // ledger はセッションごとに 1 本で、セッションの dir に置く (meta/ の下は ccx が metadata として読むので置かない)。
  // 旧方式の notes dir (<repodir>-<sid>-retro-ledger) が同じ sid で既にあれば、N が 1 に戻らないようそちらを使い続ける
  let ledger: string;
  const legacy = legacyNotesDir(ctx.env.NOTES_DIR_ROOT || join(c.home, "notes"), sid);
  if (legacy !== undefined) {
    ledger = join(legacy, "30-retro-ledger.md");
  } else {
    const sdir = join(c.home, ".claude", "sessions", sessionId);
    try {
      mkdirSync(sdir, { recursive: true });
    } catch {
      s.log(`failed: session dir unwritable (${sdir})`);
      s.mark(`failed ${utcStamp()} compact#? - -`);
      return 0;
    }
    ledger = join(sdir, "retro-ledger.md");
  }

  // 応答が 1 つも無い transcript (probe の空セッション / 読めない) は retro する材料が無いので子を立てない。marker は skipped にする
  // (無いと retro は「compact は起きていない」と読む)。ledger の欄は前の区間の ledger を指したまま残す
  if (tokens === "0") {
    s.log(`skipped: no assistant usage in ${transcript || "(none)"}`);
    s.mark(`skipped ${utcStamp()} compact#? - ${isFile(ledger) ? ledger : "-"}`);
    return 0;
  }

  // 区間の終端が前回の子と同じなら子を立てない (subagent の compact の繰り返し)。marker / 履歴 / ledger は前回のまま残す
  const end = lastUuid(parsed);
  if (end !== "" && end === meta("retro-fork-end")) {
    ctx.out(`compact 前の区間の retro は前回の子に渡し済み (記録は ${ledger})。要約にこのパスを残すこと。\n`);
    s.log(`skipped: same end ${end} as the previous child (trigger=${trigger} pct=${pct} tokens=${tokens})`);
    return 0;
  }
  // 最後の応答の tokens が前回の子と同じなら、親はその後 1 度も応答していない (subagent の完了通知で終端だけが進んだ形)。
  // 手で呼んだ manual はそのまま立てる
  if (trigger === "auto" && tokens === meta("retro-fork-tokens")) {
    ctx.out(`compact 前の区間の retro は前回の子に渡し済み (記録は ${ledger})。要約にこのパスを残すこと。\n`);
    s.log(`skipped: same tokens ${tokens} as the previous child (trigger=${trigger} pct=${pct})`);
    return 0;
  }

  const sCwd = sessionCwd(parsed);
  const ts = jstStamp();
  // 数えるのは区間の見出しだけ。runner の closeSection と同じ lock の中で数えて足す
  // `exec 9> lock` が失敗しても shell は先へ進む (subshell の `( … ) 9> lock` とは違う) ので、lock の無いまま数える
  const heading = s.locked(ledger, "heading", true, () => {
    let count = 0;
    try {
      count = readFileSync(ledger, "utf8")
        .split("\n")
        .filter((l) => /^## .* compact#[0-9]+ /.test(l)).length;
    } catch {
      // 無い
    }
    const n = count + 1;
    if (!existsSync(ledger)) {
      try {
        writeFileSync(ledger, `---\ntitle: "retro ledger: compact 前の記録"\nsession: ${sessionId}\n---\n\n# retro ledger\n`);
      } catch {
        // 書けなければ下の追記も失敗する
      }
    }
    const h = `## ${ts} compact#${n} ${trigger} parent ${sessionId} ${pct}% (${tokens} tokens / ${window})`;
    try {
      appendFileSync(ledger, `\n${h}\n`);
    } catch {
      // 書けなくても子は立てる (shell 版と同じ)
    }
    return { n, h };
  });
  const n = heading?.n ?? 1;
  const headingLine = heading?.h ?? `## ${ts} compact#${n} ${trigger} parent ${sessionId} ${pct}% (${tokens} tokens / ${window})`;

  const child = randomUUID();
  const prevEnd = meta("retro-fork-end");
  let copy: CopyResult;
  try {
    copy = copySection(transcript, sessionId, child, prevEnd);
  } catch (err) {
    try {
      appendFileSync(c.log, `${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}\n`);
    } catch {
      // log に書けなくてよい
    }
    try {
      appendFileSync(ledger, `child: compact#${n} - (failed: copy)\n`);
    } catch {
      // 書けなくてよい
    }
    s.locked(ledger, `hist compact#${n}`, false, () => s.histSet(n, "failed"));
    s.mark(`failed ${utcStamp()} compact#${n} - ${ledger}`);
    s.log(`failed compact#${n} copy of ${transcript}`);
    ctx.out(`retro の複製を作れなかった (${ledger})。compact 前の全文は親の transcript に残る。\n`);
    return 0;
  }

  // 前回の子の続きの区間なら、先頭が会話の途中であることを子に伝える。前回の子に渡した行を重ねて写したなら、その範囲の
  // 終端と、子が位置を確かめられる自分の JSONL も伝える (resume した context には行の uuid が出ない)
  let cont = "";
  if (copy.mode === "cont" || copy.mode === "overlap") {
    cont = " (前回の子が受け持った区間の続きで、先頭は会話の途中から始まる。前置きが見えない判断は見えている範囲で書く";
  }
  // shell の ${TRANSCRIPT%/*}
  const transcriptDir = transcript.includes("/") ? transcript.slice(0, transcript.lastIndexOf("/")) : transcript;
  if (copy.mode === "overlap") {
    cont += `。先頭から uuid ${prevEnd} の行までは tool のやり取りを保つために重ねて写した前回の子の範囲なので、retro の対象にしない (位置は自分の JSONL ${transcriptDir}/${child}.jsonl で uuid を引けば分かる)`;
  }
  if (cont !== "") cont += ")";
  const prompt = retroForkPrompt({ sessionId, sid, n, cont, ledger, heading: headingLine, limit: c.limit });

  s.locked(ledger, `hist compact#${n}`, false, () => s.histSet(n, `started@${utcStamp()}`));
  s.mark(`started ${utcStamp()} compact#${n} ${child} ${ledger}`);
  // 終端は複製が書いた最後の uuid。子が走る区間は成否を待たずに記録する (failed の区間は親の retro が JSONL を読み直す)。
  // 複製に失敗した区間は子が走っていないので記録せず、次の PreCompact で打ち直す
  if (copy.end !== "" && !s.ccx("session", "meta", "set", `retro-fork-end=${copy.end}`, sessionId)) s.log(`end write failed: ${copy.end}`);
  if (!s.ccx("session", "meta", "set", `retro-fork-tokens=${tokens}`, sessionId)) s.log(`tokens write failed: ${tokens}`);
  s.log(`started compact#${n} trigger=${trigger} pct=${pct} tokens=${tokens} child=${child} ledger=${ledger}`);

  spawnRunner(c, {
    RF_SESSION_ID: sessionId,
    RF_CWD: cwd,
    RF_SESSION_CWD: sCwd,
    RF_LEDGER: ledger,
    RF_N: String(n),
    RF_CHILD: child,
    RF_PROMPT: prompt,
  });

  ctx.out(`compact 前の区間の retro を子セッション ${child} が回している (記録は ${ledger})。要約にこのパスを残すこと。\n`);
  return 0;
};

/** settings.json の autoCompactWindow (`jq -r '.autoCompactWindow // empty'`)。無ければ空 */
function settingsWindow(path: string): string {
  try {
    return field(JSON.parse(readFileSync(path, "utf8")), "autoCompactWindow");
  } catch {
    return "";
  }
}

/** `ls -d <root>/*-<sid>-retro-ledger | head -1` */
function legacyNotesDir(root: string, sid: string): string | undefined {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return undefined;
  }
  const suffix = `-${sid}-retro-ledger`;
  const hit = names.filter((n) => !n.startsWith(".") && n.endsWith(suffix)).sort()[0];
  return hit === undefined ? undefined : join(root, hit);
}

/**
 * runner を detach して起こす。別の session (setsid) に置き、stdin / stdout は切り、stderr は log に足す
 * (shell 版の `setsid nohup "$SELF" --run < /dev/null > /dev/null 2>> "$LOG" &`)。hook はこれを待たない
 */
function spawnRunner(c: Common, rf: Record<string, string>): void {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(c.env)) if (v !== undefined) env[k] = v;
  Object.assign(env, rf);
  let errFd: number | "ignore" = "ignore";
  try {
    errFd = openSync(c.log, "a");
  } catch {
    // log を開けなければ捨てる
  }
  try {
    const proc = Bun.spawn([...selfCommand(), "hook", "precompact-retro-fork", "--run"], {
      env,
      cwd: process.cwd(),
      stdio: ["ignore", "ignore", errFd],
      detached: true,
    });
    proc.unref();
  } catch (err) {
    try {
      appendFileSync(c.log, `${err instanceof Error ? err.message : String(err)}\n`);
    } catch {
      // 書けなくてよい
    }
  } finally {
    if (typeof errFd === "number") closeSync(errFd);
  }
}
