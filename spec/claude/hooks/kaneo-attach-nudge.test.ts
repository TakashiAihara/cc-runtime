// kaneo-attach-nudge (Stop): kaneo のタスクに一度も attach していないセッションを 1 回だけ押し戻す。
// claude-config の tests/kaneo-attach-nudge.sh を外から叩く形に移したもの。
// 持っている・持っていた・判定できない・対象外のときは黙ること、kaneo を呼ぶのは 1 セッション 1 回までであることを見る。
// kaneo は偽物 (sb.stub)。応答は FAKE_KANEO_MODE で変える。git は本物 (vault の origin の判定)。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run } from "../../lib/run.ts";
import { Sandbox, sysbin } from "../../lib/sandbox.ts";
import { hookCommand } from "../../lib/targets.ts";

let sb: Sandbox;
let state: string;
let sd: string;
let n = 0;
let sid = "";

const MODES = [
  'case "${FAKE_KANEO_MODE:-none}" in',
  `  none) echo '{"sessionId": "x", "attached": null, "history": []}' ;;`,
  `  attached) echo '{"sessionId": "x", "attached": {"number": 3}, "history": []}' ;;`,
  `  history) echo '{"sessionId": "x", "attached": null, "history": [{"number": 2}]}' ;;`,
  `  fail) echo '{"sessionId": "x", "attached": null, "history": []}'; exit 1 ;;`,
  "  badjson) echo 'not json' ;;",
  `  nokeys) echo '{"sessionId": "x", "attached": null}' ;;`,
  `  attachedfalse) echo '{"sessionId": "x", "attached": false, "history": []}' ;;`,
  `  historydict) echo '{"sessionId": "x", "attached": null, "history": {}}' ;;`,
  `  nan) echo '{"sessionId": NaN, "attached": null, "history": []}' ;;`,
  `  dupkey) echo '{"attached": {"number": 1}, "history": [], "attached": null}' ;;`,
  `  bom) printf '\\357\\273\\277{"attached": null, "history": [1]}' ;;`,
  `  array) echo '[]' ;;`,
  "  term) kill -TERM $$ ;;",
  `  slow) sleep 20 & echo $! > "$FAKE_SLEEP_PID"; wait; echo '{"sessionId": "x", "attached": null, "history": []}' ;;`,
  "esac",
];

beforeEach(() => {
  sb = new Sandbox({ env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  state = sb.path("state");
  sd = join(state, "claude-kaneo-attach-nudge");
  sb.stub("kaneo", { body: ['printf "%s\\n" "$KANEO_SESSION_ID" >> "$SPEC_CALLS/kaneo.sid"', ...MODES].join("\n") });
});
afterEach(() => sb.dispose());

const newsid = () => {
  n += 1;
  sid = `sess-${n}`;
  return sid;
};

const hook = (stdin: string | object, env: Record<string, string | undefined> = {}) =>
  run(sb, hookCommand(sb, "kaneo-attach-nudge"), { stdin, env: { XDG_STATE_HOME: state, ...env } });

const stop = (s: string, cwd = sb.path("notgit"), active = false) => ({ session_id: s, cwd, stop_hook_active: active, transcript_path: "/nonexistent" });
const marker = (s: string) => (existsSync(join(sd, s)) ? readFileSync(join(sd, s), "utf8") : null);
const kaneoCalls = () => sb.calls("kaneo").length;
const kaneoSids = () => (existsSync(join(sb.callsDir, "kaneo.sid")) ? readFileSync(join(sb.callsDir, "kaneo.sid"), "utf8") : "");

/** python の json.dumps (ensure_ascii=True) で {"decision": "block", "reason": reason} を書いたもの */
function pyBlock(reason: string): string {
  const esc = (s: string) =>
    `"${[...s]
      .map((ch) => {
        const c = ch.charCodeAt(0);
        if (ch === '"') return '\\"';
        if (ch === "\\") return "\\\\";
        if (c < 0x20 || c > 0x7e) return [...Array(ch.length).keys()].map((i) => `\\u${ch.charCodeAt(i).toString(16).padStart(4, "0")}`).join("");
        return ch;
      })
      .join("")}"`;
  return `{"decision": "block", "reason": ${esc(reason)}}\n`;
}

const reasonOf = (stdout: string): string => (JSON.parse(stdout) as { reason: string }).reason;

describe("何も持たない: 1 回だけ押し戻す", () => {
  test("decision=block を python の json.dumps の形で出し、marker を nudged にし、kaneo を 1 回呼ぶ", async () => {
    newsid();
    const r = await hook(stop(sid));
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toBe("");
    const reason = reasonOf(r.stdout);
    // ensure_ascii の形 (ASCII 以外は \uXXXX)、区切りは ", " と ": "
    expect(r.stdout).toBe(pyBlock(reason));
    expect(reason).toContain("[kaneo-attach]");
    expect(reason).toContain("担当セッションが生きているなら");
    expect(reason).not.toContain("vault の作業なので");
    expect(marker(sid)).toBe("nudged");
    expect(sb.calls("kaneo").map((c) => c.argv)).toEqual([["session", "status", "--json"]]);
    expect(kaneoSids()).toBe(`${sid}\n`);
  });

  test("同じ session の 2 回目は黙り、kaneo を呼ばない", async () => {
    newsid();
    await hook(stop(sid));
    const before = kaneoCalls();
    const r = await hook(stop(sid));
    expect(r.stdout).toBe("");
    expect(r.exitCode).toBe(0);
    expect(kaneoCalls()).toBe(before);
  });

  test("marker の dir は 0700 で作る", async () => {
    newsid();
    await hook(stop(sid));
    const { statSync } = await import("node:fs");
    expect(statSync(sd).mode & 0o777).toBe(0o700);
  });
});

describe("持っている・持っていた", () => {
  for (const [mode, label] of [
    ["attached", "attach 中"],
    ["history", "history があれば (attached null でも)"],
    ["bom", "kaneo の出力の先頭に BOM があっても読み、history があれば"],
  ] as const) {
    test(`${label}なら黙って marker=held`, async () => {
      newsid();
      const r = await hook(stop(sid), { FAKE_KANEO_MODE: mode });
      expect([r.stdout, r.stderr, r.exitCode, marker(sid)]).toEqual(["", "", 0, "held"]);
    });
  }

  test("kaneo の出力に NaN があっても python と同じく JSON として読む (押し戻す)", async () => {
    newsid();
    const r = await hook(stop(sid), { FAKE_KANEO_MODE: "nan" });
    expect(reasonOf(r.stdout)).toContain("[kaneo-attach]");
    expect(marker(sid)).toBe("nudged");
  });

  test("同じ key が 2 度あれば後の値 (attached=null) を使う", async () => {
    newsid();
    const r = await hook(stop(sid), { FAKE_KANEO_MODE: "dupkey" });
    expect(reasonOf(r.stdout)).toContain("[kaneo-attach]");
  });
});

describe("判定できない: 黙って unknown (fail open)", () => {
  const unknown = async (mode: string, err: string) => {
    newsid();
    const r = await hook(stop(sid), { FAKE_KANEO_MODE: mode });
    expect([r.stdout, r.exitCode, marker(sid)]).toEqual(["", 0, "unknown"]);
    expect(r.stderr).toBe(`kaneo-attach-nudge: ${err}\n`);
  };
  test("kaneo が exit 1", () => unknown("fail", "kaneo session status が exit 1 で終わりました"));
  test("kaneo が signal で終わる (python と同じく負の番号)", () => unknown("term", "kaneo session status が exit -15 で終わりました"));
  test("出力が JSON でない", () => unknown("badjson", "kaneo session status の出力が JSON ではありません"));
  test("history キーが無い", () => unknown("nokeys", "kaneo session status の出力に attached / history (list) がありません"));
  test("history が list でない", () => unknown("historydict", "kaneo session status の出力に attached / history (list) がありません"));
  test("出力が object でない", () => unknown("array", "kaneo session status の出力に attached / history (list) がありません"));
  test("attached が false", () => unknown("attachedfalse", "kaneo session status の attached が null でも object でもありません"));

  test("kaneo を実行できなければ (errno 8) 理由を python の文言で出す", async () => {
    // PATH の後ろに本物の kaneo があると、起動に失敗した実行ファイルは飛ばされてそちらが走りうる。後ろに kaneo が無い PATH で試す
    const bad = sb.path("badbin");
    mkdirSync(bad);
    writeFileSync(join(bad, "kaneo"), "");
    chmodSync(join(bad, "kaneo"), 0o755);
    newsid();
    const r = await hook(stop(sid), { PATH: `${bad}:${sysbin()}` });
    expect([r.stdout, r.exitCode, marker(sid)]).toEqual(["", 0, "unknown"]);
    expect(r.stderr).toBe("kaneo-attach-nudge: kaneo を起動できませんでした ([Errno 8] Exec format error: 'kaneo')\n");
  });

  test("実行できない kaneo の後ろの PATH に動く kaneo があれば、python と同じくそちらを使う", async () => {
    const bad = sb.path("badbin");
    mkdirSync(bad);
    writeFileSync(join(bad, "kaneo"), "");
    chmodSync(join(bad, "kaneo"), 0o755);
    newsid();
    const r = await hook(stop(sid), { PATH: `${bad}:${sb.bin}:${sysbin()}`, FAKE_KANEO_MODE: "attached" });
    expect([r.stdout, r.stderr, marker(sid)]).toEqual(["", "", "held"]);
    expect(kaneoCalls()).toBe(1);
  });

  test("kaneo が PATH に無ければ理由を出す (errno 2)", async () => {
    newsid();
    const r = await hook(stop(sid), { PATH: sysbin() });
    expect([r.stdout, r.exitCode, marker(sid)]).toEqual(["", 0, "unknown"]);
    expect(r.stderr).toBe("kaneo-attach-nudge: kaneo を起動できませんでした ([Errno 2] No such file or directory: 'kaneo')\n");
  });

  test("kaneo が 20 秒眠っても 4 秒以上 8 秒未満で終わり、孫の sleep も残さない", async () => {
    newsid();
    const pidFile = sb.path("sleep.pid");
    const r = await hook(stop(sid), { FAKE_KANEO_MODE: "slow", FAKE_SLEEP_PID: pidFile });
    expect(r.durationMs).toBeGreaterThanOrEqual(4000);
    expect(r.durationMs).toBeLessThan(8000);
    expect([r.stdout, r.exitCode, marker(sid)]).toEqual(["", 0, "unknown"]);
    expect(r.stderr).toBe("kaneo-attach-nudge: kaneo session status が 5 秒で終わりませんでした\n");
    const spid = readFileSync(pidFile, "utf8").trim();
    expect(spid).not.toBe("");
    let st = "";
    try {
      st = readFileSync(`/proc/${spid}/stat`, "utf8");
    } catch {
      // 居ない
    }
    expect(st === "" || st.slice(st.lastIndexOf(")") + 2).startsWith("Z")).toBe(true);
  }, 15_000);
});

describe("対象外", () => {
  test("stop_hook_active なら黙って marker も書かず、kaneo を呼ばない", async () => {
    newsid();
    const r = await hook(stop(sid, sb.path("notgit"), true));
    expect([r.stdout, r.stderr, r.exitCode]).toEqual(["", "", 0]);
    expect(existsSync(join(sd, sid))).toBe(false);
    expect(kaneoCalls()).toBe(0);
  });

  test("stop_hook_active が python で真になる値 (空でない文字列) でも同じ", async () => {
    newsid();
    const r = await hook({ ...stop(sid), stop_hook_active: "false" });
    expect([r.stdout, kaneoCalls()]).toEqual(["", 0]);
  });

  test("ENTRYPOINT=sdk-cli なら黙り、cli なら押し戻す", async () => {
    newsid();
    let r = await hook(stop(sid), { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" });
    expect([r.stdout, r.exitCode, kaneoCalls()]).toEqual(["", 0, 0]);
    expect(existsSync(join(sd, sid))).toBe(false);
    newsid();
    r = await hook(stop(sid), { CLAUDE_CODE_ENTRYPOINT: "cli" });
    expect(r.stdout).toContain('"decision": "block"');
  });

  for (const [k, v] of [
    ["CLAUDE_CODE_REMOTE", "true"],
    ["RETRO_FORK", "1"],
    ["KANEO_ATTACH_NUDGE_DISABLE", "1"],
  ] as const) {
    test(`${k}=${v} なら黙って marker も書かず、kaneo を呼ばず stderr も空`, async () => {
      newsid();
      const r = await hook(stop(sid), { [k]: v });
      expect([r.stdout, r.stderr, r.exitCode, kaneoCalls()]).toEqual(["", "", 0, 0]);
      expect(existsSync(join(sd, sid))).toBe(false);
    });
  }
});

describe("壊れた入力", () => {
  for (const [label, body] of [
    ["JSON でない", "not json"],
    ["JSON の配列", "[]"],
    ["空", ""],
    ["session_id が数", '{"session_id": 5}'],
    ["session_id が空", '{"session_id": ""}'],
    ["session_id に許さない文字", '{"session_id": "a b"}'],
  ] as const) {
    test(`stdin が${label}なら exit 0 で何も出さない`, async () => {
      const r = await hook(body);
      expect([r.stdout, r.stderr, r.exitCode, kaneoCalls()]).toEqual(["", "", 0, 0]);
    });
  }

  test("NaN を含む入力も python と同じく読む", async () => {
    newsid();
    const r = await hook(`{"session_id": "${sid}", "x": NaN}`);
    expect(r.stdout).toContain('"decision": "block"');
  });

  test("BOM 付きの入力も python の json.loads(bytes) と同じく読む", async () => {
    newsid();
    const r = await hook(`\ufeff{"session_id": "${sid}"}`);
    expect(r.stdout).toContain('"decision": "block"');
  });

  test("session_id=../x は黙って、どこにも作らない", async () => {
    const r = await hook(stop("../x"));
    expect([r.stdout, r.exitCode]).toEqual(["", 0]);
    expect(existsSync(state)).toBe(false);
    expect(existsSync(sb.path("x"))).toBe(false);
  });
});

describe("marker を書けない", () => {
  test("marker dir を作れないときは押し戻さず、理由を python の文言で出す", async () => {
    const f = sb.path("statefile");
    writeFileSync(f, "");
    newsid();
    const r = await hook(stop(sid), { XDG_STATE_HOME: f });
    expect([r.stdout, r.exitCode]).toEqual(["", 0]);
    expect(r.stderr).toBe(`kaneo-attach-nudge: marker を書けません ([Errno 20] Not a directory: '${f}/claude-kaneo-attach-nudge')\n`);
  });

  test("marker の置き場が dir になっていれば書けない (errno 21) が、そもそもあるので kaneo を呼ばない", async () => {
    newsid();
    mkdirSync(join(sd, sid), { recursive: true });
    const r = await hook(stop(sid));
    expect([r.stdout, r.stderr, kaneoCalls()]).toEqual(["", "", 0]);
  });

  test("XDG_STATE_HOME が空なら ~/.local/state に書く", async () => {
    newsid();
    const r = await hook(stop(sid), { XDG_STATE_HOME: "" });
    expect(r.stdout).toContain('"decision": "block"');
    expect(readFileSync(join(sb.home, ".local", "state", "claude-kaneo-attach-nudge", sid), "utf8")).toBe("nudged");
  });
});

describe("vault の origin なら vault の文を足す", () => {
  const mkgit = (name: string, origin: string): string => {
    const dir = sb.path(name);
    mkdirSync(dir, { recursive: true });
    const env = { ...sb.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    for (const args of [["init", "-q"], ["remote", "add", "origin", origin]]) {
      const p = Bun.spawnSync(["git", "-C", dir, ...args], { env });
      if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`);
    }
    return dir;
  };
  for (const [label, origin, yes] of [
    ["https の vault", "https://github.com/TakashiAihara/vault.git", true],
    ["ssh の vault (.git 無し)", "git@github.com:TakashiAihara/vault", true],
    ["host が大文字", "https://GitHub.com/TakashiAihara/vault.git", true],
    ["https の vault (.git 無し)", "https://github.com/TakashiAihara/vault", true],
    ["ssh:// の vault (.git 付き)", "ssh://git@github.com/TakashiAihara/vault.git", true],
    ["ssh:// で port 付き", "ssh://git@github.com:22/TakashiAihara/vault", false],
    ["path の途中に github.com があるだけ", "https://evil.example/github.com/TakashiAihara/vault", false],
    ["path に https://github.com/... を埋めた形", "https://evil.example/https://github.com/TakashiAihara/vault", false],
    ["query に ssh 形を埋めた形", "https://evil.example?u=git@github.com:TakashiAihara/vault", false],
    ["ローカル path で ssh 形に見えるだけ", "/tmp/git@github.com:TakashiAihara/vault", false],
    ["vault-tools", "https://github.com/TakashiAihara/vault-tools.git", false],
    [".git.git (removesuffix は 1 回だけ)", "https://github.com/TakashiAihara/vault.git.git", false],
  ] as const) {
    test(`${label} → ${yes ? "足す" : "足さない"}`, async () => {
      const dir = mkgit(`repo-${label.length}-${origin.length}`, origin);
      newsid();
      const r = await hook(stop(sid, dir));
      const reason = reasonOf(r.stdout);
      expect(reason).toContain("[kaneo-attach]");
      expect(reason.includes("vault の作業なので")).toBe(yes);
      if (yes) expect(r.stdout).toBe(pyBlock(reason));
    });
  }

  test("git repo でない cwd なら足さない", async () => {
    mkdirSync(sb.path("notgit"));
    newsid();
    const r = await hook(stop(sid));
    expect(reasonOf(r.stdout)).not.toContain("vault の作業なので");
  });

  test("git が PATH に無くても押し戻す (vault の文は足さない)", async () => {
    const dir = mkgit("vault-nogit", "https://github.com/TakashiAihara/vault.git");
    // 偽の kaneo (sb.bin) と、それが使う cat、shell 版の起動に要る python3 だけの PATH
    const bin = sb.path("nogit");
    mkdirSync(bin);
    for (const t of ["cat", "python3"]) symlinkSync(join(sysbin(), t), join(bin, t));
    newsid();
    const r = await hook(stop(sid, dir), { PATH: `${sb.bin}:${bin}` });
    expect(r.stderr).toBe("");
    expect(reasonOf(r.stdout)).not.toContain("vault の作業なので");
  });
});

describe("prune", () => {
  test("100 日前の marker は消え、80 日前の marker は残る", async () => {
    mkdirSync(sd, { recursive: true });
    for (const [name, days] of [
      ["old-100", 100],
      ["new-80", 80],
    ] as const) {
      const p = join(sd, name);
      writeFileSync(p, "held");
      const t = Date.now() / 1000 - days * 86400;
      utimesSync(p, t, t);
    }
    newsid();
    await hook(stop(sid));
    expect(readdirSync(sd).sort()).toEqual(["new-80", sid].sort());
  });

  test("消すのは書いたときだけ (既に marker があるセッションの Stop は消さない)", async () => {
    newsid();
    mkdirSync(sd, { recursive: true });
    writeFileSync(join(sd, sid), "held");
    const old = join(sd, "old-100");
    writeFileSync(old, "held");
    const t = Date.now() / 1000 - 100 * 86400;
    utimesSync(old, t, t);
    await hook(stop(sid));
    expect(existsSync(old)).toBe(true);
  });
});
