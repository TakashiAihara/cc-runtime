// herdr-guards.test.ts (bin/devin-herdr のガード・db の障害・止まった理由・SessionStart の判定し直し) だけが使う道具。
// lib/herdr-fixture.ts に無いもの: 偽の手元の判断モデル (HTTP)、判定し直しの db の行、切り離された子の待ち合わせ、
// sqlite の lock とホスト 1 本の排他を持つもの。
import { Database } from "bun:sqlite";
import { pidsWithHome, type Sandbox } from "../../lib/sandbox.ts";
import { waitFor } from "../../lib/wait.ts";
import { withDb } from "./herdr-fixture.ts";

/**
 * 偽の手元の判断モデル (DECIDER_LOCAL_URL)。bash の jev.py と同じく、受けた state と Authorization (と questions) を残し、mode の選択肢を返す:
 *   <choice>       {"answers":{"status":{"choice":<choice>}}} (知らない値もそのまま返す)
 *   <choice>@<ms>  ms 待ってから <choice>
 *   500            HTTP 500
 *   slow           10 秒待ってから waiting_other (hook の持ち時間より長い。待ち切った実装は ✋ を出すので見分けられる)
 *   late           1.2 秒待ってから waiting_other
 * 既定は waiting_other (✋)。決められない停止の 🤔 と、答えを受けた停止が印で分かれるように
 * 問いは受けた時点で記録する (待ちの前)。テストの process の中で動くので、箱の HOME を持つプロセスには数えない
 */
export class FakeDecider {
  mode = "waiting_other";
  readonly requests: Array<{ state: string; questions: unknown; auth: string | null; at: number }> = [];
  private readonly server: ReturnType<typeof Bun.serve>;

  constructor() {
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 30,
      fetch: async (req) => {
        const body = (await req.json()) as { state?: unknown; questions?: unknown };
        this.requests.push({
          state: String(body.state ?? ""),
          questions: body.questions,
          auth: req.headers.get("authorization"),
          at: performance.now(),
        });
        const named: Record<string, string> = { slow: "waiting_other@10000", late: "waiting_other@1200" };
        const [mode = "", ms] = (named[this.mode] ?? this.mode).split("@");
        if (ms !== undefined) await Bun.sleep(Number(ms));
        if (mode === "500") return new Response("", { status: 500 });
        return Response.json({ answers: { status: { choice: mode } } });
      },
    });
  }

  get url(): string {
    return `http://127.0.0.1:${this.server.port}/v1/systemone`;
  }

  /** 問いの数 (bash の jev_n) */
  count(): number {
    return this.requests.length;
  }

  /** 宛先 (bash の jev_env)。外の Jev は閉じた port に向け、鍵は置いておく (鍵があっても聞かないことを保つ) */
  env(): Record<string, string> {
    return { DECIDER_LOCAL_URL: this.url, DECIDER_JEV_URL: "http://127.0.0.1:1/", TYPESAFE_API_KEY: "k-test" };
  }

  reset(): void {
    this.requests.length = 0;
  }

  stop(): void {
    this.server.stop(true);
  }
}

/** Stop の payload (bash の stop_json) */
export function stopPayload(sid: string, text: string): object {
  return { session_id: sid, hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: text };
}

/** SessionStart の payload (bash の ss_json) */
export function ssPayload(sid: string, source: unknown = "resume"): object {
  return { session_id: sid, hook_event_name: "SessionStart", source };
}

/**
 * 箱の HOME を env に持つプロセス (切り離された判定し直しの子とその子) が exclude 以外に居なくなるまで待つ。
 * 子の argv や名前は見ない (Bun 版で起こし方が変わっても同じに待てる)。/proc の無いホストではすぐ true
 */
export function waitNoStrays(sb: Sandbox, timeoutMs = 20_000, exclude: number[] = []): Promise<boolean> {
  return waitFor(() => pidsWithHome(sb.home).filter((p) => !exclude.includes(p)).length === 0, timeoutMs, 50);
}

/** sqlite の db に sql を 1 本流す (lock は 5 秒まで待つ。bash の dbexec) */
export function dbExec(path: string, sql: string, params: Array<string | number> = []): void {
  withDb(path, (db) => {
    db.run("pragma busy_timeout=5000");
    db.run(sql, params);
  });
}

/**
 * db を ms の間 exclusive lock で持つ。lock を取ってから返し、released は放した後に解ける。
 * テストの process の中で持つ (await している間に timer で放す)
 */
export function lockDb(path: string, ms: number): { released: Promise<void> } {
  const db = new Database(path);
  db.run("begin exclusive");
  const released = new Promise<void>((resolve) =>
    setTimeout(() => {
      try {
        db.run("rollback");
      } finally {
        db.close();
        resolve();
      }
    }, ms),
  );
  return { released };
}

/** 判定し直しの子が Claude 側と共有するホスト 1 本の排他 */
export { holdHostLock } from "../../lib/herdr-helpers.ts";

/**
 * SessionStart の判定し直しの検査に使う session を db に足す (bash の SessionStart の節の前置き)。
 *   sid-ss       最後の node が assistant の最終文 (SS-LAST-ASSISTANT-77)。前に途中の本文・tool・他 session・壊れた JSON
 *   sid-ss-none  assistant の本文が空
 *   sid-ss-b     最後の入力に本文で答えていない (前のターンの報告だけが残る)
 *   sid-ss-c / d / e  最後の node が tool 結果 / tool_calls 付きの assistant / 本文が文字列でない assistant
 *   sid-ss-f     最終文の後に resume の system 行 (数えない)
 *   sid-ss-g     中断の印の後に resume の system 行
 *   sid-ss-h / j 最終文の後に壊れた JSON / オブジェクトでない JSON の行
 *   sid-ss-i     最終文の後に知らない system の行 (ERROR)
 *   sid-ss-k     最終文の後に role の無い行
 */
export function addRejudgeSessions(path: string): void {
  withDb(path, (db) => {
    db.run(
      "create table message_nodes(row_id integer primary key autoincrement, session_id text not null, node_id integer, parent_node_id integer, chat_message text not null, created_at integer)",
    );
    db.run("insert into sessions values('sid-ss','再開',1,1)");
    db.run("insert into sessions values('sid-ss-none','本文なし',1,1)");
    db.run(
      "insert into prompt_history(content, session_id, is_shell) values('SS-PROMPT-OLD','sid-ss',0),('SS-PROMPT-LAST','sid-ss',0),('SS-SHELL','sid-ss',1),('NONE-PROMPT','sid-ss-none',0)",
    );
    const USER_IN = { is_user_input: 1 };
    const call = [{ id: "c1", name: "run" }];
    const node = (sid: string, msg: string, nodeId = 0) =>
      db.run("insert into message_nodes(session_id, node_id, chat_message, created_at) values(?,?,?,1)", [sid, nodeId, msg]);
    node("sid-ss", "not json", 1);
    const rows: Array<[string, object]> = [
      ["sid-ss", { role: "assistant", content: "SS-OLD-ASSISTANT" }],
      ["sid-ss", { role: "user", content: "SS-PROMPT-LAST", metadata: USER_IN }],
      ["sid-ss-other", { role: "assistant", content: "SS-OTHER-SESSION" }],
      ["sid-ss", { role: "assistant", content: "SS-INTERIM-TEXT", tool_calls: call }],
      ["sid-ss", { role: "tool", content: "SS-TOOL-RESULT" }],
      ["sid-ss", { role: "assistant", content: "SS-LAST-ASSISTANT-77", tool_calls: [] }],
      ["sid-ss-none", { role: "user", content: "NONE-PROMPT" }],
      ["sid-ss-none", { role: "assistant", content: "" }],
      ["sid-ss-c", { role: "user", content: "C-PROMPT", metadata: USER_IN }],
      ["sid-ss-c", { role: "assistant", content: "C-INTERIM-TEXT" }],
      ["sid-ss-c", { role: "assistant", content: null, tool_calls: call }],
      ["sid-ss-c", { role: "tool", content: "C-TOOL" }],
      ["sid-ss-d", { role: "user", content: "D-PROMPT", metadata: USER_IN }],
      ["sid-ss-d", { role: "assistant", content: "D-TEXT-WITH-CALL", tool_calls: call }],
      ["sid-ss-e", { role: "user", content: "E-PROMPT", metadata: USER_IN }],
      ["sid-ss-e", { role: "assistant", content: ["not", "text"] }],
      ["sid-ss-f", { role: "user", content: "F-PROMPT", metadata: USER_IN }],
      ["sid-ss-f", { role: "assistant", content: "F-FINAL-REPORT-31" }],
      ["sid-ss-f", { role: "system", content: "<system_info>\nresumed" }],
      ["sid-ss-f", { role: "system", content: "<available_skills>\nx" }],
      ["sid-ss-f", { role: "system", content: '<rules src="x">\ny' }],
      ["sid-ss-g", { role: "user", content: "G-PROMPT", metadata: USER_IN }],
      ["sid-ss-g", { role: "assistant", content: "G-PARTIAL" }],
      ["sid-ss-g", { role: "system", content: "[Response interrupted by user]" }],
      ["sid-ss-g", { role: "system", content: "<system_info>\nresumed" }],
      ["sid-ss-h", { role: "user", content: "H-PROMPT", metadata: USER_IN }],
      ["sid-ss-h", { role: "assistant", content: "H-OLD-FINAL" }],
      ["sid-ss-i", { role: "user", content: "I-PROMPT", metadata: USER_IN }],
      ["sid-ss-i", { role: "assistant", content: "I-OLD-FINAL" }],
      ["sid-ss-i", { role: "system", content: "ERROR: provider failed" }],
      ["sid-ss-j", { role: "user", content: "J-PROMPT", metadata: USER_IN }],
      ["sid-ss-j", { role: "assistant", content: "J-OLD-FINAL" }],
      ["sid-ss-k", { role: "user", content: "K-PROMPT", metadata: USER_IN }],
      ["sid-ss-k", { role: "assistant", content: "K-OLD-FINAL" }],
      ["sid-ss-k", { content: "<system_info>\nrole-less row" }],
    ];
    for (const sid of ["sid-ss-c", "sid-ss-d", "sid-ss-e", "sid-ss-f", "sid-ss-g", "sid-ss-h", "sid-ss-i", "sid-ss-j", "sid-ss-k"]) {
      db.run("insert into sessions values(?,?,1,1)", [sid, sid]);
      db.run("insert into prompt_history(content, session_id, is_shell) values(?,?,0)", [`${sid.slice(-1).toUpperCase()}-PROMPT`, sid]);
    }
    for (const [sid, m] of rows) node(sid, JSON.stringify(m));
    // 最終文の後の、壊れた JSON の行 (h) とオブジェクトでない JSON の行 (j) は、読めなくても最後の node として数える
    node("sid-ss-h", "garbage{", 9);
    node("sid-ss-j", "[1]", 9);
    // 最後の入力に本文で答えていないターン: 前のターンの報告だけが残る
    db.run("insert into sessions values('sid-ss-b','最後の入力に未回答',1,1)");
    db.run("insert into prompt_history(content, session_id, is_shell) values('B-PROMPT-A','sid-ss-b',0),('B-PROMPT-LATEST','sid-ss-b',0)");
    for (const m of [
      { role: "user", content: "B-PROMPT-A", metadata: USER_IN },
      { role: "assistant", content: "B-REPORT-OF-TURN-A" },
      { role: "user", content: "B-PROMPT-LATEST", metadata: USER_IN },
      { role: "assistant", content: null, tool_calls: call },
      { role: "tool", content: "B-TOOL" },
    ]) {
      node("sid-ss-b", JSON.stringify(m));
    }
  });
}

/** sessions / prompt_history だけの小さな db を作る (title の検査用)。prompt_history は列が足りない形 (session_id, is_shell) */
export function makeTitleDb(path: string, sid: string, title: string, ageSec: number): void {
  const now = Math.floor(Date.now() / 1000);
  withDb(path, (db) => {
    db.run("create table sessions(id text primary key, title text, created_at integer, last_activity_at integer)");
    db.run("create table prompt_history(session_id text, is_shell integer)");
    db.run("insert into sessions values(?,?,?,?)", [sid, title, now - ageSec, now]);
  });
}
