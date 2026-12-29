// redact-pre-tool-use: 秘密がコマンドラインに乗ったまま実行されるのを止める (permissionDecision: deny)。
// claude-config の tests/redact-input.sh を外から叩く形に移したもの。
// redact-input.sh の 1 の対照 (Redactor().find_input_blocking を直に呼ぶ) は、「出力側が伏せる前は止めない」ことで代える
// (この値が入力側のパターンに当たるなら、伏せる前から止まる)。5 の対照 (対応表を直に読む) は、対応表のファイルに
// 値の sha256 が入っていることを見る。
// テストの秘密は実行時に組み立てる (行にそのまま書くと、このリポジトリの PreToolUse hook がテストを走らせるコマンドごと止める)。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { nested } from "../../lib/py-gate.ts";
import { run } from "../../lib/run.ts";
import { Sandbox } from "../../lib/sandbox.ts";
import { bunOnly, hookCommand } from "../../lib/targets.ts";

let sb: Sandbox;
beforeEach(() => {
  sb = new Sandbox();
});
afterEach(() => sb.dispose());

const SEC = `Xq7vN2pL${"m9wRt4zK"}`;
const AWS_KEY = `AK${"IA"}IOSFODNN7EXAMPLX`;
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const mapPath = () => sb.path("map.json");

const pre = (stdin: string | object, env: Record<string, string | undefined> = {}) =>
  run(sb, hookCommand(sb, "redact-pre-tool-use"), { stdin, env: { CLAUDE_PROJECT_DIR: "", CLAUDE_REDACT_MAP: mapPath(), ...env } });
const post = (stdout: string) =>
  run(sb, hookCommand(sb, "redact-post-tool-use"), {
    stdin: { session_id: "t", tool_name: "Bash", tool_response: { stdout, stderr: "", interrupted: false } },
    env: { CLAUDE_REDACT_MAP: mapPath() },
  });
const payloadIn = (command: string, tool = "Bash") => ({ session_id: "t", tool_name: tool, tool_input: { command } });

/** Python の json.dumps (ensure_ascii) の文字列 */
const pyStr = (s: string) => JSON.stringify(s).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
const reason = (hits: string[]) =>
  `秘密がコマンドラインに乗っています: ${hits.join(", ")}。実行するとコマンド全体が実行先に残ります (SSM session 履歴、` +
  "リモートの shell 履歴、サーバ側のログ)。一度出ると取り消せません。値を伏せて実行しても意味が無いので、この呼び出しは止めます。" +
  "inf-run で環境変数として渡し、コマンドには変数名だけを書いてください。";
const denyLine = (hits: string[]) =>
  `{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": ${pyStr(reason(hits))}}}\n`;
const isDeny = (stdout: string) => /"permissionDecision": *"deny"/.test(stdout);

describe("redact-pre-tool-use: 1. 指紋照合 (出力側が伏せた値が後でコマンドラインに出たら止める)", () => {
  test("伏せる前は止めず、出力側が伏せた後は止める", async () => {
    const cmd = `psql postgres://app:${SEC}@prod.internal/db`;
    const before = await pre(payloadIn(cmd));
    expect([before.exitCode, before.stdout, before.stderr]).toEqual([0, "", ""]);
    await post(`DB_PASSWORD=${SEC}`);
    const after = await pre(payloadIn(cmd));
    expect(after.exitCode).toBe(0);
    expect(after.stdout).toBe(denyLine(["<REDACTED:secret#1> (この会話で既に伏せた値)"]));
  });
});

describe("redact-pre-tool-use: 2. 形が確定したパターンは単体でも止める", () => {
  // payload 全体で 9998 段 (外側の object が 1 段)。Python 3.12 の json は 9997 段まで読み、この深さは RecursionError (3.14 は読む)。
  // Bun 版は版に依らず 9998 段まで読むので Bun 版だけ
  bunOnly("tool_input の外に 9998 段の入れ子があっても止める", async () => {
    const r = await pre(`{"tool_name":"Bash","tool_input":{"command":"aws s3 ls --profile ${AWS_KEY}"},"x":${nested(9997)}}`);
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, denyLine(["aws-access-key-id (secret)"]), ""]);
  });
  bunOnly("9998 段の object の一番深い所にある秘密でも止める", async () => {
    const input = `${'{"a":'.repeat(9997)}"aws s3 ls --profile ${AWS_KEY}"${"}".repeat(9997)}`;
    const r = await pre(`{"tool_name":"Bash","tool_input":${input}}`);
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, denyLine(["aws-access-key-id (secret)"]), ""]);
  });

  test.each([
    ["aws key", `aws s3 ls --profile ${AWS_KEY}`, ["aws-access-key-id (secret)"]],
    ["jwt", 'curl -H "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop" x', ["jwt (secret)"]],
  ])("%s", async (_name, cmd, hits) => {
    const r = await pre(payloadIn(cmd));
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, denyLine(hits), ""]);
  });

  test("list の 2 つ目以降にだけ秘密があっても止める", async () => {
    const r = await pre({ tool_name: "Bash", tool_input: { args: ["ls", "-l", `aws s3 ls --profile ${AWS_KEY}`] } });
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, denyLine(["aws-access-key-id (secret)"]), ""]);
  });

  test("ローカルのツール (Edit) でも、形が確定したパターンは止める", async () => {
    const r = await pre({ session_id: "t", tool_name: "Edit", tool_input: { file_path: "/tmp/a", new_string: `k = "${AWS_KEY}"` } });
    expect(r.stdout).toBe(denyLine(["aws-access-key-id (secret)"]));
  });

  test("理由は重複を除いて並べる (sorted(set(...)))", async () => {
    await post(`DB_PASSWORD=${SEC}`);
    const r = await pre({
      session_id: "t",
      tool_name: "WebFetch",
      tool_input: { url: `https://x.test/?k=${SEC}`, prompt: `${AWS_KEY} ${SEC}`, more: [{ deep: AWS_KEY }] },
    });
    expect(r.stdout).toBe(denyLine(["<REDACTED:secret#1> (この会話で既に伏せた値)", "aws-access-key-id (secret)"]));
  });
});

describe("redact-pre-tool-use: 3. 通常の作業は止めない", () => {
  test.each([
    ["compose up", "docker compose up -d"],
    ["writing a template", "echo DB_PASSWORD=changeme >> .env.example"],
    ["the word password in prose", 'git commit -m "add password reset flow"'],
    ["url without a password", "psql postgres://app@prod.internal/db"],
    ["profile name", "export AWS_PROFILE=example-dev"],
  ])("%s", async (_name, cmd) => {
    const r = await pre(payloadIn(cmd));
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", ""]);
  });
});

describe("redact-pre-tool-use: 4. 壊れた入力で落ちない", () => {
  test.each([
    ["空の object", "{}"],
    ["tool_input が null", '{"tool_input":null}'],
    ["command が null", '{"tool_input":{"command":null}}'],
    ["tool_input が空の dict", '{"tool_input":{}}'],
  ])("%s は exit 0", async (_name, stdin) => {
    const r = await pre(stdin);
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", ""]);
  });

  describe.each([
    ["空", ""],
    ["JSON でない", "not json"],
    ["4301 桁の整数", `{"tool_name":"Bash","tool_input":{"command":"ls"},"n":${"1".repeat(4301)}}`],
    ["深すぎる入れ子", `{"tool_name":"Bash","tool_input":{"command":"ls"},"x":${nested(50_000)}}`],
  ])("読めない payload (%s)", (_name, stdin) => {
    test("照合せずに exit 0、stdout は空", async () => {
      const r = await pre(stdin);
      expect([r.exitCode, r.stdout]).toEqual([0, ""]);
    });

    // Python 版は黙る
    bunOnly("通したことを stderr に 1 行出す", async () => {
      expect((await pre(stdin)).stderr).toBe("redact-pre-tool-use: cannot read the payload; not checked\n");
    });
  });

  test("payload が dict でなければ Python と同じく try の外で落ちる (exit 1、最後の行が AttributeError)", async () => {
    const r = await pre('"str"');
    expect(r.exitCode).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr.trimEnd().split("\n").at(-1)).toBe("AttributeError: 'str' object has no attribute 'get'");
  });

  test("tool_name が list なら set の照合で TypeError (exit 1)", async () => {
    const r = await pre({ tool_name: ["Bash"], tool_input: { command: "ls" } });
    expect(r.exitCode).toBe(1);
    expect(r.stderr.trimEnd().split("\n").at(-1)).toBe("TypeError: unhashable type: 'list'");
  });

  test("tool_input が文字列でも、その文字列を見る", async () => {
    const r = await pre({ tool_name: "Bash", tool_input: `aws s3 ls ${AWS_KEY}` });
    expect(r.stdout).toBe(denyLine(["aws-access-key-id (secret)"]));
  });

  test("規則のファイルが読めなければ通して、理由を stderr に出す", async () => {
    const missing = sb.path("no", "rules.json");
    const r = await pre(payloadIn(`aws s3 ls ${AWS_KEY}`), { CLAUDE_REDACT_RULES: missing });
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", `redact-pre-tool-use: [Errno 2] No such file or directory: '${missing}'\n`]);
  });

  test("対応表が dict でなく、照合する候補があれば exit 1 (is_known の AttributeError は try の外)", async () => {
    writeFileSync(mapPath(), "[]");
    const r = await pre(payloadIn(`ssh box echo ${SEC}`));
    expect(r.exitCode).toBe(1);
    expect(r.stderr.trimEnd().split("\n").at(-1)).toBe("AttributeError: 'list' object has no attribute 'get'");
  });

  test("対応表が dict でなくても、照合しないローカルのコマンドは通す", async () => {
    writeFileSync(mapPath(), "[]");
    const r = await pre(payloadIn(`echo ${SEC}`));
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", ""]);
  });

  test("対応表の値が文字列でなくても真なら、その str() を理由に出す", async () => {
    writeFileSync(mapPath(), `{"${sha(SEC)}": 5, "${sha(`${SEC}x`)}": 0}`);
    const r = await pre(payloadIn(`ssh box echo ${SEC} ${SEC}x`));
    expect(r.stdout).toBe(denyLine(["5 (この会話で既に伏せた値)"]));
  });

  test("候補に片割れの surrogate があれば、指紋を取る所で exit 1 (UnicodeEncodeError)", async () => {
    const r = await pre(`{"tool_name": "Bash", "tool_input": {"command": "ssh h echo abcdefg\\ud800h"}}`);
    expect(r.exitCode).toBe(1);
    expect(r.stderr.trimEnd().split("\n").at(-1)).toBe(
      "UnicodeEncodeError: 'utf-8' codec can't encode character '\\ud800' in position 7: surrogates not allowed",
    );
  });

  // 落ちる文言の位置で、最初にどの文字列を見たかが分かる
  test("片割れの surrogate が複数あれば、dict の値と list の要素を書かれた順に辿って最初のもので落ちる", async () => {
    const r = await pre(`{"tool_name": "X", "tool_input": {"p": [{"q": "abcdefg\\ud800h"}, "\\udc00abcdefgh"], "r": "ab\\ud800cdefgh"}}`);
    expect(r.exitCode).toBe(1);
    expect(r.stderr.trimEnd().split("\n").at(-1)).toBe(
      "UnicodeEncodeError: 'utf-8' codec can't encode character '\\ud800' in position 7: surrogates not allowed",
    );
  });
});

describe("redact-pre-tool-use: 5. 指紋は値が機械の外に出るときだけ照合する", () => {
  beforeEach(async () => {
    await post(`DB_PASSWORD=${SEC}`);
  });

  test("対照: 値は対応表に入っている", () => {
    expect(Object.keys(JSON.parse(readFileSync(mapPath(), "utf8")))).toContain(sha(SEC));
  });

  test.each([
    ["writing a local file", `cat > /tmp/a.ts <<'TS'\nconst t = '${SEC}'\nTS`, "Bash"],
    ["curl to 127.0.0.1", `curl -s 'http://127.0.0.1:4304/?token=${SEC}'`, "Bash"],
    ["curl to the LAN", `curl -s 'http://192.168.1.10:8080/?token=${SEC}'`, "Bash"],
    ["curl to a variable port", `P=4304; curl -s "http://127.0.0.1:$P/?token=${SEC}"`, "Bash"],
    ["a file edit", `const t = '${SEC}'`, "Edit"],
    ["curl to localhost with user", `curl -s 'http://u:p@localhost:8080/?token=${SEC}'`, "Bash"],
    ["curl to 10.x and 172.16.x", `curl http://10.1.2.3/ http://172.16.0.1:9/?t=${SEC}`, "Bash"],
    ["curl to ::1", `curl 'http://[::1]:80/?t=${SEC}'`, "Bash"],
  ])("通す: %s", async (_name, cmd, tool) => {
    const r = await pre(payloadIn(cmd, tool));
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", ""]);
  });

  test.each([
    ["ssh", `ssh box psql -U app -c 'select 1'  # ${SEC}`, "Bash"],
    ["aws ssm start-session", `aws ssm start-session --target i-01 --parameters 'x=${SEC}'`, "Bash"],
    ["curl to a remote host", `curl -s 'https://api.stripe.test/v1/x?key=${SEC}'`, "Bash"],
    ["kubectl exec", `kubectl exec pod -- env X=${SEC}`, "Bash"],
    ["docker -H", `docker -H tcp://h run x ${SEC}`, "Bash"],
    ["a remote URL anywhere in the input", `echo ${SEC} && curl https://example.org/`, "Bash"],
    ["a tool that is not local (WebFetch)", `fetch ${SEC}`, "WebFetch"],
    ["tool_name が空なら local ではない", `x ${SEC}`, ""],
    ["Unicode の空白で区切っても候補になる", `ssh h echo\u3000${SEC}`, "Bash"],
  ])("止める: %s", async (_name, cmd, tool) => {
    const r = await pre(payloadIn(cmd, tool));
    expect(isDeny(r.stdout)).toBe(true);
  });

  test("値の前後の引用符や = : @ / を落として照合する", async () => {
    const r = await pre(payloadIn(`ssh h "--x='${SEC}'"`));
    expect(isDeny(r.stdout)).toBe(true);
  });
});
