// stop-continuation-guard の spec が使う道具: 偽の手元の判断モデル (DECIDER_LOCAL_URL)、偽の ccx、transcript の行の組み立て、
// 1 テストの箱 (StopGuardBox)。claude-config の tests/stop-continuation-guard.sh の server.py / 偽 ccx / run / run_ss を写したもの。
// FakeProxy は core/decider の spec も使う。
import { expect } from "bun:test";
import { createServer, type Server, type Socket } from "node:net";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { flagsArgv, newPaneId, paneFiles, registerPaneFiles, stubHerdr } from "./herdr-helpers.ts";
import { newSessionId } from "./payload.ts";
import { type RunOptions, type RunResult, run } from "./run.ts";
import { Sandbox } from "./sandbox.ts";
import { hookCommand, IMPL } from "./targets.ts";
import { waitFor } from "./wait.ts";

/** 判断モデルが受けた 1 本の問い */
export type DeciderRequest = {
  method: string;
  path: string;
  contentType: string | null;
  auth: string | null;
  /** 受けた本文 (バイト列を UTF-8 で読んだもの) */
  raw: string;
  state: string;
  model: unknown;
  questions: Record<string, unknown>;
};

/**
 * 偽の判断モデル。mode は server.py と同じ形の文字列 (`<final_state>,<self_proceed>,<status>,<slow>`):
 *   500 / 最後の欄が status500  HTTP 500
 *   badjson                      JSON でない本文
 *   4 つ目の欄が slow / late     1.5 秒 / 5 秒待ってから答える (どちらも STATUS_TIMEOUT_SEC の 15 秒より短い)
 *   3 つ目の欄                   status の choice (DICT なら文字列でない値)。空なら 1 つ目から
 *                                (waiting_external → waiting_other、asks_user → waiting_user、それ以外 → none)
 * status 以外の問い (撤去した押し戻しの問い) は others に残す。テストの process の中で動く
 */
export class FakeDecider {
  mode = "completed,0.0";
  readonly status: DeciderRequest[] = [];
  readonly others: DeciderRequest[] = [];
  private readonly server: ReturnType<typeof Bun.serve>;

  constructor() {
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 30,
      fetch: async (req) => {
        const raw = await req.text();
        const body = JSON.parse(raw) as { state: string; model: unknown; questions: Record<string, unknown> };
        const rec: DeciderRequest = {
          method: req.method,
          path: new URL(req.url).pathname,
          contentType: req.headers.get("content-type"),
          auth: req.headers.get("authorization"),
          raw,
          state: body.state,
          model: body.model,
          questions: body.questions,
        };
        const mode = this.mode;
        const parts = mode.split(",");
        if (!("status" in body.questions)) {
          this.others.push(rec);
          return new Response("", { status: 500 });
        }
        // 待つ前に記録する。待ちの間に切った問いが、後のテストの記録に混ざらないように
        this.status.push(rec);
        if (parts[3] === "slow") await Bun.sleep(1500);
        if (parts[3] === "late") await Bun.sleep(5000);
        if (mode === "500" || parts.at(-1) === "status500") return new Response("", { status: 500 });
        if (mode === "badjson") return new Response("not json{", { status: 200 });
        const derived = ({ waiting_external: "waiting_other", asks_user: "waiting_user" } as Record<string, string>)[parts[0] ?? ""] ?? "none";
        const choice = parts.length > 2 && parts[2] ? parts[2] : derived;
        return Response.json({ answers: { status: { choice: choice === "DICT" ? { not: "a string" } : choice } } });
      },
    });
  }

  get url(): string {
    return `http://127.0.0.1:${this.server.port}/v1/systemone`;
  }

  /** 止まった理由の問いの state */
  states(): string[] {
    return this.status.map((r) => r.state);
  }

  reset(): void {
    this.status.length = 0;
    this.others.length = 0;
    this.mode = "completed,0.0";
  }

  stop(): void {
    this.server.stop(true);
  }
}

/** HTTPS の proxy の偽物。CONNECT の宛先を残して接続を閉じる (外に出ない) */
export class FakeProxy {
  readonly targets: string[] = [];
  private readonly server: Server;
  port = 0;

  constructor() {
    this.server = createServer((sock: Socket) => {
      sock.once("data", (d) => {
        const line = d.toString("latin1").split("\r\n")[0] ?? "";
        this.targets.push(line);
        sock.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
      });
      sock.on("error", () => {});
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    const a = this.server.address();
    this.port = typeof a === "object" && a !== null ? a.port : 0;
  }

  stop(): void {
    this.server.close();
  }
}

// ── transcript の行 ──────────────────────────────────

export type Row = Record<string, unknown>;
export const A = (text: string): Row => ({ type: "assistant", message: { content: [{ type: "text", text }] } });
export const U = (content: unknown): Row => ({ type: "user", message: { content } });
export const TU = (id = "t1"): Row => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: {} }] } });
export const TR = (content = "ok"): Row => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content }] } });
export const THINK = (): Row => ({ type: "assistant", message: { content: [{ type: "thinking", thinking: "..." }] } });
export const META = (content: unknown, origin?: Row): Row => ({ type: "user", isMeta: true, ...(origin ? { origin } : {}), message: { content } });
export const HB = '<channel source="ccx" kind="heartbeat">\nheartbeat\n</channel>';
export const ANNOUNCE = "テストが通ったので、次に PR を作成します。";
export const FRESH = "実装を読み直しました。結論は変わりません。";
/** 押し戻しの理由 (python 版の REASON) */
export const REASON =
  "Stop guard: タスク途中で停止した可能性を検知しました。未完了の作業があればそのまま続行して完遂してください。" +
  "本当に完了している、またはユーザーの判断・入力が必要で止まる場合は、現在の状態と待っている内容を明示する最終メッセージを出して終了してください。";
/** python の print(json.dumps({...}, ensure_ascii=False)) */
export const BLOCK_OUT = `{"decision": "block", "reason": "${REASON}"}\n`;

/** 1 行 1 JSON (python の json.dumps(e, ensure_ascii=False) と同じく読める形) */
export const jsonl = (rows: Row[]): string => rows.map((r) => `${JSON.stringify(r)}\n`).join("");

/** ターンを 4 行で: 入力 → tool_use → tool_result → 最終文 (bash の turn / st_turn) */
export const turnRows = (prompt: string, final: string): Row[] => [U(prompt), TU(), TR(), A(final)];

/** 100 KB の attachment / api-request-blob の行 */
export const ATTACH = (): Row => ({ type: "attachment", attachment: { content: "x".repeat(100000) } });
export const BLOB = (): Row => ({ type: "api-request-blob", blob: "x".repeat(100000) });

/**
 * ログの「手元のモデルが choice と答えた」の形。Bun 版は手元にだけ聞くので、答えなかった試行の角括弧は付かない。
 * Python 版は手元の前の provider の失敗が付く
 */
export const judged = (choice: string): RegExp => new RegExp(`:status=${choice}@local${IMPL === "bun" ? "" : "(\\[[^\\]]*\\])?"}(?=:|$)`);

// ── 1 テストの箱 ─────────────────────────────────────

export type StopOpts = {
  active?: boolean;
  /** Stop の入力の last_assistant_message */
  lam?: string;
  /** 入力に足す・上書きする項目 */
  extra?: Record<string, unknown>;
  env?: Record<string, string | undefined>;
  stdin?: string;
};

export class StopGuardBox {
  readonly sb: Sandbox;
  readonly sid = newSessionId();
  readonly pane = newPaneId();
  readonly transcript: string;

  constructor(readonly decider: FakeDecider) {
    this.sb = new Sandbox();
    registerPaneFiles(this.sb, this.sid, this.pane);
    this.transcript = this.sb.path("t.jsonl");
    // 外の provider は業務の語のリストが読めないと全件送らないので、語の無いリストを置く
    this.sb.write("home/.config/claude-config/forbidden-words.txt", "# なし\nzzqx-no-such-word\n");
    // 止まった理由の印は ccx session meta で書く。同じファイル (中身が値) を置くだけの偽物。done marker の mark archived [--off] も
    this.sb.stub("ccx", {
      body: [
        '[ -n "${CCX_FAIL:-}" ] && exit 1',
        'k=${4%%=*}; v=; [ "$k" != "$4" ] && v=${4#*=}',
        'f="$HOME/.claude/sessions/$5/meta/$k"',
        'case "$3" in set) mkdir -p "${f%/*}" && printf "%s" "$v" > "$f" ;; unset) rm -f "$f" ;; esac',
        'if [ "$2" = mark ] && [ "$3" = archived ]; then',
        '  for last; do :; done',
        '  a="$HOME/.claude/sessions/$last/archived"',
        '  if [ "$4" = --off ]; then rm -f "$a"; else mkdir -p "${a%/*}" && : > "$a"; fi',
        "fi",
        "exit 0",
      ].join("\n"),
    });
    stubHerdr(this.sb);
    decider.reset();
  }

  dispose(): void {
    this.sb.dispose();
  }

  write(rows: Row[] | string): void {
    writeFileSync(this.transcript, typeof rows === "string" ? rows : jsonl(rows));
  }

  append(rows: Row[]): void {
    appendFileSync(this.transcript, jsonl(rows));
  }

  /** ms 後に rows を transcript に足す (hook の再読の間に本文が書かれる形) */
  appendLater(rows: Row[], ms = 300): Promise<void> {
    return Bun.sleep(ms).then(() => this.append(rows));
  }

  /** 手元のモデルが偽物。外の provider は閉じた port で、鍵は置いておく (鍵があっても聞かないことを保つ) */
  env(): Record<string, string> {
    return {
      DECIDER_FREE_URL: "http://127.0.0.1:1/",
      DECIDER_LOCAL_URL: this.decider.url,
      DECIDER_JEV_URL: "http://127.0.0.1:1/",
      TYPESAFE_API_KEY: "k-test",
      OPENROUTER_API_KEY: "k-test",
      HERDR_PANE_ID: this.pane,
      CLAUDE_CODE_ENTRYPOINT: "cli",
    };
  }

  /** Stop を流す (bash の run / run_active / run_payload) */
  stop(mode: string, opts: StopOpts = {}): Promise<RunResult> {
    this.decider.mode = mode;
    const payload: Record<string, unknown> = { session_id: this.sid, transcript_path: this.transcript, cwd: "/root/x" };
    if (opts.active) payload.stop_hook_active = true;
    if (opts.lam !== undefined) payload.last_assistant_message = opts.lam;
    Object.assign(payload, opts.extra ?? {});
    return this.runHook([], opts.stdin ?? payload, { ...this.env(), ...opts.env });
  }

  /** SessionStart の判定し直し (bash の run_ss)。start を渡せば起動時の印の値として引数に付ける */
  sessionStart(
    mode: string,
    opts: { source?: string; start?: string; transcript?: string; env?: Record<string, string | undefined>; stdin?: string } = {},
  ): Promise<RunResult> {
    this.decider.mode = mode;
    const payload = {
      session_id: this.sid,
      transcript_path: opts.transcript ?? this.transcript,
      source: opts.source ?? "startup",
      hook_event_name: "SessionStart",
    };
    const args = opts.start !== undefined ? ["session-start", opts.start] : ["session-start"];
    return this.runHook(args, opts.stdin ?? payload, { ...this.env(), ...opts.env });
  }

  runHook(args: string[], stdin: string | object, env: Record<string, string | undefined>, timeoutMs = 25_000): Promise<RunResult> {
    const o: RunOptions = { stdin, env, timeoutMs };
    return run(this.sb, hookCommand(this.sb, "stop-continuation-guard", ...args), o);
  }

  // ── 見るもの ──

  get markPath(): string {
    return join(this.sb.home, ".claude", "sessions", this.sid, "meta", "stopped");
  }

  get archivedPath(): string {
    return join(this.sb.home, ".claude", "sessions", this.sid, "archived");
  }

  /** 印の値 (無ければ null) */
  mk(): string | null {
    return existsSync(this.markPath) ? readFileSync(this.markPath, "utf8") : null;
  }

  /** 印を置く (null なら消す)。bash の printf '%s' > "$MARK" と同じく改行なし */
  setMark(v: string | null): void {
    if (v === null) {
      Bun.spawnSync(["rm", "-f", this.markPath]);
      return;
    }
    mkdirSync(join(this.markPath, ".."), { recursive: true });
    writeFileSync(this.markPath, v);
  }

  setArchived(on: boolean): void {
    if (on) {
      mkdirSync(join(this.archivedPath, ".."), { recursive: true });
      writeFileSync(this.archivedPath, "");
    } else Bun.spawnSync(["rm", "-f", this.archivedPath]);
  }

  /** ccx の呼び出し (空白で繋いだ argv。bash の ccx-calls と同じ形) */
  ccx(): string[] {
    return this.sb.calls("ccx").map((c) => c.argv.join(" "));
  }

  herdr(): string[][] {
    return this.sb.calls("herdr").map((c) => c.argv);
  }

  /** 呼び出しの記録を空にする (bash の `: > "$CALLS"`) */
  clearCalls(): void {
    for (const n of ["ccx", "herdr"]) writeFileSync(join(this.sb.callsDir, `${n}.jsonl`), "");
  }

  get logPath(): string {
    return join(this.sb.home, ".claude", "stop-guard.log");
  }

  logText(): string {
    return existsSync(this.logPath) ? readFileSync(this.logPath, "utf8") : "";
  }

  clearLog(): void {
    writeFileSync(this.logPath, "");
  }

  /**
   * 印がモデルの答えで決まったこと: 問いは asked 本で、最後の停止は choice の答えを得ている。決められない停止の印も user なので、
   * user を期待するテストは印だけではモデルに聞いたかを見分けられない
   */
  expectJudged(choice: string, asked = 1): void {
    expect(this.decider.status.length).toBe(asked);
    expect(this.lastLog()).toMatch(judged(choice));
  }

  /** ログの行の [session, decision, why] */
  logRows(): Array<[string, string, string]> {
    return this.logText()
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => {
        const [, s = "", d = "", ...w] = l.split("\t");
        return [s, d, w.join("\t")];
      });
  }

  /** 最後のログの行の `<decision>\t<why>` */
  lastLog(): string {
    const r = this.logRows().at(-1);
    return r ? `${r[1]}\t${r[2]}` : "";
  }

  /** herdr に送った $flags の argv */
  flags(icon: string, st: number, scope?: string): string[] {
    return flagsArgv(this.pane, icon, st, scope !== undefined ? { scope } : {});
  }

  /** herdr にその argv が送られるまで待つ */
  async sent(argv: string[], ms = 2000): Promise<boolean> {
    const want = JSON.stringify(argv);
    return await waitFor(() => this.herdr().some((a) => JSON.stringify(a) === want), ms);
  }

  get cachePath(): string {
    return paneFiles(this.sid, this.pane).cache;
  }
}
