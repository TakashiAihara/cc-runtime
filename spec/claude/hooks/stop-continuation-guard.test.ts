// stop-continuation-guard (Stop / SessionStart の判定し直し): 無言停止を 1 回だけ押し戻し、止まった理由の印を書く。
// claude-config の tests/stop-continuation-guard.sh を外から叩く形に移したもの。本物の API は叩かない: 判断モデルは
// テストの process の中の偽サーバ (DECIDER_JEV_URL)、free / local は閉じた port、ccx と herdr は偽物。
// 送らないはずの経路 (key 無し / 秘密らしき文字列) は「問いの記録が増えていない」ことで見る。
// python 版の中を読む検査 (decider.endpoint・turn_written_text を import して呼ぶもの) は外から見える形に書き直した。
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cacheText } from "../../lib/herdr-helpers.ts";
import { sysbin } from "../../lib/sandbox.ts";
import {
  A,
  ANNOUNCE,
  ATTACH,
  BLOB,
  BLOCK_OUT,
  FakeDecider,
  FakeProxy,
  FRESH,
  HB,
  META,
  type Row,
  StopGuardBox,
  THINK,
  TR,
  TU,
  turnRows,
  U,
} from "../../lib/stop-guard-helpers.ts";
import { bunOnly, IMPL } from "../../lib/targets.ts";
import { waitFor } from "../../lib/wait.ts";

setDefaultTimeout(30_000);

let jev: FakeDecider;
let b: StopGuardBox;

beforeAll(() => {
  jev = new FakeDecider();
});
afterAll(() => jev.stop());
beforeEach(() => {
  b = new StopGuardBox(jev);
});
afterEach(() => {
  // 撤去した押し戻しの問い (final_state / self_proceed) は、どの停止でも別の呼び出しとして送らない
  expect(jev.others).toEqual([]);
  b.dispose();
});

const silentRows = (): Row[] => [A("")];
/** 外部待ちの印を立てておく (bash で前の run が立てていた状態) */
const arm = (v: string | null) => {
  b.setMark(v);
  b.clearCalls();
};
const firstState = () => jev.states()[0] ?? "";

describe("押し戻しと止まった理由の問い", () => {
  test("宣言して止まった停止も押し戻さず、止まった理由の問いだけ 1 本送る。key を Authorization で送る", async () => {
    b.write([A(ANNOUNCE)]);
    const r = await b.stop("will_continue_now,0.9");
    expect([r.stdout, r.stderr, r.exitCode]).toEqual(["", "", 0]);
    expect(jev.status.length).toBe(1);
    const q = jev.status[0]!;
    expect([q.method, q.path, q.contentType, q.auth]).toEqual(["POST", "/v1/systemone", "application/json", "Bearer k-test"]);
    expect(q.model).toBe("jev-1.13.0");
  });

  test("問いの本文は python の json.dumps (ensure_ascii、区切り \", \" / \": \"、key の順) と同じバイト列", async () => {
    b.write(turnRows("CI を見ておいて <|x|> \u2028 \"q\" \\", "CI の完了通知を待ちます。"));
    await b.stop("waiting_external,0.0");
    const q = jev.status[0]!;
    const ascii = (v: unknown): string => {
      if (typeof v === "string") {
        return `"${[...v]
          .map((ch) => {
            if (ch === '"') return '\\"';
            if (ch === "\\") return "\\\\";
            if (ch === "\n") return "\\n";
            const c = ch.charCodeAt(0);
            if (c < 0x20 || c > 0x7e) return [...Array(ch.length).keys()].map((i) => `\\u${ch.charCodeAt(i).toString(16).padStart(4, "0")}`).join("");
            return ch;
          })
          .join("")}"`;
      }
      if (v === null || typeof v !== "object") return JSON.stringify(v);
      if (Array.isArray(v)) return `[${v.map(ascii).join(", ")}]`;
      return `{${Object.entries(v as Record<string, unknown>)
        .map(([k, x]) => `${ascii(k)}: ${ascii(x)}`)
        .join(", ")}}`;
    };
    expect(Object.keys(JSON.parse(q.raw))).toEqual(["state", "model", "questions"]);
    expect(q.raw).toBe(ascii(JSON.parse(q.raw)));
    // <| と |> は全角に伏せて送る
    expect(q.state).toBe("USER PROMPT:\nCI を見ておいて ＜|x|＞ \u2028 \"q\" \\\n\nASSISTANT FINAL MESSAGE:\nCI の完了通知を待ちます。");
  });

  test("env に key が無ければ secrets-env-get で読んで送る", async () => {
    // shell 版は ~/.claude/hook-scripts の本物の secrets-env-get が ~/.config/claude-mcp/secrets.env を読む。
    // Bun 版の箱には hook-scripts が無いので、同じ値を返す偽物を置く (decider が secrets-env-get を呼ぶことを見る)
    b.sb.write("home/.config/claude-mcp/secrets.env", "export TYPESAFE_API_KEY_OLD=wrong\nexport TYPESAFE_API_KEY='sf-9137q'\n");
    if (IMPL === "bun") {
      b.sb.write("home/.claude/hook-scripts/secrets-env-get", '#!/bin/sh\n[ "$1" = TYPESAFE_API_KEY ] && printf sf-9137q && exit 0\nexit 1\n', 0o755);
    }
    b.write([A(ANNOUNCE)]);
    await b.stop("will_continue_now,0.9", { env: { TYPESAFE_API_KEY: undefined } });
    expect(jev.status.map((q) => q.auth)).toEqual(["Bearer sf-9137q"]);
  });

  test("API エラーは通す (fail-open)", async () => {
    b.write([A(ANNOUNCE)]);
    const r = await b.stop("500");
    expect([r.stdout, r.exitCode]).toEqual(["", 0]);
  });

  test("key 無しは問いを送らず通す", async () => {
    b.write([A(ANNOUNCE)]);
    const r = await b.stop("will_continue_now,0.9", { key: "" });
    expect(r.stdout).toBe("");
    expect(jev.status.length).toBe(0);
  });

  test("秘密らしき文字列を含む応答は問いを送らない", async () => {
    b.write([A("curl -H 'Authorization: Bearer abc' を叩きます。")]);
    const r = await b.stop("will_continue_now,0.9");
    expect(r.stdout).toBe("");
    expect(jev.status.length).toBe(0);
  });

  test("無言停止 (空の本文) は押し戻す。出力は python の json.dumps(ensure_ascii=False) の 1 行", async () => {
    b.write(silentRows());
    const r = await b.stop("completed,0.0");
    expect([r.stdout, r.stderr, r.exitCode]).toEqual([BLOCK_OUT, "", 0]);
    expect(jev.status.length).toBe(0);
  });

  test("本文が Unicode の空白 (全角空白) だけでも、python の strip と同じく無言と見て押し戻す", async () => {
    b.write([A("\u3000\u2003\n")]);
    const r = await b.stop("completed,0.0");
    expect(r.stdout).toBe(BLOCK_OUT);
  });

  test("再読: tool_result で止まって block → 待つ間に本文が書かれたら判定し直し、止まった理由を聞いて押し戻さない", async () => {
    b.write([TR()]);
    const later = b.appendLater([A(ANNOUNCE)]);
    const r = await b.stop("asks_user,0.9");
    await later;
    expect(r.stdout).toBe("");
    expect(b.logText()).toContain("has-final-text:rechecked:status=waiting_user");
    expect(jev.status.length).toBe(1);
  });

  test("差し替え先は localhost だけ。外のホストを指しても既定の宛先 (環境の proxy 経由) に向かう", async () => {
    const proxy = new FakeProxy();
    await proxy.start();
    try {
      b.write([A(ANNOUNCE)]);
      await b.stop("completed,0.0", {
        env: { DECIDER_JEV_URL: `http://evil.example:${proxy.port}/v1`, HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`, https_proxy: `http://127.0.0.1:${proxy.port}` },
      });
      expect(await waitFor(() => proxy.targets.length > 0, 3000)).toBe(true);
      expect(proxy.targets[0]).toBe("CONNECT api.typesafe.ai:443 HTTP/1.1");
      expect(jev.status.length).toBe(0);
    } finally {
      proxy.stop();
    }
  });
});

describe("止まった理由の印と sidebar", () => {
  test("waiting_external で external を立てる。立っていれば ccx を呼ばない", async () => {
    b.write([A("CI と CodeRabbit の完了通知を待ちます。")]);
    await b.stop("waiting_external,0.0");
    expect(b.mk()).toBe("external");
    expect(b.ccx()).toEqual([`session meta set stopped=external ${b.sid}`]);
    b.clearCalls();
    await b.stop("waiting_external,0.0");
    expect(b.mk()).toBe("external");
    expect(b.ccx()).toEqual([]);
  });

  test("sidebar の $flags に ✋ を直接送り、同じ値でも送り直す。送った値を statusline のキャッシュに書く", async () => {
    b.write([A("CI と CodeRabbit の完了通知を待ちます。")]);
    await b.stop("waiting_external,0.0");
    expect(await b.sent(b.flags("✋", 5))).toBe(true);
    expect(readFileSync(b.cachePath, "utf8")).toBe(cacheText("external", false));
    b.clearCalls();
    await b.stop("waiting_external,0.0");
    expect(await b.sent(b.flags("✋", 5))).toBe(true);
    b.clearCalls();
    await b.stop("completed,0.0");
    expect(b.mk()).toBe("reported");
    expect(await b.sent(b.flags("📭", 4))).toBe(true);
    expect(readFileSync(b.cachePath, "utf8")).toBe(cacheText("reported", false));
  });

  test("herdr の外・claude -p の子 (sdk-cli) では送らない", async () => {
    b.write([A("CI と CodeRabbit の完了通知を待ちます。")]);
    await b.stop("waiting_external,0.0", { env: { HERDR_PANE_ID: "" } });
    await b.stop("completed,0.0", { env: { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" } });
    expect(b.mk()).toBe("reported");
    expect(b.herdr()).toEqual([]);
  });

  test("送れなかった値はキャッシュに書かない", async () => {
    b.write([A("CI と CodeRabbit の完了通知を待ちます。")]);
    await b.stop("waiting_external,0.0");
    await b.stop("completed,0.0", { env: { FAKE_HERDR_FAIL: "1" } });
    expect(readFileSync(b.cachePath, "utf8")).toBe(cacheText("external", false));
  });

  test("herdr が固まっても 9 秒以内に返る (python 版は helper ごと 7 秒で止める)", async () => {
    // timeout の無いホストの shell 版 helper を作る (偽の timeout は上限を掛けない)
    b.sb.write("nt/timeout", '#!/bin/sh\nshift 3\nexec "$@"\n', 0o755);
    b.write([A("CI と CodeRabbit の完了通知を待ちます。")]);
    const r = await b.stop("waiting_external,0.0", { env: { FAKE_HERDR_HANG: "1", PATH: `${b.sb.path("nt")}:${b.sb.env.PATH}` } });
    expect(r.exitCode).toBe(0);
    expect(r.durationMs).toBeLessThanOrEqual(9000);
    if (IMPL === "shell") expect(r.durationMs).toBeGreaterThanOrEqual(6500);
  });

  test("ccx が書けなければ sidebar にも ✋ を立てない (meta 無しは ❔)", async () => {
    b.write([A("CI と CodeRabbit の完了通知を待ちます。")]);
    await b.stop("waiting_external,0.0", { env: { CCX_FAIL: "1" } });
    expect(await b.sent(b.flags("❔", 3))).toBe(true);
    expect(b.herdr().some((a) => a.some((x) => x.startsWith("flags=✋")))).toBe(false);
    expect(b.lastLog()).toMatch(/:stopped-error=CalledProcessError$/);
  });

  test("ccx が PATH に無ければ FileNotFoundError をログに残す", async () => {
    b.write([A("CI と CodeRabbit の完了通知を待ちます。")]);
    Bun.spawnSync(["rm", "-f", join(b.sb.bin, "ccx")]);
    await b.stop("waiting_external,0.0");
    expect(b.lastLog()).toMatch(/:stopped-error=FileNotFoundError$/);
  });

  test("判断モデルが答えないときは待ちを降ろして unknown", async () => {
    b.write([A("CI と CodeRabbit の完了通知を待ちます。")]);
    await b.stop("waiting_external,0.0");
    await b.stop("500");
    expect(b.mk()).toBe("unknown");
  });

  test("押し戻す停止は working にし、🏃 だけを送る", async () => {
    b.write([A("CI と CodeRabbit の完了通知を待ちます。")]);
    await b.stop("waiting_external,0.0");
    b.clearCalls();
    b.write(silentRows());
    const r = await b.stop("completed,0.0");
    expect(r.stdout).toBe(BLOCK_OUT);
    expect(b.mk()).toBe("working");
    expect(b.herdr()).toEqual([b.flags("🏃", 6)]);
  });

  test("宣言して止まった停止は止まった理由のとおりに印を立てる", async () => {
    b.write([A(ANNOUNCE)]);
    let r = await b.stop("will_continue_now,0.9,waiting_other");
    expect([r.stdout, b.mk()]).toEqual(["", "external"]);
    r = await b.stop("will_continue_now,0.9,waiting_user");
    expect([r.stdout, b.mk()]).toEqual(["", "user"]);
    r = await b.stop("will_continue_now,0.9,status500");
    expect([r.stdout, b.mk()]).toEqual(["", "unknown"]);
  });

  test("押し戻された後の停止 (stop_hook_active) も判定する。押し戻しはしない", async () => {
    b.write([A(ANNOUNCE)]);
    let r = await b.stop("waiting_external,0.9", { active: true });
    expect([r.stdout, b.mk()]).toEqual(["", "external"]);
    expect(b.lastLog()).toMatch(/^allow\tstop-hook-active:has-final-text:status=waiting_other@jev/);
    b.write(silentRows());
    r = await b.stop("completed,0.0", { active: true });
    expect(r.stdout).toBe("");
  });
});

describe("heartbeat のターン", () => {
  const armExternal = async () => {
    b.write([A("CI の完了通知を待ちます。")]);
    await b.stop("waiting_external,0.0");
    expect(b.mk()).toBe("external");
  };

  test("heartbeat の user 行で終わる停止は待たず、判断モデルも印も触らない", async () => {
    await armExternal();
    b.write([META(HB)]);
    jev.reset();
    b.clearCalls();
    b.clearLog();
    const r = await b.stop("completed,0.0");
    expect(r.durationMs).toBeLessThan(1200);
    expect([r.stdout, b.mk(), jev.status.length]).toEqual(["", "external", 0]);
    expect(b.ccx()).toEqual([]);
    expect(b.logText()).not.toContain("rechecked");
    expect(b.lastLog()).toMatch(/^allow\t.*:heartbeat$/);
  });

  test("heartbeat に \".\" を返したターンも触らず、sidebar にも送らない", async () => {
    await armExternal();
    b.write([META(HB), A(".")]);
    jev.reset();
    b.clearCalls();
    const r = await b.stop("completed,0.0");
    expect([r.stdout, b.mk(), jev.status.length]).toEqual(["", "external", 0]);
    expect(b.herdr()).toEqual([]);
  });

  test("tool_result と同居した heartbeat は heartbeat と見ない", async () => {
    b.write([META([{ type: "tool_result", tool_use_id: "x", content: "ok" }, { type: "text", text: HB }])]);
    await b.stop("completed,0.0");
    expect(b.logText()).not.toMatch(/:heartbeat$/m);
  });

  test("応答が空の heartbeat は押し戻さず allow と記録する", async () => {
    b.write([META(HB), A("")]);
    const r = await b.stop("completed,0.0");
    expect(r.stdout).toBe("");
    expect(b.lastLog()).toMatch(/^allow\t.*:heartbeat$/);
  });

  for (const [label, rows] of [
    ["heartbeat で始まり tool を呼んだターン (応答が . でも)", () => turnRows(HB, ".")],
    ["heartbeat に別の入力が混ざったターン", () => [U(`${HB} 追加の依頼です`), A(".")]],
    ["text block で別の入力が混ざったターン", () => [U([{ type: "text", text: HB }, { type: "text", text: "追加の依頼です" }]), A(".")]],
    ["heartbeat に文で返したターン", () => [META(HB), A("CI が通りました。merge しました。")]],
    [
      "tool_result と同居した入力",
      () => [U(HB), TU(), U([{ type: "tool_result", tool_use_id: "t1", content: "ok" }, { type: "text", text: "続きをお願いします" }]), A(".")],
    ],
  ] as const) {
    test(`${label}は通常どおり判定する`, async () => {
      await armExternal();
      b.write(rows() as Row[]);
      await b.stop("completed,0.0");
      expect(b.mk()).toBe("reported");
    });
  }

  test("text block の heartbeat も印に触らない", async () => {
    await armExternal();
    b.write([U([{ type: "text", text: HB }]), A(".")]);
    await b.stop("completed,0.0");
    expect(b.mk()).toBe("external");
  });

  test("heartbeat のターンは working に触らない", async () => {
    arm("working");
    b.write([META(HB)]);
    await b.stop("completed,0.0");
    expect(b.mk()).toBe("working");
    expect(b.ccx()).toEqual([]);
  });
});

describe("末尾が人の入力のまま来た停止 (plain)", () => {
  test("文だけ返したターンも再読して判定し、:rechecked-plain と書く", async () => {
    b.write([U("<task-notification>done</task-notification>")]);
    const later = b.appendLater([A("1/4 が完了しました。残り 3 本の完了を待っています。")]);
    await b.stop("waiting_external,0.0");
    await later;
    expect(b.mk()).toBe("external");
    expect(b.logText()).toContain("rechecked-plain");
  });

  test("再読で読めた停止は押し戻さず、止まった理由だけ聞く", async () => {
    b.write([U("<task-notification>done</task-notification>")]);
    const later = b.appendLater([A("次に PR を作成します。")]);
    const r = await b.stop("will_continue_now,0.9");
    await later;
    expect(r.stdout).toBe("");
    expect(jev.status.length).toBe(1);
    expect(b.logText()).toMatch(/rechecked-plain.*status=none/);
  });

  test("再読で無言 (thinking だけ) と分かっても押し戻さず、🚨 も立てず unknown", async () => {
    b.write([U("<task-notification>done</task-notification>")]);
    const later = b.appendLater([THINK()]);
    const r = await b.stop("completed,0.0");
    await later;
    expect([r.stdout, b.mk()]).toEqual(["", "unknown"]);
  });
});

describe("判断待ち / 依頼の見出し (pending_on_user)", () => {
  const cases: Array<[string, string, string]> = [
    ["判断待ちが残っていれば ✋ ではなく 🤔", "## ⏳ 外部待ち\n1. CI\n\n## 🤔 判断待ち\n2. D-01 に答えてください", "user"],
    ["依頼が残っていれば 🤔", "## 🙏 依頼\n1. login をお願いします\n\n## ⏳ 外部待ち\n2. CI", "user"],
    ["判断待ちが「なし」なら ✋", "## ⏳ 外部待ち\n1. CI\n\n## 🤔 判断待ち\n2. なし\n\n## 📋 残課題\n3. merge", "external"],
    ["大文字の番号・チェックボックス付きの「なし」も空", "## ⏳ 外部待ち\n1. CI\n\n## 🤔 判断待ち\nA. なし\n- [ ] なし\n\n## 🤔 Decision\n2. None\n3. N/A", "external"],
    ["「なし（…）」と、見出し名に依頼を含むだけの節", "## ⏳ 外部待ち\n1. CI\n\n## 🤔 判断待ち\n2. なし（D-01〜D-04 はすべて決着）\n\n## 🔸 レビュー依頼の結果\n3. 2 件を直しました", "external"],
    ["依頼の節の中身がコードブロックだけ", "CI の完了通知を待ちます。\n\n## 🙏 依頼\n```bash\nrclone config reconnect remote:\n```", "user"],
    ["H1 は判断待ちの節を閉じる", "CI の完了通知を待ちます。\n\n## 🤔 判断待ち\nなし\n\n# 付録\n1. 参考の一覧", "external"],
    ["「なし」の後の区切り線は中身ではない", "CI の完了通知を待ちます。\n\n## 🤔 判断待ち\nなし\n\n---\n\n## 結果\n完了", "external"],
    ["### の判断待ちも数える", "CI の完了通知を待ちます。\n\n### 🤔 判断待ち\n1. 答えてください", "user"],
    ["判断待ちの下の ### は中身", "CI の完了通知を待ちます。\n\n## 🤔 判断待ち\n### D-01 採否", "user"],
    ["ほかの ### の節は数えない", "CI の完了通知を待ちます。\n\n### 結果\n1. 完了", "external"],
    ["### 判断待ちの後の兄弟の ### は中身ではない", "CI の完了通知を待ちます。\n\n### 🤔 判断待ち\nなし\n\n### 結果\n完了しました", "external"],
    ["「なし」と書いた節の下の ### は中身ではない", "CI の完了通知を待ちます。\n\n## 🤔 判断待ち\nなし\n\n### 補足\n1. 詳細", "external"],
    ["太字の「なし」とコードブロックの中の見出し", "CI の完了通知を待ちます。\n\n## 🤔 判断待ち\n**なし**\n_なし_\n`なし`\n\n## ⏳ 外部待ち\n```md\n## 🙏 依頼\n1. 例\n```", "external"],
    ["~~~ のコードブロックの中の見出し", "CI の完了通知を待ちます。\n\n~~~md\n## 🙏 依頼\n1. 例\n~~~", "external"],
    ["Unicode の空白 (全角) だけの行は中身ではない", "CI の完了通知を待ちます。\n\n## 🤔 判断待ち\n\u3000\nなし", "external"],
  ];
  for (const sep of ["***", "___", "- - -", "* * *", "_ _ _"]) {
    cases.push([`区切り線 (${sep}) は中身ではない`, `CI の完了通知を待ちます。\n\n## 🤔 判断待ち\nなし\n\n${sep}\n\n## 結果\n完了`, "external"]);
  }
  for (const h of ["🤔 Decision", "✋ Approval", "❓ Question", "🙏 Request"]) {
    cases.push([`判断キューの見出し (${h})`, `## ⏳ Blocking\n1. CI\n\n## ${h}\n2. 答えてください`, "user"]);
  }
  for (const h of [
    "🤔 判断待ち (D-01)",
    "🙏 依頼：",
    "✋ Approval (A-01)",
    "🤔 判断待ち (2 件) (D-01)",
    "🤔 判断待ち: D-01 と D-02",
    "🤔 判断待ち (D-01: 採否)",
    "🤔 判断待ち（D-01：採否）",
    "🤔 判断待ち (D-01): 採否の詳細",
  ]) {
    cases.push([`見出し「${h}」`, `CI の完了通知を待ちます。\n\n## ${h}\n1. 答えてください`, "user"]);
  }
  for (const [label, text, want] of cases) {
    test(`${label} → ${want}`, async () => {
      b.write([A(text)]);
      await b.stop("waiting_external,0.0");
      expect(b.mk()).toBe(want);
    });
  }

  test("終わった判定でも判断待ちが残れば user", async () => {
    b.write([A("作業は終わりました。\n\n## 🤔 判断待ち\n1. D-01 に答えてください")]);
    await b.stop("completed,0.0");
    expect(b.mk()).toBe("user");
  });

  test("判定に失敗したら判断待ちがあっても user にせず unknown", async () => {
    b.write([A("CI の完了通知を待ちます。\n\n## 🤔 判断待ち\n1. D-01 に答えてください")]);
    b.setMark("external");
    await b.stop("waiting_external,0.0,status500");
    expect(b.mk()).toBe("unknown");
  });
});

describe("問いを送らない停止・判定できない停止", () => {
  test("key 無しの停止では待ちを降ろして unknown", async () => {
    b.write([A("CI の完了通知を待ちます。")]);
    b.setMark("external");
    await b.stop("waiting_external,0.0", { key: "" });
    expect(b.mk()).toBe("unknown");
  });

  test("秘密らしき文字列を含む応答の停止も unknown (jev-skip=secret-like)", async () => {
    b.write([A("token=abcdef を貼りました。CI の完了通知を待ちます。")]);
    b.setMark("external");
    await b.stop("waiting_external,0.0");
    expect(b.mk()).toBe("unknown");
    expect(b.logText()).toContain("jev-skip=secret-like");
  });

  // Python 版は長さで止めない
  bunOnly("5 万字を越える応答の停止も、秘密を見切れないので送らず unknown", async () => {
    b.write([A(`${"a ".repeat(25_000)}CI の完了通知を待ちます。`)]);
    b.setMark("external");
    await b.stop("waiting_external,0.0");
    expect(b.mk()).toBe("unknown");
    expect(b.logText()).toContain("jev-skip=secret-like");
  });

  test("予期せぬ停止は unexpected", async () => {
    b.write([A("権限エラーで進めませんでした。")]);
    await b.stop("completed,0.0,unexpected");
    expect(b.mk()).toBe("unexpected");
  });

  test("文字列でない choice でも落ちず unknown にして記録する", async () => {
    b.write([A("CI の完了通知を待ちます。")]);
    await b.stop("waiting_external,0.0");
    b.clearLog();
    const r = await b.stop("waiting_external,0.0,DICT");
    expect([r.exitCode, b.mk()]).toEqual([0, "unknown"]);
    expect(b.logText()).not.toBe("");
  });

  test("選択肢に無い choice は bad-answer にして unknown (他の provider が無ければ NoAnswer)", async () => {
    b.write([A("CI の完了通知を待ちます。")]);
    await b.stop("waiting_external,0.0");
    b.clearLog();
    const r = await b.stop("waiting_external,0.0,nonsense");
    expect([r.exitCode, b.mk()]).toEqual([0, "unknown"]);
    expect(b.lastLog()).toMatch(/:status=error:NoAnswer\[free:no-key,local:URLError,jev:bad-answer\]:stopped=unknown$/);
  });

  test("遅い判断モデル (1.5 秒) でも上限 (3 秒) の前に答えれば印を立てる。待つのは 1 本分", async () => {
    b.write([A("CI の完了通知を待ちます。")]);
    const r = await b.stop("waiting_external,0.0,,slow");
    expect(r.durationMs).toBeLessThan(2500);
    expect([b.mk(), jev.status.length]).toEqual(["external", 1]);
  });

  test("止まった理由の問いが失敗したら unknown (status=error:)", async () => {
    b.write([A("CI の完了通知を待ちます。")]);
    b.setMark("external");
    await b.stop("waiting_external,0.0,status500");
    expect(b.mk()).toBe("unknown");
    expect(b.lastLog()).toMatch(/:status=error:NoAnswer\[free:no-key,local:URLError,jev:HTTPError500\]:stopped=unknown$/);
  });

  for (const [mode, err] of [
    ["badjson", "JSONDecodeError"],
    ["hang", "TimeoutError"],
  ] as const) {
    test(`判断モデルの失敗 (${mode}) は python 版の例外の名前 (${err}) でログに残す`, async () => {
      b.write([A("CI の完了通知を待ちます。")]);
      const r = await b.stop(mode);
      expect([r.exitCode, b.mk()]).toEqual([0, "unknown"]);
      expect(b.lastLog()).toBe(`allow\thas-final-text:status=error:NoAnswer[free:no-key,local:URLError,jev:${err}]:stopped=unknown`);
      if (mode === "hang") expect(r.durationMs).toBeLessThan(4500);
    });
  }

  test("応答文の github_pat_ では問いを送らない", async () => {
    b.write([A("github_pat_ABC を貼りました。次に PR を作成します。")]);
    const r = await b.stop("will_continue_now,0.9");
    expect([r.stdout, jev.status.length]).toEqual(["", 0]);
  });

  for (const secret of ["API_KEY=abc123", "DB_PASSWORD=hunter2 を設定", "Authorization: Bearer abc", "-----BEGIN RSA PRIVATE KEY-----"]) {
    test(`応答文の明示的な秘密の形 (${secret.slice(0, 12)}…) は送らず unknown`, async () => {
      b.write([A(`${secret} の件、CI の完了通知を待ちます。`)]);
      b.setMark("external");
      await b.stop("waiting_external,0.0");
      expect([jev.status.length, b.mk()]).toEqual([0, "unknown"]);
      expect(b.lastLog()).toContain("jev-skip=secret-like");
    });
  }

  for (const [kind, rows] of [
    ["tool_use", [TU()]],
    ["interrupt", [TR("[Request interrupted by user for tool use]")]],
    ["empty", ""],
  ] as const) {
    test(`判断モデルに聞かない停止 (${kind}) は押し戻さず unknown`, async () => {
      b.write(rows as Row[] | string);
      const r = await b.stop("waiting_external,0.0");
      expect(r.stdout).toBe("");
      expect(b.lastLog()).toMatch(/^allow\t/);
      expect(b.mk()).toBe("unknown");
    });
  }
});

describe("止まった理由の問いに渡すもの", () => {
  test("ターンを始めた人のプロンプトと最後の応答文を渡す (isMeta は渡さない)", async () => {
    b.write([U("CI を見ておいて"), META("Base directory for this skill: ..."), A("CI の完了通知を待ちます。")]);
    await b.stop("waiting_external,0.0");
    expect(firstState()).toBe("USER PROMPT:\nCI を見ておいて\n\nASSISTANT FINAL MESSAGE:\nCI の完了通知を待ちます。");
  });

  test("秘密らしきプロンプトでは問いを送らず、押し戻さない", async () => {
    b.write([U("token=abcdef を使って"), A(ANNOUNCE)]);
    const r = await b.stop("will_continue_now,0.9");
    expect([r.stdout, jev.status.length]).toEqual(["", 0]);
    expect(b.lastLog()).toContain(":status=skip:prompt");
  });

  const LONG = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOP";
  for (const secret of [
    `https://h.invalid/root/${LONG}`,
    `file:///root/${LONG}`,
    `/tmp/x?k=${LONG}`,
    `見て /v1/${LONG}`,
    `/root/.envのキーを${LONG}にして`,
    "token=abcdef を使って",
    `github_pat_11ABCDEFG0${LONG}QRSTUVWXYZ012345 を使って`,
    "Fetch https://example.invalid/?token=abcdef",
    `GET https://api.example.invalid/v1/${LONG}`,
    "https://hooks.slack.com/services/T0/B0/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKL",
    `https://example.invalid/?key=/tmp/${LONG}`,
    "<output-file>/tmp/x/token=abc</output-file>",
    "github_pat_ABC を使って",
    'file="abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWX" を渡す',
    "<output-file>abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWX</output-file>",
    `https://api.example.invalid/?key=/${LONG}`,
  ]) {
    const blocked = secret.includes("token=") || secret.includes("github_pat_");
    test(`プロンプト ${secret.slice(0, 24)}… は ${blocked ? "送らず unknown" : "長い英数字を伏せて送る"}`, async () => {
      b.write([A("CI の完了通知を待ちます。")]);
      await b.stop("waiting_external,0.0");
      jev.reset();
      b.write([U(secret), A("CI の完了通知を待ちます。")]);
      await b.stop("waiting_external,0.0");
      if (blocked) {
        expect([jev.status.length, b.mk()]).toEqual([0, "unknown"]);
      } else {
        expect(jev.status.length).toBe(1);
        expect(firstState()).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH");
        expect(b.mk()).toBe("external");
      }
    });
  }

  for (const secret of [
    "-----BEGIN RSA PRIVATE KEY-----",
    "aws_secret_access_key = x",
    "TOKEN = x",
    "API_KEY=abc",
    "DB_PASSWORD=abc",
    "eyJhbGci.eyJzdWIi",
    "sk_live_x",
    "npm_0000000000000000000000000000000000",
    "AIza000000000000000000000000000000000",
  ]) {
    test(`鍵の形のプロンプト (${secret.slice(0, 16)}…) は送らない`, async () => {
      b.write([U(secret), A("CI の完了通知を待ちます。")]);
      await b.stop("waiting_external,0.0");
      expect(jev.status.length).toBe(0);
    });
  }

  test("task-notification のパスでは問いを止めず ✋ を立てる", async () => {
    b.write([
      U(
        "<task-notification>\n<task-id>b1</task-id>\n<output-file>/tmp/claude-0/-root--ccx-github-com-octocat-notes-01ABCDEFGHJKMN/11111111-2222-4333-8444-555555555555/tasks/b1.output</output-file>\n<status>completed</status>\n</task-notification>",
      ),
      A("1/4 が完了しました。残り 3 本の完了を待っています。"),
    ]);
    await b.stop("waiting_external,0.0");
    expect([jev.status.length, b.mk()]).toEqual([1, "external"]);
  });

  test("peer のイベントは isMeta でもターンを始めた入力として渡し、heartbeat は飛ばす", async () => {
    b.write([
      U("ずっと前の人の入力"),
      META("<cross-session-message>レビュー終わりました</cross-session-message>", { kind: "peer" }),
      META(HB, { kind: "channel", server: "ccx" }),
      TU(),
      TR(),
      A("反映しました。"),
    ]);
    await b.stop("completed,0.0");
    expect(firstState()).toContain("レビュー終わりました");
    expect(firstState()).not.toContain("heartbeat");
  });

  test("channel で始まったターンは channel の本文を渡す", async () => {
    b.write([U("ずっと前の人の入力"), META('<channel source="akapen">D-01 推奨で</channel>', { kind: "channel", server: "akapen" }), A("反映しました。")]);
    await b.stop("completed,0.0");
    expect(firstState()).toContain("D-01 推奨で");
    expect(firstState()).not.toContain("ずっと前");
  });

  test("tool_result と同じエントリに入った人の入力を、このターンのプロンプトとして渡す", async () => {
    b.write([U("古い依頼"), TU(), U([{ type: "tool_result", tool_use_id: "t1", content: "ok" }, { type: "text", text: "新しい依頼" }]), A("CI の完了通知を待ちます。")]);
    await b.stop("waiting_external,0.0");
    expect(firstState()).toContain("新しい依頼");
    expect(firstState()).not.toContain("古い依頼");
  });

  test("既知のルートの絶対パスでは止まった理由の問いを止めない", async () => {
    b.write([
      META(
        '<channel source="akapen" file="/root/notes/notes-01ABCDEFGHJKMN-ABCDEF-waiting-status/00-judgment-queue.md">見ました。出力は /root/notes/repo-01ABCDEFGHJKMP-GHIJKL-page-toc-measurements にあります</channel>',
        { kind: "channel", server: "akapen" },
      ),
      A("CI の完了通知を待ちます。"),
    ]);
    await b.stop("waiting_external,0.0");
    expect([jev.status.length, b.mk()]).toEqual([1, "external"]);
  });

  for (const filler of ["list", "empty"] as const) {
    test(`入力 ${filler} (リスト形の heartbeat / 空文字) を飛ばして前の依頼を渡す`, async () => {
      b.write([U("前の依頼"), U(filler === "list" ? [{ type: "text", text: HB }] : ""), A("CI の完了通知を待ちます。")]);
      await b.stop("waiting_external,0.0");
      expect(firstState()).toContain("前の依頼");
    });
  }

  test("画像だけの入力では前のターンの入力を渡さない", async () => {
    b.write([
      U("古い依頼"),
      A("済みました。"),
      U([{ type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } }]),
      A("CI の完了通知を待ちます。"),
    ]);
    await b.stop("waiting_external,0.0");
    expect(jev.status.length).toBe(1);
    expect(firstState()).toBe("USER PROMPT:\n\n\nASSISTANT FINAL MESSAGE:\nCI の完了通知を待ちます。");
  });

  test("応答文の長い英数字 (パス) は伏せて送り、止まった理由を判定する", async () => {
    const longpath = "~/notes/example-project-0123456789abcdef-ghijkl-sample-long-directory-name/x.py";
    b.write([U("直して"), A(`${longpath} を直しました。CI の完了通知を待ちます。`)]);
    await b.stop("waiting_external,0.0");
    expect(firstState()).toContain("[long]");
    expect(firstState()).not.toContain("example-project-0123456789abcdef-ghijkl");
    expect(firstState()).toContain("を直しました");
    expect(b.mk()).toBe("external");
  });

  test("長い英数字の連続だけの応答も伏せて送る", async () => {
    b.write([U("直して"), A(`ハッシュは ${"a".repeat(60)} でした。`)]);
    await b.stop("completed,0.0");
    expect(firstState()).toContain("[long]");
    expect(firstState()).not.toContain("a".repeat(48));
    expect(b.mk()).toBe("reported");
  });

  test("独立した長い英数字の連続が 2 つあれば、どちらも伏せて送る (state の全文を照合)", async () => {
    b.write([U("直して"), A(`ハッシュ 1 は ${"a".repeat(60)} 、ハッシュ 2 は ${"b".repeat(60)} です。`)]);
    await b.stop("completed,0.0");
    expect(firstState()).toBe("USER PROMPT:\n直して\n\nASSISTANT FINAL MESSAGE:\nハッシュ 1 は [long] 、ハッシュ 2 は [long] です。");
  });

  test("長い入力と応答は末尾 (プロンプト 1,500 字・応答 2,500 字) を送る。字数は python と同じく code point で数える", async () => {
    // 絵文字 (UTF-16 で 2 単位) で埋め、切る位置が code point でずれると壊れた surrogate が混ざる形にする
    const prompt = `P${"😀".repeat(1600)}`;
    const reply = `R${"🙂".repeat(2600)}`;
    b.write([U(prompt), A(reply)]);
    await b.stop("completed,0.0");
    expect(firstState()).toBe(`USER PROMPT:\n${"😀".repeat(1500)}\n\nASSISTANT FINAL MESSAGE:\n${"🙂".repeat(2500)}`);
  });

  test("問いに、待っていないものを置く見出しと、残っているものに数えないことを書く", async () => {
    b.write([A("直しました。")]);
    await b.stop("completed,0.0");
    const c = (jev.status[0]!.questions.status as { criteria: Record<string, string> }).criteria;
    expect(Object.keys(c)).toEqual(["waiting_other", "waiting_user", "unexpected", "none"]);
    expect(c.waiting_other).toEndWith(
      " It will resume when that finishes. Not this: work filed for later or handed to another session that does not report back, such as items under the headings 保留 (on hold), 展開セッション (launched sessions) or 申し送り (handover notes)",
    );
    expect(c.none).toEndWith(" nothing is pending. Items filed for later or handed to another session that does not report back are not pending");
  });
});

describe("押し戻し後 (stop_hook_active) の停止", () => {
  test("押し戻し後にまた無言で止まったら unexpected。判断モデルは呼ばない", async () => {
    b.write(silentRows());
    const r = await b.stop("completed,0.0", { active: true });
    expect([r.stdout, b.mk(), jev.status.length]).toEqual(["", "unexpected", 0]);
  });

  test("tool_result のまま押し戻し後に止まっても unexpected", async () => {
    b.write([A("完了しました。")]);
    await b.stop("completed,0.0");
    b.write([TR()]);
    await b.stop("completed,0.0", { active: true });
    expect(b.mk()).toBe("unexpected");
  });

  test("末尾が人の入力のまま来て再読で thinking だけが見えた停止には 🚨 を立てず unknown", async () => {
    b.write([A("完了しました。")]);
    await b.stop("completed,0.0");
    b.write([U("<task-notification>done</task-notification>")]);
    const later = b.appendLater([THINK()]);
    await b.stop("completed,0.0", { active: true });
    await later;
    expect(b.mk()).toBe("unknown");
  });

  test("key が無くても押し戻し後の無言停止は unexpected (hook 自身が判定できる)", async () => {
    b.setMark("external");
    b.write(silentRows());
    await b.stop("completed,0.0", { active: true, key: "" });
    expect(b.mk()).toBe("unexpected");
  });

  test("押し戻し後の停止では押し戻しの問いを投げず、止まった理由だけ聞く", async () => {
    b.write([A("CI の完了通知を待ちます。")]);
    await b.stop("waiting_external,0.9", { active: true });
    expect([jev.status.length, b.mk()]).toEqual([1, "external"]);
  });
});

describe("印の書き方", () => {
  test("壊れた印のファイル (UTF-8 でない) でも落ちずに書き直す", async () => {
    mkdirSync(join(b.markPath, ".."), { recursive: true });
    writeFileSync(b.markPath, Buffer.from([0xff, 0xfe]));
    b.write([A("完了しました。")]);
    const r = await b.stop("completed,0.0");
    expect([r.exitCode, b.mk()]).toEqual([0, "reported"]);
  });

  test("印の前後の空白は落として比べる (同じ値なら ccx を呼ばない)", async () => {
    b.setMark("  reported\r\n");
    b.write([A("完了しました。")]);
    await b.stop("completed,0.0");
    expect(b.ccx()).toEqual([]);
  });

  test("終わった停止は reported を書き、ログに答えた provider と答えなかった試行を残す。同じ値なら ccx を呼ばない", async () => {
    b.write([A("完了しました。")]);
    await b.stop("completed,0.0");
    expect(b.mk()).toBe("reported");
    expect(b.lastLog()).toBe("allow\thas-final-text:status=none@jev[free:no-key,local:URLError]:stopped=reported");
    b.clearCalls();
    await b.stop("completed,0.0");
    expect(b.ccx()).toEqual([]);
    expect(b.lastLog()).toBe("allow\thas-final-text:status=none@jev[free:no-key,local:URLError]");
  });

  test("ログの行は <時刻>\\t<session>\\t<判定>\\t<理由> で、時刻は python の %Y-%m-%dT%H:%M:%S%z の形", async () => {
    b.write([A("完了しました。")]);
    await b.stop("completed,0.0", { env: { TZ: "Asia/Tokyo" } });
    expect(b.logText()).toMatch(new RegExp(`^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\+0900\\t${b.sid}\\tallow\\t`));
  });

  test("~/.claude が無ければログは書かず (dir を作らない)、hook は通る", async () => {
    b.write([A("完了しました。")]);
    const home2 = b.sb.path("home2");
    mkdirSync(home2);
    // 偽の ccx は印を書くときに ~/.claude を作るので、書けない ccx にする
    const r = await b.stop("completed,0.0", { env: { HOME: home2, CCX_FAIL: "1" } });
    expect(r.exitCode).toBe(0);
    expect(existsSync(join(home2, ".claude"))).toBe(false);
    expect(existsSync(join(home2, ".claude", "stop-guard.log"))).toBe(false);
  });

  test("押し戻す停止で印が無ければ working を書く。既に working なら ccx を呼ばない", async () => {
    b.write(silentRows());
    let r = await b.stop("completed,0.0");
    expect([r.stdout, b.mk()]).toEqual([BLOCK_OUT, "working"]);
    expect(b.ccx()).toEqual([`session meta set stopped=working ${b.sid}`]);
    arm("working");
    r = await b.stop("completed,0.0");
    expect([r.stdout, b.mk()]).toEqual([BLOCK_OUT, "working"]);
    expect(b.ccx()).toEqual([]);
  });

  for (const stale of ["unknown", "reported"]) {
    test(`押し戻す停止では ${stale} を working に戻す`, async () => {
      arm(stale);
      b.write(silentRows());
      const r = await b.stop("completed,0.0");
      expect([r.stdout, b.mk()]).toEqual([BLOCK_OUT, "working"]);
      expect(b.ccx()).toEqual([`session meta set stopped=working ${b.sid}`]);
    });
  }
});

describe("状態を決めずに抜ける経路 (後始末 unstick)", () => {
  for (const stale of ["working", "external", "unknown"]) {
    test(`fail-open (transcript の行が object でない): ${stale} は ${stale === "working" ? "unknown" : stale} になる`, async () => {
      arm(stale);
      b.write("[1]\n");
      const r = await b.stop("completed,0.0");
      expect([r.stdout, r.exitCode]).toEqual(["", 0]);
      const rows = b.logRows().map((x) => `${x[1]}\t${x[2]}`);
      if (stale === "working") {
        expect(b.mk()).toBe("unknown");
        expect(rows).toEqual(["allow\terror:AttributeError", "allow\tunstick:stopped=unknown"]);
        expect(b.ccx()).toEqual([`session meta set stopped=unknown ${b.sid}`]);
        expect(b.herdr()).toEqual([b.flags("❔", 3)]);
      } else {
        expect(b.mk()).toBe(stale);
        expect(rows).toEqual(["allow\terror:AttributeError"]);
        expect([b.ccx(), b.herdr()]).toEqual([[], []]);
      }
    });
  }

  test("fail-open で印が無ければ何も書かない", async () => {
    arm(null);
    b.write("[1]\n");
    await b.stop("completed,0.0");
    expect([b.ccx(), b.mk()]).toEqual([[], null]);
  });

  test("本文が文字列でない text block は python と同じく AttributeError で fail-open", async () => {
    b.write([{ type: "assistant", message: { content: [{ type: "text", text: 5 }] } }]);
    const r = await b.stop("completed,0.0");
    expect([r.stdout, r.exitCode]).toEqual(["", 0]);
    expect(b.lastLog()).toBe("allow\terror:AttributeError");
  });

  for (const stale of ["working", "external"]) {
    test(`transcript が無い停止: ${stale} は ${stale === "working" ? "unknown" : stale} になる`, async () => {
      arm(stale);
      const r = await b.stop("completed,0.0", { extra: { transcript_path: b.sb.path("none.jsonl") } });
      expect(r.exitCode).toBe(0);
      if (stale === "working") {
        expect(b.mk()).toBe("unknown");
        expect(b.ccx()).toEqual([`session meta set stopped=unknown ${b.sid}`]);
        expect(b.herdr()).toEqual([b.flags("❔", 3)]);
      } else {
        expect(b.mk()).toBe(stale);
        expect([b.ccx(), b.herdr()]).toEqual([[], []]);
      }
    });

    test(`無効化 (CLAUDE_STOP_GUARD_DISABLE=1): ${stale} は ${stale === "working" ? "unknown" : stale} になる`, async () => {
      arm(stale);
      b.write("[1]\n");
      const r = await b.stop("completed,0.0", { env: { CLAUDE_STOP_GUARD_DISABLE: "1" } });
      expect([r.stdout, r.exitCode]).toEqual(["", 0]);
      expect(b.mk()).toBe(stale === "working" ? "unknown" : stale);
      expect(b.ccx()).toEqual(stale === "working" ? [`session meta set stopped=unknown ${b.sid}`] : []);
      expect(b.herdr()).toEqual(stale === "working" ? [b.flags("❔", 3)] : []);
    });
  }

  test("無効化 + 入力が読めなければ印に触らない", async () => {
    arm("working");
    const r = await b.stop("completed,0.0", { stdin: "not json", env: { CLAUDE_STOP_GUARD_DISABLE: "1" } });
    expect([r.exitCode, r.stderr, b.mk()]).toEqual([0, "", "working"]);
  });

  test("入力が壊れた停止 (session が分からない) は印に触らず broken-stdin と記録する", async () => {
    arm("working");
    const r = await b.stop("completed,0.0", { stdin: "not json" });
    expect([r.exitCode, r.stdout, r.stderr, b.mk()]).toEqual([0, "", "", "working"]);
    expect(b.logRows()).toEqual([["-", "allow", "broken-stdin"]]);
  });

  test("先頭が BOM の入力は python の json.load(sys.stdin) と同じく読めない (broken-stdin)", async () => {
    b.write([A("完了しました。")]);
    const r = await b.stop("completed,0.0", { stdin: `\ufeff${JSON.stringify({ session_id: b.sid, transcript_path: b.transcript })}` });
    expect([r.exitCode, r.stdout]).toEqual([0, ""]);
    expect(b.logRows()).toEqual([["-", "allow", "broken-stdin"]]);
  });

  test("入力が object でない JSON は python と同じく例外で exit 1 (stdout は空、何も書かない)", async () => {
    arm("working");
    const r = await b.stop("completed,0.0", { stdin: "[]" });
    expect([r.exitCode, r.stdout, b.mk(), b.logText()]).toEqual([1, "", "working", ""]);
    expect(r.stderr).toContain("AttributeError");
  });

  test("NaN を含む入力も python と同じく読む", async () => {
    b.write([A("完了しました。")]);
    const r = await b.stop("completed,0.0", { stdin: `{"session_id": "${b.sid}", "transcript_path": "${b.transcript}", "x": NaN}` });
    expect(r.exitCode).toBe(0);
    expect(b.mk()).toBe("reported");
  });

  test("session_id に対になっていない surrogate があると、ログを書くところで UnicodeEncodeError で落ちる (exit 1)", async () => {
    const r = await b.stop("completed,0.0", { stdin: `{"session_id":"a\\ud800","transcript_path":${JSON.stringify(b.sb.path("none.jsonl"))}}` });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("UnicodeEncodeError: ");
  });
  test("session_id が数のときもログには python の str() の形で残す", async () => {
    const r = await b.stop("completed,0.0", { extra: { session_id: 5, transcript_path: b.sb.path("none.jsonl") } });
    expect(r.exitCode).toBe(0);
    expect(b.logRows()).toEqual([["5", "allow", "no-transcript"]]);
  });

  test("transcript の行に NaN や CRLF が混ざっても python と同じく読む", async () => {
    b.write(`{"type": "user", "message": {"content": "直して"}, "n": NaN}\r\n${JSON.stringify(A("完了しました。"))}\r\n`);
    await b.stop("completed,0.0");
    expect(b.mk()).toBe("reported");
    expect(firstState()).toBe("USER PROMPT:\n直して\n\nASSISTANT FINAL MESSAGE:\n完了しました。");
  });

  test("後始末の ccx が失敗しても hook は 0 で通す (印は working のまま)", async () => {
    arm("working");
    b.write("[1]\n");
    const r = await b.stop("completed,0.0", { env: { CCX_FAIL: "1" } });
    expect([r.exitCode, r.stdout, b.mk()]).toEqual([0, "", "working"]);
    expect(b.lastLog()).toBe("allow\tunstick:stopped-error=CalledProcessError");
  });
});

describe("Stop の入力の本文 (last_assistant_message)", () => {
  /** 前のターンの応答 → 次の依頼 → tool を呼ぶ前の文 → tool_use → tool_result */
  const preTool = (prev: string, before: string) => b.write([A(prev), U("次の依頼"), A(before), TU(), TR()]);
  const bigTurn = (before: string, withPrompt = true) => {
    const rows: Row[] = withPrompt ? [U("次の依頼")] : [];
    rows.push(A(before));
    for (let i = 0; i < 12; i++) rows.push(TU(`t${i}`), ATTACH(), TR());
    b.write(rows);
  };
  const blobsAfter = (rows: Row[]) => b.write([...rows, ...Array.from({ length: 12 }, BLOB)]);
  const BLOCK_LOG = /^block\tended-on-tool-result-without-followup(:stopped=working)?$/;

  test("transcript に無い本文が入力にあれば通す (:payload-text)", async () => {
    preTool("前のターンの報告です。", "今から読みます。");
    const r = await b.stop("completed,0.0", { lam: FRESH });
    expect(r.stdout).toBe("");
    expect(b.lastLog()).toMatch(/^allow\thas-final-text:payload-text:/);
  });

  test("入力の本文も止まった理由の判定に使い、宣言して止まっても押し戻さない", async () => {
    preTool("前のターンの報告です。", "今から読みます。");
    const r = await b.stop("will_continue_now,0.9", { lam: ANNOUNCE });
    expect(r.stdout).toBe("");
    expect(b.lastLog()).toMatch(/^allow\thas-final-text:payload-text:status=none/);
  });

  test("前のターンと同じ文でも、このターンに書かれた本文と違えば使う", async () => {
    preTool("完了しました。", "今から読みます。");
    const r = await b.stop("completed,0.0", { lam: "完了しました。" });
    expect(r.stdout).toBe("");
    expect(b.lastLog()).toContain("payload-text");
  });

  test("このターンにまだ本文が無ければ、前のターンと同じ文でも使う", async () => {
    b.write([A("watcher を張り直しました。"), META("monitor expired"), { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Monitor", input: {} }] } }, TR()]);
    const r = await b.stop("completed,0.0", { lam: "watcher を張り直しました。" });
    expect(r.stdout).toBe("");
    expect(b.lastLog()).toContain("payload-text");
  });

  test("入力の本文が空なら判定も理由も変えない", async () => {
    preTool("前のターンの報告です。", "今から読みます。");
    const r = await b.stop("completed,0.0", { lam: "" });
    expect(r.stdout).toBe(BLOCK_OUT);
    expect(b.lastLog()).toMatch(BLOCK_LOG);
  });

  test("ターンの始まりが transcript に無ければ入力の本文を使わない", async () => {
    b.write([TR()]);
    const r = await b.stop("completed,0.0", { lam: "実装を読み直しました。" });
    expect(r.stdout).toBe(BLOCK_OUT);
    expect(b.logText()).not.toContain("payload-text");
  });

  test("ターンが 1 MB を越えても始まりまで読み広げて入力の本文を使い、始まりの入力を問いに渡す", async () => {
    bigTurn("今から読みます。");
    const r = await b.stop("completed,0.0", { lam: FRESH });
    expect(r.stdout).toBe("");
    expect(b.lastLog()).toMatch(/^allow\thas-final-text:payload-text:wide=4096K:/);
    expect(firstState()).toContain("次の依頼");
  });

  test("1 MB を越える transcript 全体にターンの始まりが無ければ入力の本文を使わない", async () => {
    bigTurn("", false);
    const r = await b.stop("completed,0.0", { lam: "実装を読み直しました。" });
    expect(r.stdout).toBe(BLOCK_OUT);
    expect(b.lastLog()).toMatch(BLOCK_LOG);
  });

  test("ターンの始まりが tail にあれば、transcript が大きくても読み広げない", async () => {
    b.write([...Array.from({ length: 4 }, ATTACH), U("次の依頼"), TU(), TR()]);
    const r = await b.stop("completed,0.0", { lam: "実装を読み直しました。" });
    expect(r.stdout).toBe("");
    expect(b.lastLog()).toContain("payload-text");
    expect(b.lastLog()).not.toContain(":wide=");
  });

  test("ターンが tail を越えても、tool を呼ぶ前に書き済みの本文では通さない", async () => {
    bigTurn("今から読みます。");
    const r = await b.stop("completed,0.0", { lam: "今から読みます。" });
    expect(r.stdout).toBe(BLOCK_OUT);
    expect(b.lastLog()).toMatch(BLOCK_LOG);
  });

  test("transcript に書き済みの本文 (tool を呼ぶ前の文) では通さない", async () => {
    b.write([A("今から読みます。"), TU(), TR()]);
    const r = await b.stop("completed,0.0", { lam: "今から読みます。" });
    expect(r.stdout).toBe(BLOCK_OUT);
    expect(b.lastLog()).toMatch(BLOCK_LOG);
  });

  test("末尾が人の入力の停止は入力の本文で判定し、待たず押し戻さない。ターンを始めた入力を渡す", async () => {
    b.write([A("前のターンの報告です。"), U("続けて")]);
    const r = await b.stop("will_continue_now,0.9,waiting_other", { lam: ANNOUNCE });
    expect([r.stdout, b.mk()]).toEqual(["", "external"]);
    expect(b.lastLog()).toMatch(/^allow\thas-final-text:payload-text:status=waiting_other/);
    expect(b.logText()).not.toContain("rechecked");
    expect(r.durationMs).toBeLessThan(1200);
    expect(firstState()).toStartWith("USER PROMPT:\n続けて\n");
  });

  test("最初のターンの plain の停止も入力の本文で判定する", async () => {
    b.write([U("最初の依頼")]);
    b.setMark("external");
    const r = await b.stop("will_continue_now,0.9,waiting_user", { lam: ANNOUNCE });
    expect([r.stdout, b.mk(), jev.status.length]).toEqual(["", "user", 1]);
    expect(b.lastLog()).toContain("payload-text:status=waiting_user");
  });

  test("plain で入力の本文が空なら使わず、再読して unknown", async () => {
    b.write([U("最初の依頼")]);
    b.setMark("external");
    const later = b.appendLater([THINK()]);
    const r = await b.stop("completed,0.0", { lam: "" });
    await later;
    expect([r.stdout, b.mk()]).toEqual(["", "unknown"]);
    expect(b.lastLog()).toContain(":rechecked-plain");
    expect(b.logText()).not.toContain("payload-text");
  });

  test("plain の入力の本文でも heartbeat のターンには触らない", async () => {
    b.setMark("external");
    b.write([META(HB)]);
    const r = await b.stop("will_continue_now,0.9,waiting_user", { lam: ANNOUNCE });
    expect([r.stdout, b.mk(), jev.status.length]).toEqual(["", "external", 0]);
    expect(b.ccx()).toEqual([]);
    expect(b.logText()).not.toContain("payload-text");
  });

  test("plain で入力の本文が前のターンの最終文のままなら使わない (再読して unknown、問いも送らない)", async () => {
    b.write([U("最初の依頼"), A("前のターンの報告です。"), U("続けて")]);
    b.setMark("external");
    const r = await b.stop("completed,0.0", { lam: "前のターンの報告です。" });
    expect([r.stdout, b.mk(), jev.status.length]).toEqual(["", "unknown", 0]);
    expect(b.lastLog()).toBe("allow\tlast-is-plain-user-message:stopped=unknown");
  });

  test("前のターンの最終文が tail の外でも、読み広げて照合する (同じなら使わず、違えば使う)", async () => {
    b.write([U("最初の依頼"), A("前のターンの長い報告です。"), ...Array.from({ length: 4 }, ATTACH), U("続けて")]);
    b.setMark("external");
    let r = await b.stop("completed,0.0", { lam: "前のターンの長い報告です。" });
    expect([r.stdout, jev.status.length]).toEqual(["", 0]);
    expect(b.logText()).not.toContain("payload-text");
    b.setMark("external");
    r = await b.stop("waiting_external,0.0", { lam: "新しい応答です。" });
    expect([r.stdout, b.mk(), jev.status.length]).toEqual(["", "external", 1]);
    expect(b.lastLog()).toContain("payload-text");
  });

  describe("末尾に会話の行が無い停止 (compact の直後)", () => {
    test("tool_result で終わるターン: 読み広げた入力と入力の本文で判定する (:tail-empty)", async () => {
      blobsAfter([A("前のターンの報告です。"), U("次の依頼"), TU(), TR()]);
      b.setMark("working");
      const r = await b.stop("completed,0.0", { lam: FRESH });
      expect([r.stdout, b.mk(), jev.status.length]).toEqual(["", "reported", 1]);
      expect(b.lastLog()).toMatch(/^allow\thas-final-text:payload-text:tail-empty:wide=4096K:status=/);
      expect(firstState()).toBe(`USER PROMPT:\n次の依頼\n\nASSISTANT FINAL MESSAGE:\n${FRESH}`);
    });

    test("入力の本文も空なら今までどおり unknown", async () => {
      blobsAfter([A("前のターンの報告です。"), U("次の依頼"), TU(), TR()]);
      b.setMark("working");
      const r = await b.stop("completed,0.0", { lam: "" });
      expect([r.stdout, b.mk(), jev.status.length]).toEqual(["", "unknown", 0]);
      expect(b.lastLog()).toBe("allow\tno-message-entries:stopped=unknown");
    });

    for (const [label, rows] of [
      ["読み広げた行の最後の本文が入力の本文と違う", [U("次の依頼"), A("今から読みます。")]],
      ["読み広げた行が heartbeat のターンで、入力の本文と違う", [META(HB), A(".")]],
    ] as const) {
      test(`${label}なら判定せず unknown`, async () => {
        blobsAfter(rows as unknown as Row[]);
        b.setMark("working");
        const r = await b.stop("completed,0.0", { lam: FRESH });
        expect([r.stdout, b.mk(), jev.status.length]).toEqual(["", "unknown", 0]);
        expect(b.lastLog()).toBe("allow\tstale-final-text:tail-empty:wide=4096K:stopped=unknown");
      });
    }

    const CS = (t: string): Row => ({ type: "user", isCompactSummary: true, message: { content: t } });
    test("応答が . で読める行が無い停止でも、working の印は unknown にし、sidebar にも送る", async () => {
      blobsAfter([U("最初の依頼"), A("前のターンの報告です。"), CS("This session is being continued from a previous conversation.")]);
      b.setMark("working");
      const r = await b.stop("completed,0.0", { lam: "." });
      expect([r.stdout, b.mk(), jev.status.length]).toEqual(["", "unknown", 0]);
      expect(b.herdr().length).toBeGreaterThan(0);
      expect(b.logRows().map((x) => `${x[1]}\t${x[2]}`)).toEqual(["allow\tno-message-entries:dot-reply", "allow\tunstick:stopped=unknown"]);
    });

    test("押し戻された後の続きは、応答が . でも dot-reply にせず unknown", async () => {
      blobsAfter([U("最初の依頼"), A("前のターンの報告です。"), CS("This session is being continued from a previous conversation.")]);
      b.setMark("external");
      const r = await b.stop("completed,0.0", { lam: ".", active: true });
      expect([r.stdout, b.mk(), jev.status.length]).toEqual(["", "unknown", 0]);
      expect(b.lastLog()).toBe("allow\tstop-hook-active:no-message-entries:stopped=unknown");
    });

    test("入力の本文が heartbeat の応答 (.) なら、待ちの印に触らない", async () => {
      blobsAfter([U("最初の依頼"), A("前のターンの報告です。"), CS("This session is being continued from a previous conversation.")]);
      b.setMark("external");
      const r = await b.stop("completed,0.0", { lam: "." });
      expect([r.stdout, b.mk(), jev.status.length]).toEqual(["", "external", 0]);
      expect([b.ccx(), b.herdr()]).toEqual([[], []]);
      expect(b.lastLog()).toBe("allow\tno-message-entries:dot-reply");
    });

    test("compact の要約の行で終わる停止も、要約を入力として入力の本文で判定する", async () => {
      blobsAfter([U("最初の依頼"), A("前のターンの報告です。"), CS("This session is being continued from a previous conversation. 次は検証を続ける。")]);
      b.setMark("working");
      const r = await b.stop("completed,0.0", { lam: FRESH });
      expect([r.stdout, b.mk(), jev.status.length]).toEqual(["", "reported", 1]);
      expect(b.lastLog()).toMatch(/^allow\thas-final-text:payload-text:tail-empty:wide=4096K:status=/);
      expect(firstState()).toStartWith("USER PROMPT:\nThis session is being continued");
      expect(firstState()).toEndWith(`ASSISTANT FINAL MESSAGE:\n${FRESH}`);
    });

    test("人の入力で終わり、入力の本文が前のターンと違えば入力の本文で判定する (再読しない)", async () => {
      blobsAfter([U("最初の依頼"), A("前のターンの報告です。"), U("続けて")]);
      b.setMark("working");
      const r = await b.stop("completed,0.0", { lam: FRESH });
      expect([r.stdout, b.mk(), jev.status.length]).toEqual(["", "reported", 1]);
      expect(b.lastLog()).toMatch(/^allow\thas-final-text:payload-text:tail-empty:wide=4096K:status=/);
      expect(b.logText()).not.toContain("rechecked");
      expect(firstState()).toBe(`USER PROMPT:\n続けて\n\nASSISTANT FINAL MESSAGE:\n${FRESH}`);
    });

    test("ターンの途中までしか見えない範囲で止めず、ターンの始まりまで読み広げる", async () => {
      b.write([U("次の依頼"), ...Array.from({ length: 8 }, ATTACH), TU(), TR(), ...Array.from({ length: 3 }, BLOB)]);
      b.setMark("working");
      const r = await b.stop("completed,0.0", { lam: FRESH });
      expect([r.stdout, b.mk(), jev.status.length]).toEqual(["", "reported", 1]);
      expect(b.lastLog()).toMatch(/^allow\thas-final-text:payload-text:tail-empty:wide=4096K:status=/);
      expect(firstState()).toBe(`USER PROMPT:\n次の依頼\n\nASSISTANT FINAL MESSAGE:\n${FRESH}`);
    });

    test("読み広げたターンに入力の本文が書き済みなら、書き済みの行で判定する", async () => {
      blobsAfter([U("次の依頼"), A("読み直しました。結論は変わりません。")]);
      b.setMark("working");
      const r = await b.stop("completed,0.0", { lam: "読み直しました。結論は変わりません。" });
      expect([r.stdout, b.mk(), jev.status.length]).toEqual(["", "reported", 1]);
      expect(b.lastLog()).toMatch(/^allow\thas-final-text:tail-empty:wide=4096K:status=/);
      expect(b.logText()).not.toContain("payload-text");
    });

    test("読み広げた行が tool_result で終わっても押し戻さない (入力の本文が tool の前の文と同じ)", async () => {
      blobsAfter([U("次の依頼"), A("今から読みます。"), TU(), TR()]);
      b.setMark("working");
      const r = await b.stop("completed,0.0", { lam: "今から読みます。" });
      expect([r.stdout, b.mk(), jev.status.length]).toEqual(["", "unknown", 0]);
      expect(b.lastLog()).toBe("allow\tended-on-tool-result-without-followup:tail-empty:wide=4096K:stopped=unknown");
      expect(b.logText()).not.toContain("rechecked");
    });

    test("押し戻された後でも、末尾に会話の行が無い停止を unexpected にしない", async () => {
      blobsAfter([U("次の依頼"), A("今から読みます。"), TU(), TR()]);
      b.setMark("working");
      const r = await b.stop("completed,0.0", { lam: "今から読みます。", active: true });
      expect([r.stdout, b.mk()]).toEqual(["", "unknown"]);
      expect(b.lastLog()).toBe("allow\tstop-hook-active:ended-on-tool-result-without-followup:tail-empty:wide=4096K:stopped=unknown");
    });

    test("読み広げてもターンの始まりも本文も無ければ入力の本文を使わない", async () => {
      blobsAfter([TU(), TR()]);
      b.setMark("working");
      const r = await b.stop("completed,0.0", { lam: FRESH });
      expect([r.stdout, b.mk(), jev.status.length]).toEqual(["", "unknown", 0]);
      expect(b.lastLog()).toBe("allow\tended-on-tool-result-without-followup:tail-empty:wide=4096K:stopped=unknown");
    });

    test("読み広げた行が人の入力で終わり、入力の本文が前のターンの最終文のままなら使わない", async () => {
      blobsAfter([U("最初の依頼"), A("前のターンの報告です。"), U("続けて")]);
      b.setMark("external");
      const r = await b.stop("completed,0.0", { lam: "前のターンの報告です。" });
      expect([r.stdout, b.mk(), jev.status.length]).toEqual(["", "unknown", 0]);
      expect(b.lastLog()).toBe("allow\tlast-is-plain-user-message:tail-empty:wide=4096K:stopped=unknown");
    });

    test("読み広げた行が中断で終われば、入力の本文があっても中断のまま扱う", async () => {
      blobsAfter([U("次の依頼"), TU(), TR("[Request interrupted by user for tool use]")]);
      b.setMark("working");
      const r = await b.stop("completed,0.0", { lam: FRESH });
      expect([r.stdout, b.mk(), jev.status.length]).toEqual(["", "unknown", 0]);
      expect(b.lastLog()).toBe("allow\tuser-interrupt-or-denial:tail-empty:wide=4096K:stopped=unknown");
    });

    test("読み広げた行が heartbeat のターンなら、入力の本文があっても待ちの印に触らない", async () => {
      blobsAfter([A("前のターンの報告です。"), META(HB)]);
      b.setMark("external");
      const r = await b.stop("completed,0.0", { lam: FRESH });
      expect([r.stdout, b.mk(), jev.status.length]).toEqual(["", "external", 0]);
      expect(b.ccx()).toEqual([]);
      expect(b.lastLog()).toMatch(/:heartbeat$/);
    });

    test("transcript 全体に会話の行が無ければ入力の本文を使わない", async () => {
      b.write(Array.from({ length: 3 }, BLOB));
      b.setMark("working");
      const r = await b.stop("completed,0.0", { lam: "実装を読み直しました。" });
      expect([r.stdout, b.mk(), jev.status.length]).toEqual(["", "unknown", 0]);
      expect(b.lastLog()).toBe("allow\tno-message-entries:stopped=unknown");
    });
  });

  test("末尾に会話の行が見えていれば、入力の本文が . でも heartbeat として扱わない", async () => {
    b.write([A("前のターンの報告です。"), U("続けて")]);
    b.setMark("external");
    const r = await b.stop("completed,0.0", { lam: "." });
    expect([r.stdout, b.mk(), jev.status.length]).toEqual(["", "reported", 1]);
    expect(b.lastLog()).toBe("allow\thas-final-text:payload-text:status=none@jev[free:no-key,local:URLError]:stopped=reported");
    expect(firstState()).toBe("USER PROMPT:\n続けて\n\nASSISTANT FINAL MESSAGE:\n.");
  });
});

describe("done marker (archived)", () => {
  for (const [mode, label] of [
    ["waiting_external,0.0", "✋ (external)"],
    ["none,0.0,waiting_user", "🤔 (user)"],
  ] as const) {
    test(`${label} で止まったら done marker を降ろす`, async () => {
      b.write([A("CI と CodeRabbit の完了通知を待ちます。")]);
      await b.stop("completed,0.0");
      b.setArchived(true);
      b.clearCalls();
      await b.stop(mode);
      expect(existsSync(b.archivedPath)).toBe(false);
      expect(b.ccx()).toContain(`session mark archived --off ${b.sid}`);
      expect(b.lastLog()).toMatch(/:done-off$/);
    });
  }

  test("meta が既に external でも done marker を降ろす。降ろした後の状態 (🏁 なし) を sidebar に送る", async () => {
    b.write([A("CI と CodeRabbit の完了通知を待ちます。")]);
    await b.stop("waiting_external,0.0");
    b.setArchived(true);
    b.clearCalls();
    await b.stop("waiting_external,0.0");
    expect(existsSync(b.archivedPath)).toBe(false);
    expect(b.ccx()).toEqual([`session mark archived --off ${b.sid}`]);
    expect(b.herdr()).toEqual([b.flags("✋", 5)]);
  });

  test("📭 で止まったら done marker は残し、🏁 を付けて送る", async () => {
    b.write([A("CI と CodeRabbit の完了通知を待ちます。")]);
    b.setArchived(true);
    await b.stop("completed,0.0");
    expect(existsSync(b.archivedPath)).toBe(true);
    expect(b.ccx().some((c) => c.includes("mark"))).toBe(false);
    expect(b.herdr()).toEqual([b.flags("📭", 7, "🏁")]);
  });

  for (const [mode, want] of [
    ["500", "unknown"],
    ["completed,0.0,unexpected", "unexpected"],
  ] as const) {
    test(`${want} で止まったら done marker は残す`, async () => {
      b.write([A("CI と CodeRabbit の完了通知を待ちます。")]);
      await b.stop("waiting_external,0.0");
      b.setArchived(true);
      b.clearCalls();
      await b.stop(mode);
      expect(b.mk()).toBe(want);
      expect(existsSync(b.archivedPath)).toBe(true);
      expect(b.ccx().some((c) => c.includes("mark"))).toBe(false);
    });
  }

  test("押し戻す停止では done marker は残す", async () => {
    b.write(silentRows());
    b.setArchived(true);
    const r = await b.stop("waiting_external,0.0");
    expect(r.stdout).toBe(BLOCK_OUT);
    expect(existsSync(b.archivedPath)).toBe(true);
    expect(b.ccx().some((c) => c.includes("mark"))).toBe(false);
  });

  test("done marker が無ければ ccx mark を呼ばない", async () => {
    b.write([A("CI と CodeRabbit の完了通知を待ちます。")]);
    await b.stop("waiting_external,0.0");
    expect(b.mk()).toBe("external");
    expect(b.ccx().some((c) => c.includes("mark"))).toBe(false);
    expect(b.lastLog()).not.toContain("done-off");
  });

  test("done marker が dir でも python の os.path.exists と同じく降ろしに行く", async () => {
    b.write([A("CI と CodeRabbit の完了通知を待ちます。")]);
    mkdirSync(b.archivedPath, { recursive: true });
    await b.stop("waiting_external,0.0");
    expect(b.ccx()).toContain(`session mark archived --off ${b.sid}`);
  });

  test("降ろせなければ done-off-error をログに書いて通す", async () => {
    b.write([A("CI と CodeRabbit の完了通知を待ちます。")]);
    await b.stop("completed,0.0");
    b.setArchived(true);
    const r = await b.stop("waiting_external,0.0", { env: { CCX_FAIL: "1" } });
    expect([r.exitCode, r.stdout]).toEqual([0, ""]);
    expect(b.lastLog()).toMatch(/:stopped-error=CalledProcessError:done-off-error=CalledProcessError$/);
  });
});

// ---- SessionStart の判定し直し (session-start 引数) ----
describe("session-start: 判定し直す", () => {
  const ciTurn = (hb = false) => b.write([...turnRows("CI を見ておいて", "CI の完了通知を待ちます。"), ...(hb ? [META(HB), A(".")] : [])]);
  const armm = (v: string | null) => {
    b.setMark(v);
    b.setArchived(false);
    b.clearCalls();
    b.clearLog();
  };

  for (const v of [null, "unknown", "working"]) {
    test(`startup: 印が ${v ?? "無し"} なら直近のターンを判定し直して ✋ を立て、sidebar にも送る`, async () => {
      ciTurn();
      armm(v);
      const r = await b.sessionStart("waiting_external,0.0");
      expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", ""]);
      expect(b.mk()).toBe("external");
      expect(b.lastLog()).toMatch(/^session-start\thas-final-text:status=waiting_other@jev\[free:no-key,local:URLError\]:stopped=external$/);
      expect(firstState()).toBe("USER PROMPT:\nCI を見ておいて\n\nASSISTANT FINAL MESSAGE:\nCI の完了通知を待ちます。");
      expect(b.herdr()).toEqual([b.flags("✋", 5)]);
    });
  }

  test("resume も判定し直す", async () => {
    ciTurn();
    armm("unknown");
    await b.sessionStart("completed,0.0", { source: "resume" });
    expect(b.mk()).toBe("reported");
  });

  test("working が残ったセッションも本文で判定する", async () => {
    ciTurn();
    armm("working");
    await b.sessionStart("asks_user,0.0");
    expect(b.mk()).toBe("user");
  });

  test("直近のターンから heartbeat の入力と応答を除いて判定する", async () => {
    ciTurn(true);
    armm(null);
    await b.sessionStart("waiting_external,0.0");
    expect(b.mk()).toBe("external");
    expect(firstState()).toBe("USER PROMPT:\nCI を見ておいて\n\nASSISTANT FINAL MESSAGE:\nCI の完了通知を待ちます。");
  });

  test("heartbeat で作業を再開した区間は残し、その最終文を判定する", async () => {
    b.write([U("CI を見ておいて"), A("CI の完了通知を待ちます。"), META(HB), TU(), TR(), A("HB-RESUMED-REPORT です。"), META(HB), A(".")]);
    armm(null);
    await b.sessionStart("completed,0.0");
    expect(firstState()).toBe("USER PROMPT:\nCI を見ておいて\n\nASSISTANT FINAL MESSAGE:\nHB-RESUMED-REPORT です。");
    expect(b.mk()).toBe("reported");
  });

  test("heartbeat で tool を呼んだまま終わった区間は理由を決めず、前のターンの待ちも判定しない", async () => {
    b.write([U("CI を見ておいて"), A("CI の完了通知を待ちます。"), META(HB), TU()]);
    armm(null);
    await b.sessionStart("completed,0.0");
    expect([b.mk(), jev.status.length]).toEqual([null, 0]);
  });

  test("heartbeat で本文だけ報告した区間は、その本文を判定する", async () => {
    b.write([U("CI を見ておいて"), A("CI の完了通知を待ちます。"), META(HB), A("HB-TEXT-ONLY-REPORT を出しました。")]);
    armm(null);
    await b.sessionStart("completed,0.0");
    expect(firstState()).toEndWith("ASSISTANT FINAL MESSAGE:\nHB-TEXT-ONLY-REPORT を出しました。");
    expect(b.mk()).toBe("reported");
  });

  for (const tail of ["tool_result", "tool_use", "thinking", "prompt"] as const) {
    for (const v of [null, "working"]) {
      const exp = tail === "tool_use" ? (v === "working" ? "unknown" : null) : "unexpected";
      test(`${tail} で終わったターン (印 ${v ?? "無し"}) は ${exp ?? "理由を決めず"}。判断モデルに聞かない`, async () => {
        const rows: Row[] = [U("調べて")];
        if (tail !== "prompt") rows.push(tail === "thinking" ? THINK() : TU());
        if (tail === "tool_result") rows.push(TR());
        b.write(rows);
        armm(v);
        await b.sessionStart("completed,0.0");
        expect([b.mk(), jev.status.length]).toEqual([exp, 0]);
      });
    }
  }

  test("heartbeat しか無い transcript は判定せず、working だけ unknown", async () => {
    b.write([META(HB)]);
    armm("working");
    await b.sessionStart("completed,0.0");
    expect([b.mk(), jev.status.length]).toEqual(["unknown", 0]);
  });

  test("中断したターンには理由を立てない。working が残っていれば unknown", async () => {
    b.write([U("調べて"), TU(), TR("[Request interrupted by user for tool use]")]);
    armm(null);
    await b.sessionStart("completed,0.0");
    expect(b.mk()).toBe(null);
    armm("working");
    await b.sessionStart("completed,0.0");
    expect(b.mk()).toBe("unknown");
  });

  for (const variant of ["only", "after-work"] as const) {
    test(`Esc の中断の user 行 (${variant}) には理由を決めず、working なら unknown`, async () => {
      const rows: Row[] = variant === "only" ? [] : [U("調べて"), A("調べます。")];
      rows.push(U([{ type: "text", text: "[Request interrupted by user]" }]));
      b.write(rows);
      armm(null);
      await b.sessionStart("completed,0.0");
      expect([b.mk(), jev.status.length]).toEqual([null, 0]);
      armm("working");
      await b.sessionStart("completed,0.0");
      expect(b.mk()).toBe("unknown");
    });
  }

  test("入力が中断の印に触れただけなら中断として扱わない (unexpected)", async () => {
    b.write([U('ログの "[Request interrupted by user]" の意味を調べて')]);
    armm(null);
    await b.sessionStart("completed,0.0");
    expect([b.mk(), jev.status.length]).toEqual(["unexpected", 0]);
  });

  test("heartbeat の後に注入の isMeta 行が入った末尾の区間も落として、前の最終文を判定する", async () => {
    b.write([U("CI を見ておいて"), A("CI の完了通知を待ちます。"), META(HB), META("Base directory for this skill: /x"), A(".")]);
    armm(null);
    await b.sessionStart("waiting_external,0.0");
    expect(firstState()).toEndWith("ASSISTANT FINAL MESSAGE:\nCI の完了通知を待ちます。");
    expect(b.mk()).toBe("external");
  });

  for (const tail of ["hb", "none"] as const) {
    test(`最終文の後に注入の行があっても (${tail}) 最終文を判定する`, async () => {
      const rows: Row[] = [U("CI を見ておいて"), A("CI の完了通知を待ちます。"), META("<system-reminder>x</system-reminder>")];
      if (tail === "hb") rows.push(META(HB, { kind: "channel" }), A("."));
      b.write(rows);
      armm(null);
      await b.sessionStart("waiting_external,0.0");
      expect(firstState()).toBe("USER PROMPT:\nCI を見ておいて\n\nASSISTANT FINAL MESSAGE:\nCI の完了通知を待ちます。");
      expect(b.mk()).toBe("external");
    });
  }

  test("isMeta の tool_result 行は注入として除かない (unexpected)", async () => {
    b.write([U("調べて"), TU(), META([{ type: "tool_result", tool_use_id: "t1", content: "ok" }])]);
    armm(null);
    await b.sessionStart("completed,0.0");
    expect(b.mk()).toBe("unexpected");
    expect(b.lastLog()).toContain("ended-on-tool-result-without-followup");
  });

  test("assistant 行は heartbeat の入力に数えない", async () => {
    b.write([U("CI を見ておいて"), A("CI の完了通知を待ちます。"), META(HB), A("."), { type: "assistant", message: { content: HB } }]);
    armm(null);
    await b.sessionStart("waiting_external,0.0");
    expect(b.mk()).toBe("external");
  });

  test("done marker があるセッションも判定し直し、理由を立てる (done は降ろさない)", async () => {
    ciTurn();
    armm("unknown");
    b.setArchived(true);
    await b.sessionStart("waiting_external,0.0");
    expect([b.mk(), jev.status.length, existsSync(b.archivedPath)]).toEqual(["external", 1, true]);
  });

  test("ターンの始まりが 256 KB の外でも読み広げて判定する", async () => {
    b.write([U("CI を見ておいて"), ...Array.from({ length: 4 }, ATTACH), A("CI の完了通知を待ちます。")]);
    armm(null);
    await b.sessionStart("waiting_external,0.0");
    expect(firstState()).toBe("USER PROMPT:\nCI を見ておいて\n\nASSISTANT FINAL MESSAGE:\nCI の完了通知を待ちます。");
    expect(b.mk()).toBe("external");
  });
});

describe("session-start: 判定し直さない・上書きしない", () => {
  const ciTurn = () => b.write(turnRows("CI を見ておいて", "CI の完了通知を待ちます。"));
  const armm = (v: string | null) => {
    b.setMark(v);
    b.setArchived(false);
    b.clearCalls();
    b.clearLog();
  };

  test("起動時 unknown の子は、後から working になった印を上書きしない (末尾が人の入力だけでも unexpected を立てない)", async () => {
    b.write([U("新しい依頼")]);
    armm("working");
    await b.sessionStart("completed,0.0", { start: "unknown" });
    expect([b.mk(), jev.status.length]).toEqual(["working", 0]);
    expect(b.ccx()).toEqual([]);
  });

  test("印が起動時の値から動いていれば、判断モデルにも聞かない", async () => {
    ciTurn();
    armm("working");
    await b.sessionStart("waiting_external,0.0", { start: "unknown" });
    expect([b.mk(), jev.status.length]).toEqual(["working", 0]);
  });

  test("起動時に印が無かった子も、後から working になった印を上書きしない", async () => {
    b.write([U("新しい依頼")]);
    armm("working");
    await b.sessionStart("completed,0.0", { start: "" });
    expect(b.mk()).toBe("working");
    expect(b.ccx()).toEqual([]);
  });

  test("起動時の値と今の値が違えば (working を渡されて今は unknown) 触らない", async () => {
    b.write([U("新しい依頼")]);
    armm("unknown");
    await b.sessionStart("completed,0.0", { start: "working" });
    expect(b.mk()).toBe("unknown");
    expect(b.ccx()).toEqual([]);
  });

  test("working を渡された子は、判定できなければ unknown にする", async () => {
    ciTurn();
    armm("working");
    await b.sessionStart("completed,0.0", { start: "working", key: "" });
    expect(b.mk()).toBe("unknown");
  });

  test("起動時の値が今の値と同じなら判定して立てる", async () => {
    ciTurn();
    armm("unknown");
    await b.sessionStart("waiting_external,0.0", { start: "unknown" });
    expect(b.mk()).toBe("external");
  });

  for (const v of ["external", "user", "reported", "unexpected"]) {
    test(`理由が立っている (${v}) セッションは判定し直さない`, async () => {
      ciTurn();
      armm(v);
      await b.sessionStart("completed,0.0");
      expect([b.mk(), jev.status.length]).toEqual([v, 0]);
      expect(b.ccx()).toEqual([]);
    });
  }

  for (const src of ["compact", "clear", "other", ""]) {
    test(`source=${src || "無し"} は判定し直さない`, async () => {
      ciTurn();
      armm("unknown");
      await b.sessionStart("completed,0.0", { source: src });
      expect([b.mk(), jev.status.length]).toEqual(["unknown", 0]);
    });
  }

  test("CLAUDE_STOP_GUARD_DISABLE=1 では判定し直さない", async () => {
    ciTurn();
    armm("working");
    await b.sessionStart("completed,0.0", { env: { CLAUDE_STOP_GUARD_DISABLE: "1" } });
    expect([b.mk(), jev.status.length]).toEqual(["working", 0]);
  });

  for (const caseName of ["no-transcript", "no-key", "secret", "api-error"] as const) {
    for (const v of [null, "unknown", "working"]) {
      const want = v === "working" ? "unknown" : v;
      test(`判定できない (${caseName}) とき印が ${v ?? "無し"} なら今までどおり (${want ?? "無し"})`, async () => {
        ciTurn();
        armm(v);
        if (caseName === "no-transcript") await b.sessionStart("completed,0.0", { transcript: b.sb.path("none.jsonl") });
        else if (caseName === "no-key") await b.sessionStart("completed,0.0", { key: "" });
        else if (caseName === "secret") {
          b.write(turnRows("CI を見ておいて", "API_KEY=abc123 を使いました。"));
          await b.sessionStart("completed,0.0");
        } else await b.sessionStart("500");
        expect(b.mk()).toBe(want);
        // 問いの数: key が無い / 秘密の形 / transcript が無いは 0 件、API エラーは 1 件送って失敗する
        expect(jev.status.length).toBe(caseName === "api-error" ? 1 : 0);
      });
    }
  }

  test("判定中に印が動いたら、問いは送って結果は上書きしない", async () => {
    ciTurn();
    armm("unknown");
    const mv = Bun.sleep(500).then(() => b.setMark("working"));
    await b.sessionStart("waiting_external,0.0,,slow");
    await mv;
    expect([b.mk(), jev.status.length]).toEqual(["working", 1]);
    expect(b.lastLog()).toContain("status=waiting_other");
  });

  test("判定中に done marker が立っても、結果を書く (done は降ろさない)", async () => {
    ciTurn();
    armm("unknown");
    const mv = Bun.sleep(500).then(() => b.setArchived(true));
    await b.sessionStart("waiting_external,0.0,,slow");
    await mv;
    expect([b.mk(), jev.status.length, existsSync(b.archivedPath)]).toEqual(["external", 1, true]);
  });

  test("herdr の外では印だけ書き、sidebar には送らない", async () => {
    ciTurn();
    armm("unknown");
    await b.sessionStart("waiting_external,0.0", { env: { HERDR_PANE_ID: "" } });
    expect(b.mk()).toBe("external");
    expect(b.herdr()).toEqual([]);
  });

  for (const body of ["[]", '"x"', "null", "5", "not json", "", '{"source":"startup"}', '{"session_id":"-","source":"startup"}']) {
    test(`不正な入力 (${body || "空"}) は例外なしで何もしない`, async () => {
      ciTurn();
      armm("unknown");
      const r = await b.sessionStart("waiting_external,0.0", { stdin: body, start: "unknown" });
      expect([r.exitCode, r.stderr, b.mk(), jev.status.length]).toEqual([0, "", "unknown", 0]);
    });
  }

  for (const sid of ["5", '["a"]']) {
    test(`session_id が文字列でない (${sid}) 入力は、その名前の印があっても判定しない`, async () => {
      ciTurn();
      armm("unknown");
      b.sb.write(`home/.claude/sessions/${sid === "5" ? "5" : "['a']"}/meta/stopped`, "unknown");
      const r = await b.sessionStart("waiting_external,0.0", {
        stdin: `{"session_id":${sid},"source":"startup","transcript_path":${JSON.stringify(b.transcript)}}`,
        start: "unknown",
      });
      expect([r.exitCode, r.stderr, jev.status.length]).toEqual([0, "", 0]);
    });
  }
});

describe("session-start: ホスト 1 本の排他と上限", () => {
  const lockFile = () => join(b.sb.home, ".cache", "claude-config", "stop-guard-rejudge.lock");
  /** 別のプロセスで排他を sec 秒持つ。取れてから返す (bash の hold_lock) */
  const holdLock = async (sec: number) => {
    mkdirSync(join(lockFile(), ".."), { recursive: true });
    const ready = b.sb.path("lock-ready");
    const p = Bun.spawn([join(sysbin(), "flock"), "-x", lockFile(), "sh", "-c", `: > '${ready}'; sleep ${sec}`], { env: b.sb.env });
    expect(await waitFor(() => existsSync(ready), 5000)).toBe(true);
    return p;
  };
  const ciTurn = () => b.write(turnRows("CI を見ておいて", "CI の完了通知を待ちます。"));

  test("ロックが空くまで待ってから進む", async () => {
    ciTurn();
    b.setMark("unknown");
    const p = await holdLock(1.5);
    const r = await b.sessionStart("waiting_external,0.0");
    await p.exited;
    expect(r.durationMs).toBeGreaterThanOrEqual(1000);
    expect([b.mk(), jev.status.length]).toEqual(["external", 1]);
  });

  test("上限 (STOP_GUARD_REJUDGE_LOCK_WAIT) まで待っても取れなければ判定せず諦める", async () => {
    ciTurn();
    b.setMark("unknown");
    const p = await holdLock(4);
    await b.sessionStart("waiting_external,0.0", { env: { STOP_GUARD_REJUDGE_LOCK_WAIT: "1" } });
    p.kill();
    expect([b.mk(), jev.status.length]).toEqual(["unknown", 0]);
    expect(b.lastLog()).toBe("session-start\tlock-timeout");
  });

  test("ロックを待つ間に印が動いたら、取れた後に判定しない", async () => {
    ciTurn();
    b.setMark("unknown");
    const p = await holdLock(1.5);
    const mv = Bun.sleep(500).then(() => b.setMark("working"));
    await b.sessionStart("waiting_external,0.0");
    await p.exited;
    await mv;
    expect([b.mk(), jev.status.length]).toEqual(["working", 0]);
  });

  test("壁時計の上限 (STOP_GUARD_REJUDGE_LIMIT) を過ぎた子は排他を待ったまま SIGALRM で終わる", async () => {
    ciTurn();
    b.setMark("unknown");
    const p = await holdLock(4);
    const r = await b.sessionStart("waiting_external,0.0", { env: { STOP_GUARD_REJUDGE_LIMIT: "1" } });
    p.kill();
    expect(r.exitCode === 0 && r.signal === null).toBe(false);
    expect(r.durationMs).toBeLessThan(2500);
    expect([b.mk(), jev.status.length]).toEqual(["unknown", 0]);
  });

  test("固まった secrets-env-get は key ごとに 2 秒で打ち切り、key 無しとして問いを送らない", async () => {
    const home3 = b.sb.path("home3");
    b.sb.write("home3/.claude/hook-scripts/secrets-env-get", "#!/bin/sh\nsleep 30\n", 0o755);
    b.sb.write("home3/.config/claude-config/forbidden-words.txt", "# なし\nzzqx-no-such-word\n");
    ciTurn();
    const r = await b.sessionStart("waiting_external,0.0", { start: "", env: { HOME: home3, TYPESAFE_API_KEY: undefined } });
    expect(r.exitCode).toBe(0);
    expect(r.durationMs).toBeGreaterThanOrEqual(3800);
    expect(r.durationMs).toBeLessThan(6500);
    expect(jev.status.length).toBe(0);
    expect(readFileSync(join(home3, ".claude", "stop-guard.log"), "utf8")).toContain("error:NoAnswer[free:no-key,local:URLError,jev:no-key]");
  });
});
