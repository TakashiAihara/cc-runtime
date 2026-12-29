// Stop: 無言停止 (何も言わずに turn を終える) を見つけて 1 回だけ押し戻し、止まった理由の印 (ccx session meta `stopped`) を書く。
// claude-config の hook-scripts/stop-continuation-guard.py を移したもの。
// 使い方: cc-runtime hook stop-continuation-guard                     (Stop)
//         cc-runtime hook stop-continuation-guard session-start [値]  (SessionStart の判定し直し。stopped-marker-clear が切り離して起こす)
//
// 押し戻し: Opus 系がツール実行後に follow-up を生成せず turn を終える既知症状 (anthropics/claude-code #47903 / #77201 系) への対策。
// CLI 更新では直らないモデル挙動なので、transcript の末尾で「無言のまま終わったか」だけを判定し、無言なら decision: block で続けさせる。
// block するのは、最後が tool_result のまま終わった停止と、最後の assistant 行が空テキスト / thinking だけの停止の 2 つ。
// 何か言って止まった停止の文面では判定しない (文末の継続予告などの判定は誤爆源にしかならず 2026-07-23 に撤去。
// 「やると言って止まる」停止を判断モデルで見つけて押し戻す仕組みも、誤報が約 7 割で 2026-10-22 に撤去した)。
//
// 安全弁:
//   - stop_hook_active=true は無条件で通す (nudge は 1 停止につき 1 回)。ただし止まった理由の判定はする
//     (押し戻された後に「CI を待ちます」と書いて止まる停止がちょうど待ちの本命)
//   - tool_result に中断 / 拒否の印があれば通す (ユーザーの意図的停止)
//   - CLAUDE_STOP_GUARD_DISABLE=1 で全通し。ただし working のまま残った印を unknown にする後始末 (unstick) は走る
//   - block と判定したら 0.5 秒 + 1.0 秒の再読を 2 回 (最終テキストの書き込みとの TOCTOU)。再読の前に Stop の入力の
//     last_assistant_message を見て、このターンにまだ書かれていない本文ならそれで判定し直す (:payload-text。待たない)
// fail-open: 入力が壊れている・transcript が無いときは通す。品質の nudge なので、誤 block で毎回止めるより黙って引っ込む。
// 判定ログ: ~/.claude/stop-guard.log (block / allow と理由)。ディレクトリは作らない (無ければ書かない)。
//
// 止まった理由の印 (値: external ✋ 相手待ち / user 🤔 あなた待ち / unexpected 🚨 予期せぬ停止 / reported 📭 終わった /
// unknown ❔ 決められない / working 🏃 作業中)。本文で止まった停止は、ターンを始めた人の入力と最終文を判断モデル (core/decider.ts。
// free → local → jev の順) に聞いて決める。応答に判断待ち / 依頼の見出しの中身が残っていれば external / reported を user に寄せる
// (core/stop-guard.ts の pendingOnUser)。押し戻す停止は working。押し戻された後にまた無言で止まったら判断モデルに聞かず unexpected。
// 秘密らしい文字列があるとき・どの provider も答えないときは unknown。状態を決めずに抜ける経路は、印が working のときだけ unknown にする。
// ccx の heartbeat のターン (待機中に cache を温めるだけ) は印に触らず、判断モデルも呼ばない。
// user / external と判定したら done marker (archived) を降ろす (done は keepalive を止め、返事の 1 リクエスト目が cache なしになる)。
// 印の今の値は ~/.claude/sessions/<id>/meta/stopped を直に読み、同じ値なら ccx を呼ばない。書いた後は herdr の sidebar にも送る
// (herdr-stopped-token と同じ処理を同じプロセスの中で呼ぶ。python 版は helper を別プロセスで起こし 7 秒で止めていた。
// ここではロックの待ち 3 秒 + herdr の 3 秒で必ず終わる)。
//
// session-start: SessionStart (startup / resume) で、印が無い / unknown / working のセッションの直近のターンを同じ判定で決め直す。
// 旧い設計で止まった印が残っていないセッションや、claude が途中で落ちたセッションが ❔ のまま居続けないため。
// 最終文を持たずに終わったターン (tool_result のまま / 入力に答えていない) は unexpected。tool_use のまま終わった形は Esc の中断と
// 区別できないので理由を決めない。判定できなければ working だけ unknown にする。起動した側が読んだ印の値を引数で受け
// (子が読み直すと、後から UserPromptSubmit が書いた新しいターンの working と取り違える)、判定の前後で印が動いていたら書かない。
// ホスト 1 本の排他 (core/stop-guard.ts の acquireRejudgeLock。python 版と同じファイルと flock) の中で判定し、
// 壁時計の上限 STOP_GUARD_REJUDGE_LIMIT 秒 (既定 180) を過ぎたら SIGALRM で終わる。
//
// python 版と同じ結果にするため、transcript の行と入力は python の json と同じく読み、値の扱いも python に合わせる
// (stop-guard-transcript.ts)。python 版が例外で落ちる入力 (入力が object でない JSON など) は、同じく stderr に例外を出して exit 1。
// ccx は python の subprocess と同じく起こし (core/py-subprocess.ts)、失敗の名前 (CalledProcessError / TimeoutExpired /
// FileNotFoundError) をログに残す。
import { closeSync, openSync, readFileSync, writeSync } from "node:fs";
import { exists, isFile } from "../../../core/fsx.ts";
import type { Ctx, Handler } from "../../../core/io.ts";
import { PyError } from "../../../core/py-error.ts";
import { pyDumps } from "../../../core/py-json.ts";
import { pyTryLoads } from "../../../core/py-json-loads.ts";
import { expanduser } from "../../../core/py-os.ts";
import { pyPopen } from "../../../core/py-subprocess.ts";
import { isDict, pyGet, PyNum, pyStr, type PyVal } from "../../../core/py-value.ts";
import {
  acquireRejudgeLock,
  attemptsNote,
  jevSkipReason,
  NoAnswer,
  pendingOnUser,
  promptSecretLike,
  STOPPED_VALUE,
  statusAnswer,
} from "../../../core/stop-guard.ts";
import { pyStrip, pyTruthy } from "../../../core/text.ts";
import { sendStoppedToken } from "./herdr-stopped-token.ts";
import {
  decide,
  type Entry,
  finalTextOf,
  isHeartbeatTurn,
  lastMessageEntries,
  lastPromptOf,
  lastRealTurn,
  previousFinalText,
  pyEq,
  TAIL_BYTES,
  tailLines,
  turnWrittenText,
  turnWrittenTextWide,
} from "./stop-guard-transcript.ts";

type Env = Readonly<Record<string, string | undefined>>;

const REASON =
  "Stop guard: タスク途中で停止した可能性を検知しました。" +
  "未完了の作業があればそのまま続行して完遂してください。" +
  "本当に完了している、またはユーザーの判断・入力が必要で止まる場合は、" +
  "現在の状態と待っている内容を明示する最終メッセージを出して終了してください。";


function noNul(p: string): string {
  if (p.includes("\0")) throw new PyError("ValueError", "embedded null byte");
  return p;
}

/** os.path.isfile。python の isfile は OSError と ValueError を False にし、型の違い (TypeError) は投げる */
function isfile(p: PyVal): boolean {
  if (typeof p === "string") return isFile(p);
  // 整数は python では fd として stat される。hook の fd は pipe なので通常のファイルとは見ない (近似)
  if (typeof p === "boolean" || (p instanceof PyNum && !p.isFloat)) return false;
  throw new PyError("TypeError", "stat: path should be string, bytes, os.PathLike or integer");
}

/** time.strftime("%Y-%m-%dT%H:%M:%S%z") (地方時) */
function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const off = -d.getTimezoneOffset();
  const a = Math.abs(off);
  return (
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}` +
    `${off >= 0 ? "+" : "-"}${p(Math.floor(a / 60))}${p(a % 60)}`
  );
}

// ── ログ・印・sidebar ─────────────────────────────────

class Guard {
  readonly logPath: string;

  constructor(readonly env: Env) {
    this.logPath = expanduser("~/.claude/stop-guard.log", env);
  }

  /** 判定ログに 1 行足す。書けなければ黙る (dir は作らない)。UTF-8 に書けない文字 (片割れの surrogate) は python と同じく落ちる */
  log(sessionId: PyVal, decision: string, why: string): void {
    const line = `${stamp()}\t${pyStr(sessionId)}\t${decision}\t${why}\n`;
    let fd: number;
    try {
      fd = openSync(this.logPath, "a");
    } catch {
      return;
    }
    try {
      if (!line.isWellFormed()) throw new PyError("UnicodeEncodeError", "'utf-8' codec can't encode character: surrogates not allowed");
      writeSync(fd, line);
    } catch (e) {
      if (e instanceof PyError) throw e;
    } finally {
      closeSync(fd);
    }
  }

  private sessionPath(sessionId: PyVal, rest: string): string {
    return expanduser(`~/.claude/sessions/${pyStr(sessionId)}/${rest}`, this.env);
  }

  /** 印 `stopped` の今の値 (前後の空白を落とす)。無ければ undefined */
  readStopped(sessionId: PyVal): string | undefined {
    const path = noNul(this.sessionPath(sessionId, "meta/stopped"));
    let bytes: Uint8Array;
    try {
      bytes = readFileSync(path);
    } catch {
      return undefined;
    }
    // open(errors="replace") の text mode: 壊れた byte は U+FFFD、改行は \n に揃える (BOM は残す)
    const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes).replace(/\r\n?/g, "\n");
    return pyStrip(text);
  }

  /** subprocess.run(argv, check=True, timeout=5) の失敗の名前。成功なら undefined */
  private async ccx(argv: PyVal[]): Promise<string | undefined> {
    try {
      const r = await pyPopen(argv, { env: this.env, stdin: "inherit", captureStdout: false, newSession: false, timeoutSec: 5, killOnTimeout: "child" });
      if (r.timedOut) return "TimeoutExpired";
      if (r.returncode !== 0) return "CalledProcessError";
      return undefined;
    } catch (e) {
      // OSError (起動できない) は名前を返す。TypeError / ValueError は python と同じく外に出す
      if (e instanceof PyError && e.name !== "TypeError" && e.name !== "ValueError") return e.name;
      throw e;
    }
  }

  /** 印 `stopped` を want に合わせる。変えたときだけ ccx を呼ぶ */
  async setStopped(sessionId: PyVal, want: string): Promise<string> {
    if (sessionId === "-" || this.readStopped(sessionId) === want) return "";
    const err = await this.ccx(["ccx", "session", "meta", "set", `stopped=${want}`, sessionId]);
    return err === undefined ? `:stopped=${want}` : `:stopped-error=${err}`;
  }

  /** ユーザー・外部待ちで止まったら done を降ろす (done は keepalive を止めるので、✋/🤔 の後の返信が cache 無しになる) */
  async lowerDone(sessionId: PyVal, stopped: string): Promise<string> {
    if (stopped !== "user" && stopped !== "external") return "";
    if (!exists(this.sessionPath(sessionId, "archived"))) return "";
    const err = await this.ccx(["ccx", "session", "mark", "archived", "--off", sessionId]);
    return err === undefined ? ":done-off" : `:done-off-error=${err}`;
  }

  /**
   * herdr の sidebar に印を直接送る (statusline は Stop hook の後に描き直されないので)。送る値は herdr-stopped-token が
   * pane ごとのロックの中で meta から読んで決める。対話セッションかの確認もそちらが持つ。送り終わるまで待つ
   */
  async pushHerdrStopped(sessionId: PyVal): Promise<void> {
    if (!this.env.HERDR_PANE_ID) return;
    // python 版は helper の argv に渡す。文字列でない・NUL を含む id はそこで落ちる
    if (typeof sessionId !== "string") throw new PyError("TypeError", "expected str, bytes or os.PathLike object");
    noNul(sessionId);
    try {
      await sendStoppedToken(this.env, sessionId, undefined);
    } catch {
      // helper の失敗は python 版でも見ない
    }
  }

  /**
   * 状態を決めずに抜ける経路 (transcript が無い / fail-open / 無効化) の後始末。working のまま残さず unknown にする。
   * working 以外 (待ちの理由) は触らない。何が起きても外に出さない
   */
  async unstick(sessionId: PyVal): Promise<void> {
    try {
      if (sessionId !== "-" && this.readStopped(sessionId) === "working") {
        this.log(sessionId, "allow", `unstick${(await this.setStopped(sessionId, "unknown")) || ":stopped-unchanged"}`);
        await this.pushHerdrStopped(sessionId);
      }
    } catch {
      // 後始末の失敗で hook の判定を変えない
    }
  }

  /** [印の値, ログ用の status]。決められないときの印の値は ""。応答文の検査 (jevSkipReason) は呼び出し側が先に済ませる */
  async judgeTurn(prompt: string, text: string): Promise<[string, string]> {
    if (promptSecretLike(prompt)) return ["", "skip:prompt"];
    let choice: string;
    let status: string;
    try {
      const a = await statusAnswer(prompt, text, this.env);
      choice = a.choice;
      status = `${choice}@${a.provider}${attemptsNote(a.attempts)}`;
    } catch (e) {
      choice = `error:${e instanceof NoAnswer ? "NoAnswer" : errName(e)}`;
      status = choice + attemptsNote(e instanceof NoAnswer ? e.attempts : []);
    }
    let stopped = Object.hasOwn(STOPPED_VALUE, choice) ? (STOPPED_VALUE[choice] ?? "") : "";
    // 相手待ち / 終わったと判定されても、応答にユーザーに返すものが残っていれば user に寄せる (「見なくてよい」と読ませない)
    if ((choice === "waiting_other" || choice === "none") && pendingOnUser(text)) stopped = "user";
    return [stopped, status];
  }
}

// ── 入力 ─────────────────────────────────────────

async function stdinBytes(ctx: Ctx): Promise<Uint8Array> {
  return ctx.stdinBytes !== undefined ? await ctx.stdinBytes() : new TextEncoder().encode(await ctx.stdin());
}

/** json.load(sys.stdin)。読めなければ undefined (UTF-8 として読めない・先頭が BOM・JSON でない) */
function loadStdin(bytes: Uint8Array): PyVal | undefined {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return undefined;
  return pyTryLoads(bytes);
}

const errName = (e: unknown): string => (e instanceof Error ? e.name : "Exception");

/** `x or default` */
const orElse = (v: PyVal | undefined, d: PyVal): PyVal => (pyTruthy(v) ? (v as PyVal) : d);

// ── Stop ────────────────────────────────────────

async function main(ctx: Ctx): Promise<number> {
  const g = new Guard(ctx.env);
  const raw = await stdinBytes(ctx);
  if (ctx.env.CLAUDE_STOP_GUARD_DISABLE === "1") {
    try {
      const p = loadStdin(raw);
      if (p === undefined) throw new PyError("JSONDecodeError", "");
      await g.unstick(orElse(pyGet(p, "session_id"), "-"));
    } catch {
      // 入力が読めなければ session が分からないので何もしない
    }
    return 0;
  }

  const payload = loadStdin(raw);
  if (payload === undefined) {
    g.log("-", "allow", "broken-stdin");
    return 0;
  }
  const sessionId = orElse(pyGet(payload, "session_id"), "-");
  const active = pyTruthy(pyGet(payload, "stop_hook_active"));
  const transcript = orElse(pyGet(payload, "transcript_path"), "");
  if (!pyTruthy(transcript) || !isfile(transcript)) {
    g.log(sessionId, "allow", "no-transcript");
    await g.unstick(sessionId);
    return 0;
  }
  const path = transcript as string;

  let entries: Entry[];
  let decision: string;
  let why: string;
  let pending: string;
  let plain: boolean;
  let tail = "";
  try {
    entries = lastMessageEntries(tailLines(path));
    [decision, why] = decide(entries);

    // Stop の入力の last_assistant_message。本文の行は transcript に遅れて書かれることがあるので、待つ前にこれで判定し直す。
    // このターンに書かれた最後の本文と同じなら使わない (tool を呼ぶ前に書いた本文で無言停止を素通りさせない)
    pending = pyStrip(pyStr(orElse(pyGet(payload, "last_assistant_message"), "")));
    // compact の直後は tail が attachment / api-request-blob の行だけで、会話の行が無いことがある。読み広げて同じ補正に通す。
    // 読み広げた行の最後の本文が入力の本文と違えば、どちらで終わったか分からないので判定しない。この経路は押し戻さない
    if (why === "no-message-entries" && pending !== "" && pending !== ".") {
      const [, wide, nbytes] = turnWrittenTextWide(path, entries);
      if (wide.length > 0) {
        entries = wide;
        [decision, why] = decide(entries);
        if (why === "has-final-text" && pending !== turnWrittenText(entries)) why = "stale-final-text";
        tail = `:tail-empty:wide=${Math.floor(nbytes / 1024)}K`;
      }
    }
    plain = why === "last-is-plain-user-message" && !isHeartbeatTurn(entries);
    if ((decision === "block" || plain) && pending !== "") {
      const [written, wide, nbytes] = turnWrittenTextWide(path, entries);
      // plain は末尾が入力なので written が常に "" で照合が効かない。前のターンの最終文と同じなら使わない
      // (応答が無かったターンの last_assistant_message は前のターンの応答のことがある)
      let usePayload = written !== undefined && pending !== written;
      if (usePayload && plain) {
        const previous = previousFinalText(path, entries);
        usePayload = previous !== undefined && previous !== pending;
      }
      if (usePayload) {
        const block = new Map<string, PyVal>([["type", "text"], ["text", pending]]);
        const synthetic = new Map<string, PyVal>([["type", "assistant"], ["message", new Map<string, PyVal>([["content", [block]]])]]);
        entries = [...wide, synthetic];
        [decision, why] = decide(entries);
        why += ":payload-text";
        plain = false;
        if (nbytes > TAIL_BYTES) why += `:wide=${Math.floor(nbytes / 1024)}K`;
      }
    }

    // 読み広げた経路は待たず、押し戻さない (再読は 256 KB の tail だけを読み、読み広げた entries を置き換えてしまう)
    if (tail !== "") {
      decision = "allow";
      plain = false;
      why += tail;
    }

    if (decision === "block" || plain) {
      for (const wait of [500, 1000]) {
        await Bun.sleep(wait);
        const entries2 = lastMessageEntries(tailLines(path));
        if (entries2.length === entries.length && (entries.length === 0 || pyEq(entries2[entries2.length - 1], entries[entries.length - 1]))) {
          continue;
        }
        entries = entries2;
        [decision, why] = decide(entries);
        why += plain ? ":rechecked-plain" : ":rechecked";
        if (decision === "allow") break;
      }
      // 末尾が人の入力のまま来た停止は、再読で無言と分かっても押し戻さない (本文より先に thinking だけの行が書かれる形があり、
      // 読んだ瞬間が本文の前だと誤って 🚨 が立ったまま残る)
      if (plain && decision === "block") decision = "allow";
    }
  } catch (e) {
    // 品質 nudge は壊れたら引っ込む (fail-open)
    g.log(sessionId, "allow", `error:${errName(e)}`);
    await g.unstick(sessionId);
    return 0;
  }

  const kind = why.split(":")[0] ?? "";
  if (active) {
    decision = "allow";
    why = `stop-hook-active:${why}`;
  }
  // stale-final-text は読み広げた行と last_assistant_message が食い違っていて、行をこの停止の証拠にできない
  if (kind !== "stale-final-text" && isHeartbeatTurn(entries)) {
    g.log(sessionId, "allow", `${why}:heartbeat`);
    return 0;
  }
  // 読める行が無いまま "." で止まったのは heartbeat の応答とみなし、待ちの印に触らない (working だけ unknown にする)
  if (kind === "no-message-entries" && pending === "." && !active) {
    g.log(sessionId, "allow", `${why}:dot-reply`);
    await g.unstick(sessionId);
    return 0;
  }

  let stopped = "";
  // 押し戻された後にまた無言で止まったのは「予期せぬ状態で止まった」そのもの。判断モデルに聞かずに決める。
  // 末尾が人の入力のまま来た停止 (plain) は、再読で見えたのが thinking だけのことがあるので除く
  if (active && (kind === "assistant-message-has-no-text" || kind === "ended-on-tool-result-without-followup") && !plain && tail === "") {
    stopped = "unexpected";
  }
  if (kind === "has-final-text") {
    const text = finalTextOf(entries);
    const prompt = lastPromptOf(entries);
    const skip = jevSkipReason("", text);
    if (skip !== "") {
      why += `:jev-skip=${skip}`;
    } else {
      let status: string;
      [stopped, status] = await g.judgeTurn(prompt, text);
      why += `:status=${status}`;
    }
  }

  // 押し戻す停止は作業が続くので working。止まる停止で理由を決められなかったときは unknown
  if (decision === "block") stopped = "working";
  else if (stopped === "") stopped = "unknown";

  why += await g.setStopped(sessionId, stopped);
  why += await g.lowerDone(sessionId, stopped);
  if (sessionId !== "-") await g.pushHerdrStopped(sessionId);
  g.log(sessionId, decision, why);
  if (decision === "block") ctx.out(`${pyDumps({ decision: "block", reason: REASON })}\n`);
  return 0;
}

// ── SessionStart の判定し直し ───────────────────────────

/** python の int(s) が受ける形。受けなければ undefined */
function pyInt(s: string): number | undefined {
  const t = pyStrip(s);
  if (!/^[+-]?\d+(_\d+)*$/u.test(t)) return undefined;
  return Number(t.replaceAll("_", ""));
}

/** signal.alarm(sec): sec 秒後に自分に SIGALRM を送る (既定の動作で終わる)。0 以下は掛けない */
function alarm(sec: number): void {
  const ms = sec * 1000;
  if (!(sec > 0) || ms > 2 ** 31 - 1) return;
  setTimeout(() => process.kill(process.pid, "SIGALRM"), ms).unref();
}

async function sessionStart(ctx: Ctx): Promise<number> {
  const g = new Guard(ctx.env);
  const payload = loadStdin(await stdinBytes(ctx));
  if (payload === undefined || !isDict(payload)) return 0;
  const sid = payload.get("session_id");
  if (typeof sid !== "string" || sid === "" || sid === "-") return 0;
  const source = payload.get("source");
  if ((source !== "startup" && source !== "resume") || ctx.env.CLAUDE_STOP_GUARD_DISABLE === "1") return 0;
  // 切り離した子が固まっても、ホスト 1 本の排他を握ったままにしない。排他の待ち (既定 120 秒) + 判定を賄う長さ
  alarm(pyInt(ctx.env.STOP_GUARD_REJUDGE_LIMIT || "180") ?? 60);
  // 起動した側が決めた印の値を引数で受ける。引数が無い (手で叩いた) ときだけ今の値を読む。空なら印が無い
  const start = ctx.argv.length > 1 ? (ctx.argv[1] ?? "") : (g.readStopped(sid) ?? "");

  const eligible = () => (start === "" || start === "unknown" || start === "working") && (g.readStopped(sid) ?? "") === start;
  if (!eligible()) return 0;
  // 同じホストの再判定を直列にする。待てなければ諦める。待つ間に印が動いたかもしれないので、取れた後にもう一度確かめる
  const lock = await acquireRejudgeLock(ctx.env);
  if (lock === null) {
    g.log(sid, "session-start", "lock-timeout");
    return 0;
  }
  if (!eligible()) return 0;
  let want = "";
  let why = "no-transcript";
  const path = orElse(payload.get("transcript_path"), "");
  try {
    const turn = pyTruthy(path) && isfile(path) ? lastRealTurn(path as string) : undefined;
    if (turn !== undefined) {
      const [prompt, kind, text] = turn;
      why = kind;
      if (kind === "has-final-text") {
        const skip = jevSkipReason("", text);
        if (skip !== "") {
          why += `:jev-skip=${skip}`;
        } else {
          let status: string;
          [want, status] = await g.judgeTurn(prompt, text);
          why += `:status=${status}`;
        }
      } else if (kind !== "user-interrupt-or-denial" && kind !== "ended-on-tool-use-likely-abort") {
        want = "unexpected";
      }
    }
  } catch (e) {
    why = `error:${errName(e)}`;
  }

  // 排他は判定の間だけ持つ。書き込みと sidebar への送りまで持つと、一斉の再開で後ろが待ち切れない
  lock.release();
  if (want === "" && start === "working") want = "unknown";
  // 判定している間に入力で working になった等、印が動いていたら上書きしない (best-effort。compare-and-set は ccx に無い)
  if (want !== "" && eligible()) {
    const result = await g.setStopped(sid, want);
    why += result;
    if (result.startsWith(":stopped=")) await g.pushHerdrStopped(sid);
  }
  g.log(sid, "session-start", why);
  return 0;
}

export const stopContinuationGuard: Handler = async (ctx) => {
  try {
    return ctx.argv[0] === "session-start" ? await sessionStart(ctx) : await main(ctx);
  } catch (e) {
    // python 版が例外で落ちる入力。python と同じく stderr に例外を出して exit 1 (Claude Code には止めない失敗)
    const msg = e instanceof Error ? e.message : String(e);
    ctx.err(`Traceback (most recent call last):\n  File "stop-continuation-guard.py", in <module>\n${errName(e)}: ${msg}\n`);
    return 1;
  }
};
