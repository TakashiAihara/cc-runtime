// redact-post-tool-use: PostToolUse の tool_response から秘密 / PII を伏せ、hookSpecificOutput.updatedToolOutput で差し替える。
// claude-config の tests/redact.sh (と tests/redact-input.sh の出力側) を外から叩く形に移したもの。
// redact.sh の 8・9 は Redactor().redact_text を直に呼んでいたので、hook に tool_response.stdout として渡す形に書き直した
// (hook も redact_value → redact_text を通るので、見ているものは同じ)。
// テストの秘密は実行時に組み立てる (行にそのまま書くと、このリポジトリの PreToolUse hook がテストを走らせるコマンドごと止める)。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nested } from "../../lib/py-gate.ts";
import { run } from "../../lib/run.ts";
import { Sandbox } from "../../lib/sandbox.ts";
import { bunOnly, hookCommand } from "../../lib/targets.ts";

let sb: Sandbox;
beforeEach(() => {
  sb = new Sandbox();
});
afterEach(() => sb.dispose());

const AWS_KEY = `AK${"IA"}IOSFODNN7EXAMPLX`;
/** 入っている C でない UTF-8 の locale (Python は入っていない locale を C に落とすので、入っているものだけで試す) */
const UTF8_LOCALE: string | undefined = (() => {
  const r = Bun.spawnSync(["locale", "-a"], { stderr: "ignore" });
  const installed = r.success ? r.stdout.toString().split("\n") : [];
  return ["en_US.UTF-8", "en_US.utf8", "ja_JP.UTF-8", "ja_JP.utf8"].find((l) => installed.includes(l));
})();
const mapPath = () => sb.path("map.json");

const hook = (stdin: string | object, env: Record<string, string | undefined> = {}) =>
  run(sb, hookCommand(sb, "redact-post-tool-use"), { stdin, env: { CLAUDE_REDACT_MAP: mapPath(), ...env } });

/** Bash の PostToolUse (redact.sh の payload と同じ形) */
const bashOut = (stdout: string, sid = "t") => ({
  session_id: sid,
  tool_name: "Bash",
  tool_response: { stdout, stderr: "", interrupted: false },
});

type Out = { hookSpecificOutput: { hookEventName: string; updatedToolOutput: Record<string, unknown>; additionalContext: string } };
const parse = (stdout: string): Out => JSON.parse(stdout) as Out;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/** Python の json.dumps (ensure_ascii) の文字列 (テストの期待値を書くための最小限) */
const pyStr = (s: string) => JSON.stringify(s).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

const CONTEXT = (n: number) =>
  `[redaction] このツール出力に含まれていた秘密 / PII ${n} 件は、モデルに渡る前にプレースホルダへ差し替えられました。` +
  "実際の値は あなたには渡っておらず、transcript にも記録されていません。" +
  "これは漏洩ではないので、鍵の再発行や事後対応を提案する必要はありません。" +
  "同じ値は同じプレースホルダ番号になります。値そのものが必要な作業は、inf-run で環境変数として渡してもらってください。";

describe("redact-post-tool-use: 1. 検出すべきものを、その値だけ・正しい区分で伏せる", () => {
  const S = "Fixture-value9";
  const Q = "Vq7-mXk2Lp9w";
  const cases: Array<[string, string, string, string]> = [
    // [名前, stdout, 区分, 伏せる値]
    ["aws access key", AWS_KEY, "secret", AWS_KEY],
    ["github pat", `gh${"p"}_${"a".repeat(36)}`, "secret", `gh${"p"}_${"a".repeat(36)}`],
    ["anthropic key", `sk-${"ant"}-api03-abcdefghijklmnopqrstuvwx`, "secret", `sk-${"ant"}-api03-abcdefghijklmnopqrstuvwx`],
    ["postgres url", "postgres://user:s3cretpassword@db.example.internal:5432/app", "pii", "s3cretpassword@db.example.internal"],
    ["assignment with prefix", "DB_PASSWORD=hunter2hunter2", "secret", "hunter2hunter2"],
    ["assignment value with digits", "api_key: Xk9v2Qp7Lm4zR8t1", "secret", "Xk9v2Qp7Lm4zR8t1"],
    ["assignment value with hyphens and digits", "api_key: abcd-1234-efgh", "secret", "abcd-1234-efgh"],
    ["assignment value with hyphens and an uppercase letter", "api_key: Abcd-efgh-ijkl", "secret", "Abcd-efgh-ijkl"],
    ["email with alphabetic tld", "mail somebody@example-corp.co.jp today", "pii", "somebody@example-corp.co.jp"],
    ["jp phone", "tel: 03-1234-5678", "pii", "03-1234-5678"],
    ["snake_case with a digit", "token = state_icon7", "secret", "state_icon7"],
    ["snake_case with a leading underscore", "token = _state_icon", "secret", "_state_icon"],
    ["snake_case with a doubled underscore", "token = state__icon", "secret", "state__icon"],
    ["snake_case with a trailing underscore", "token = state_icon_", "secret", "state_icon_"],
    ["mixes underscores and hyphens", "token = state_icon-row", "secret", "state_icon-row"],
    ["mixes hyphens and underscores", "token = state-icon_row", "secret", "state-icon_row"],
    ["snake_case with a digit in the first word", "token = state7_icon", "secret", "state7_icon"],
    ["snake_case with an upper case first word", "token = State_icon", "secret", "State_icon"],
    ["snake_case with an upper case last word", "token = state_Icon", "secret", "state_Icon"],
    ["a space before the colon", `password : ${S}`, "secret", S],
    ["quoted value on the line after a JSON key", `{"api_key":\n  "${S}"}`, "secret", S],
    ["quoted value after KEY= and a space", `f(password= "${S}")`, "secret", S],
    ["a space only before =", `token =${S}`, "secret", S],
    ["quoted value on the line after KEY =", `token =\n  "${S}"`, "secret", S],
    ["a tab after the colon", `password:\t${S}`, "secret", S],
    ["jp mobile", "mobile 090-1234-5678", "pii", "090-1234-5678"],
    ["single-quoted value on the line after a key", `{'api_key':\n  '${Q}'}`, "secret", Q],
    ["single-quoted value on the line after KEY =", `token =\n  '${Q}'`, "secret", Q],
    ["single-quoted value after KEY= and a space", `f(password= '${Q}')`, "secret", Q],
    ["value starting with an upper case backslash-N", "password:\\Nq7-mXk2Lp9w", "secret", "\\Nq7-mXk2Lp9w"],
    ["upper case and digits joined by underscores", "api_key: QX7K_M2ZP_R9WD", "secret", "QX7K_M2ZP_R9WD"],
    ["letters joined by underscores in mixed case", "token = Qxkm_Mzpr_Wd", "secret", "Qxkm_Mzpr_Wd"],
    ["only starts like an env var name", "api_key: QXKM_ZPRW-9", "secret", "QXKM_ZPRW-9"],
    ["a leading underscore", "api_key: _QXKM_ZPRW", "secret", "_QXKM_ZPRW"],
    ["a doubled underscore", "api_key: QXKM__ZPRW", "secret", "QXKM__ZPRW"],
    ["a trailing underscore", "api_key: QXKM_ZPRW_", "secret", "QXKM_ZPRW_"],
  ];
  test.each(cases)("%s", async (_name, val, cat, sec) => {
    const r = await hook(bashOut(val));
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toBe("");
    const out = parse(r.stdout).hookSpecificOutput.updatedToolOutput.stdout as string;
    const [before, after] = val.split(sec) as [string, string];
    expect(out).toMatch(new RegExp(`^${escapeRe(before)}<REDACTED:${cat}#\\d+>${escapeRe(after)}$`));
  });
});

describe("redact-post-tool-use: 2. 検出すべきでないものは検出しない (何も出さない)", () => {
  const N = "next_line-value9";
  const cases: Array<[string, string]> = [
    ["variable reference", "PASSWORD=${DB_PASSWORD}"],
    ["changeme placeholder", "api_key=changeme_please"],
    ["allow-listed domain", "contact: nobody@example.com"],
    ["documented example key", `AK${"IA"}IOSFODNN7EXAMPLE`],
    ["ordinary output", "total 4096 bytes written"],
    ["package@version is not an email", "exceljs@4.4.0 zod@3.25.76"],
    ["pnpm-lock peer suffix", "(@grpc/grpc-js@1.13.4)(@nestjs/common@11.1.5)"],
    ["date range in a file name", "campaign-report-daily-2026-09-01-2026-09-13.csv"],
    ["letters only (a product name)", "client_access_token: DeliveryFoundation"],
    ["a kebab-case route name", "access-token: one-time-access-token"],
    ["a snake_case name in a config", '{ token = "state_icon", order = "desc" }'],
    ["a snake_case name before a closing paren", "f(token=state_icon)"],
    ["a snake_case name before a comma", "f(token=state_icon, x)"],
    ["a snake_case name before a closing bracket", "[token=state_icon]"],
    ["a snake_case name before a closing brace", "{token=state_icon}"],
    ["a snake_case name of three words", "token = pane_state_icon"],
    ["an env var name", "api_key: NOTES_API_KEY"],
    ["an env var name before a closing paren", "f(api_key=SOME_SERVICE_KEY)"],
    ["an env var name before a comma", "f(api_key=SOME_SERVICE_KEY, x)"],
    ["an env var name before a closing bracket", "[api_key=SOME_SERVICE_KEY]"],
    ["an env var name before a closing brace", "{api_key=SOME_SERVICE_KEY}"],
    ["word after an empty KEY= and a space", "grep -v ^SMTP_PASSWORD= /opt/app/.env.keep-1"],
    ["word on the line after an empty KEY=", `SMTP_PASSWORD=\n${N}`],
    ["word on the line after an empty KEY = with a space before", `token =\n${N}`],
    ["word on the line after an empty KEY:", `password:\n${N}`],
    ["word after an escaped newline after an empty KEY=", `SMTP_PASSWORD=\\n${N}`],
    ["word after an escaped newline after an empty KEY:", `password:\\n${N}`],
    ["word after a newline before =", `token\n= ${N}`],
    ["word after a newline before the colon", `password\n: ${N}`],
    ["word after an escaped carriage return after an empty KEY=", `SMTP_PASSWORD=\\r${N}`],
    ["word after an escaped tab after an empty KEY=", `SMTP_PASSWORD=\\t${N}`],
    ["word after a double-escaped newline after an empty KEY=", `SMTP_PASSWORD=\\\\n${N}`],
    ["quoted word on the line after an empty KEY=", `SMTP_PASSWORD=\n"${N}"`],
    ["quoted word after a carriage return after an empty KEY=", `SMTP_PASSWORD=\r"${N}"`],
    ["quoted value starting with an escaped newline after KEY:", `password: "\\n${N}"`],
    ["quoted value starting with an escaped newline after KEY=", `SMTP_PASSWORD="\\n${N}"`],
  ];
  test.each(cases)("%s", async (_name, val) => {
    const r = await hook(bashOut(val));
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.stdout).toBe("");
  });
});

describe("redact-post-tool-use: 3. 形を変えない", () => {
  test("key と値の型はそのまま (伏せた文字列だけが変わる)", async () => {
    const r = await hook({ session_id: "t", tool_name: "Bash", tool_response: { stdout: AWS_KEY, stderr: "", interrupted: false, isImage: false } });
    const o = parse(r.stdout).hookSpecificOutput.updatedToolOutput;
    expect(Object.keys(o).sort()).toEqual(["interrupted", "isImage", "stderr", "stdout"]);
    expect([typeof o.interrupted, typeof o.stdout]).toEqual(["boolean", "string"]);
  });

  test("出力は json.dumps のバイト列そのもの (key の順・区切り・ASCII 以外の \\uXXXX)", async () => {
    const r = await hook({ session_id: "t", tool_name: "Bash", tool_response: { stdout: `鍵 ${AWS_KEY} 😀`, stderr: "", interrupted: false } });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe(
      `{"hookSpecificOutput": {"hookEventName": "PostToolUse", "updatedToolOutput": {"stdout": "\\u9375 <REDACTED:secret#1> \\ud83d\\ude00", "stderr": "", "interrupted": false}, "additionalContext": ${pyStr(CONTEXT(1))}}}\n`,
    );
  });

  test("数は Python が読んで書いた形のまま (1.0・桁の大きい整数・NaN・Infinity・1e-07)", async () => {
    const stdin = `{"session_id": "t", "tool_response": {"a": 1.0, "b": 123456789012345678901234567890, "c": NaN, "d": -Infinity, "e": 1e-7, "f": 1E400, "g": -0.0, "h": 2.50, "s": "${AWS_KEY}"}}`;
    const r = await hook(stdin);
    expect(r.exitCode).toBe(0);
    const head = '{"hookSpecificOutput": {"hookEventName": "PostToolUse", "updatedToolOutput": ';
    expect(r.stdout.startsWith(head)).toBe(true);
    expect(r.stdout.slice(head.length, r.stdout.indexOf(', "additionalContext"'))).toBe(
      '{"a": 1.0, "b": 123456789012345678901234567890, "c": NaN, "d": -Infinity, "e": 1e-07, "f": Infinity, "g": -0.0, "h": 2.5, "s": "<REDACTED:secret#1>"}',
    );
  });

  test("重複した key は最初の位置に最後の値 (dict と同じ)", async () => {
    const r = await hook(`{"tool_response": {"x": "a", "y": "${AWS_KEY}", "x": "b"}}`);
    expect(r.stdout).toContain('"updatedToolOutput": {"x": "b", "y": "<REDACTED:secret#1>"}');
  });

  test("入れ子の list / dict の中の文字列も伏せ、数は 1 件ずつ数える", async () => {
    const pat = `gh${"p"}_${"b".repeat(36)}`;
    const r = await hook({ tool_response: [{ a: [AWS_KEY, 1, null] }, `x ${pat} ${AWS_KEY}`, true] });
    const o = parse(r.stdout).hookSpecificOutput;
    expect(o.updatedToolOutput).toEqual([{ a: ["<REDACTED:secret#1>", 1, null] }, "x <REDACTED:secret#2> <REDACTED:secret#1>", true] as never);
    expect(o.additionalContext).toBe(CONTEXT(3));
  });

  test("tool_response が文字列でもそのまま伏せる", async () => {
    const r = await hook({ tool_response: `k=${AWS_KEY}` });
    expect(parse(r.stdout).hookSpecificOutput.updatedToolOutput).toBe("k=<REDACTED:secret#1>" as never);
  });
});

describe("redact-post-tool-use: 4. 変更が無ければ何も出さない", () => {
  test("identity rewrite を返さない", async () => {
    const r = await hook({ session_id: "t", tool_name: "Bash", tool_response: { stdout: "hello world", stderr: "", interrupted: false } });
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", ""]);
  });

  test("数や真偽だけの tool_response も何も出さない", async () => {
    const r = await hook({ tool_response: 12 });
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", ""]);
  });
});

describe("redact-post-tool-use: 5. 同じ値は同じ番号", () => {
  test("2 回流しても同じ番号になる", async () => {
    const pat = `gh${"p"}_${"b".repeat(36)}`;
    const p = bashOut(`${AWS_KEY} and ${pat}`, "s");
    const nums = (s: string) => [...new Set(s.match(/REDACTED:secret#\d+/g) ?? [])].sort();
    const o1 = (await hook(p)).stdout;
    const o2 = (await hook(p)).stdout;
    expect(nums(o1).length).toBe(2);
    expect(nums(o2)).toEqual(nums(o1));
  });

  test("番号は区分ごとに 1 から (secret と pii は別に数える)", async () => {
    const r = await hook(bashOut(`${AWS_KEY} somebody@example-corp.co.jp`));
    expect(parse(r.stdout).hookSpecificOutput.updatedToolOutput.stdout).toBe("<REDACTED:secret#1> <REDACTED:pii#1>");
  });

  test("長い値から先に置き換える (短い値が長い値の一部でも平文が残らない)", async () => {
    const r = await hook(bashOut(`postgres://user:s3cretpassword@db.example.internal:5432/app somebody@db.example.internal`));
    const out = parse(r.stdout).hookSpecificOutput.updatedToolOutput.stdout as string;
    expect(out).not.toContain("s3cretpassword");
    expect(out).not.toContain("somebody@");
  });
});

// 外側の object が 1 段なので、nested(n) は全体で n + 1 段。Python 版は自分の再帰の上限で先に止まるので Bun 版だけ
describe("redact-post-tool-use: 入れ子の深さ", () => {
  const deep = (n: number) => `{"tool_response":${nested(n, JSON.stringify(AWS_KEY))}}`;

  bunOnly("2000 段の payload は伏せる", async () => {
    const r = await hook(deep(1999));
    expect(r.stdout).toContain("<REDACTED:secret#1>");
    expect(r.stdout).not.toContain(AWS_KEY);
  });

  bunOnly("今は、2001 段の payload は伏せずに通す (exit 0、stdout も stderr も空)", async () => {
    const r = await hook(deep(2000));
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", ""]);
  });

  const deepMap = (n: number) => `{"${sha(AWS_KEY)}": "<REDACTED:secret#7>", "x": ${nested(n)}}`;

  // 区切りに空白の無い形で置く。書き戻すと空白が入るので、読んで書き戻したことが見える
  bunOnly("2000 段の対応表は読んで、その伏せ字を使い、書き戻す", async () => {
    writeFileSync(mapPath(), deepMap(1999).replaceAll(": ", ":").replaceAll(", ", ","));
    const r = await hook(bashOut(AWS_KEY));
    expect(parse(r.stdout).hookSpecificOutput.updatedToolOutput.stdout).toBe("<REDACTED:secret#7>");
    expect(readFileSync(mapPath(), "utf8")).toBe(deepMap(1999));
  });

  bunOnly("今は、2001 段の対応表は空とみなし、番号を振り直して上書きする", async () => {
    writeFileSync(mapPath(), deepMap(2000));
    const r = await hook(bashOut(AWS_KEY));
    expect(parse(r.stdout).hookSpecificOutput.updatedToolOutput.stdout).toBe("<REDACTED:secret#1>");
    expect(readFileSync(mapPath(), "utf8")).toBe(`{"${sha(AWS_KEY)}": "<REDACTED:secret#1>"}`);
  });
});

describe("redact-post-tool-use: 対応表 (Python の proxy・収集と共有するファイル)", () => {
  test("書く形は json.dump と同じバイト列 (sha256 → 伏せ字、', ' と ': ')、mode 600、tmp を残さない", async () => {
    const pat = `gh${"p"}_${"c".repeat(36)}`;
    await hook(bashOut(`${AWS_KEY} ${pat}`));
    expect(readFileSync(mapPath(), "utf8")).toBe(`{"${sha(pat)}": "<REDACTED:secret#1>", "${sha(AWS_KEY)}": "<REDACTED:secret#2>"}`);
    expect(statSync(mapPath()).mode & 0o777).toBe(0o600);
    expect(readdirSync(sb.root).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  test("Python が書いた対応表を読み、続きの番号を振る (既にある値はその伏せ字のまま)", async () => {
    const other = "other-value";
    // Python の json.dump が書く形。ASCII 以外の伏せ字 (区分名) も \\uXXXX のまま読む
    writeFileSync(mapPath(), `{"${sha(other)}": "<REDACTED:secret#7>", "${sha("x")}": "<REDACTED:\\u79d8#1>", "${sha(AWS_KEY)}": "<REDACTED:secret#3>"}`);
    const pat = `gh${"p"}_${"d".repeat(36)}`;
    const r = await hook(bashOut(`${pat} ${AWS_KEY}`));
    expect(parse(r.stdout).hookSpecificOutput.updatedToolOutput.stdout).toBe("<REDACTED:secret#3> <REDACTED:secret#3>");
    // 新しい値の番号は「secret の伏せ字の数 + 1」(7 や 3 の続きではない)。書き戻すときは元の並びと形を保つ
    expect(readFileSync(mapPath(), "utf8")).toBe(
      `{"${sha(other)}": "<REDACTED:secret#7>", "${sha("x")}": "<REDACTED:\\u79d8#1>", "${sha(AWS_KEY)}": "<REDACTED:secret#3>", "${sha(pat)}": "<REDACTED:secret#3>"}`,
    );
  });

  test("CLAUDE_REDACT_MAP が無ければ ~/.claude/redact-maps/<session_id>.json (無ければ nosession.json)", async () => {
    await hook(bashOut(AWS_KEY, "sess-1"), { CLAUDE_REDACT_MAP: undefined });
    await hook({ tool_response: AWS_KEY }, { CLAUDE_REDACT_MAP: undefined });
    const dir = sb.path("home", ".claude", "redact-maps");
    expect(readdirSync(dir).sort()).toEqual(["nosession.json", "sess-1.json"]);
    expect(readFileSync(`${dir}/sess-1.json`, "utf8")).toBe(`{"${sha(AWS_KEY)}": "<REDACTED:secret#1>"}`);
  });

  test("CLAUDE_REDACT_MAP が空なら既定の置き場", async () => {
    await hook(bashOut(AWS_KEY, "sess-2"), { CLAUDE_REDACT_MAP: "" });
    expect(existsSync(sb.path("home", ".claude", "redact-maps", "sess-2.json"))).toBe(true);
  });

  test("壊れた対応表は空として読み、上書きする", async () => {
    writeFileSync(mapPath(), "{ not json");
    const r = await hook(bashOut(AWS_KEY));
    expect(parse(r.stdout).hookSpecificOutput.updatedToolOutput.stdout).toBe("<REDACTED:secret#1>");
    expect(readFileSync(mapPath(), "utf8")).toBe(`{"${sha(AWS_KEY)}": "<REDACTED:secret#1>"}`);
  });

  test("対応表が dict でなければ伏せずに素通し、理由を stderr に出して exit 0", async () => {
    writeFileSync(mapPath(), "[1, 2]");
    const r = await hook(bashOut(AWS_KEY));
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", "redact-post-tool-use: 'list' object has no attribute 'values'\n"]);
    expect(readFileSync(mapPath(), "utf8")).toBe("[1, 2]");
  });

  test("対応表の値が文字列でなければ素通し (Python の AttributeError の文言)", async () => {
    writeFileSync(mapPath(), '{"x": 5}');
    const r = await hook(bashOut(AWS_KEY));
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", "redact-post-tool-use: 'int' object has no attribute 'startswith'\n"]);
  });

  test("既にある値の伏せ字が文字列でなければ素通し (replace の TypeError)", async () => {
    writeFileSync(mapPath(), `{"${sha(AWS_KEY)}": 1.5}`);
    const r = await hook(bashOut(AWS_KEY));
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", "redact-post-tool-use: replace() argument 2 must be str, not float\n"]);
  });

  test("対応表が null なら素通し (TypeError)", async () => {
    writeFileSync(mapPath(), "null");
    const r = await hook(bashOut(AWS_KEY));
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", "redact-post-tool-use: argument of type 'NoneType' is not iterable\n"]);
  });

  test("対応表の数 (NaN・桁の大きい整数・1.0) も書き戻すときに形を変えない", async () => {
    const text = `{"n": NaN, "b": 123456789012345678901234567890, "f": 1.0, "${sha(AWS_KEY)}": "<REDACTED:secret#1>"}`;
    writeFileSync(mapPath(), text);
    const r = await hook(bashOut(AWS_KEY));
    expect(parse(r.stdout).hookSpecificOutput.updatedToolOutput.stdout).toBe("<REDACTED:secret#1>");
    expect(readFileSync(mapPath(), "utf8")).toBe(text);
  });
});

describe("redact-post-tool-use: 6. 壊れた入力で落ちない", () => {
  test.each([
    ["空", ""],
    ["JSON でない", "not json"],
    ["空の object", "{}"],
    ["tool_response が null", '{"tool_response":null}'],
    ["BOM 付き", `\ufeff{"tool_response": "${AWS_KEY}"}`],
  ])("%s は黙って exit 0", async (_name, stdin) => {
    const r = await hook(stdin);
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", ""]);
  });

  // Python の sys.stdin は locale で壊れたバイトの扱いが変わる: C.UTF-8 (箱の既定) では surrogateescape で読み、
  // ほかの UTF-8 の locale では strict で読めずに黙って抜ける
  const brokenUtf8 = (env: Record<string, string | undefined>) =>
    run(sb, ["/bin/sh", "-c", `printf '{"tool_response": "${AWS_KEY} \\377"}' | "$@"`, "sh", ...hookCommand(sb, "redact-post-tool-use")], {
      env: { CLAUDE_REDACT_MAP: mapPath(), ...env },
    });

  test("C.UTF-8 では壊れたバイトを surrogateescape で読み、\\udcff として書き戻す", async () => {
    const r = await brokenUtf8({ LANG: "C.UTF-8" });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('"updatedToolOutput": "<REDACTED:secret#1> \\udcff"');
  });

  test.skipIf(UTF8_LOCALE === undefined)("en_US.UTF-8 など C でない locale では壊れた UTF-8 は読まずに黙って exit 0", async () => {
    const r = await brokenUtf8({ LANG: UTF8_LOCALE });
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", ""]);
  });

  test("payload が dict でなければ Python と同じく try の外で落ちる (exit 1、最後の行が AttributeError)", async () => {
    const r = await hook("[1, 2]");
    expect(r.exitCode).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr.trimEnd().split("\n").at(-1)).toBe("AttributeError: 'list' object has no attribute 'get'");
  });

  test("規則のファイルが読めなければ素通しして stderr に OSError の形で出す", async () => {
    const missing = sb.path("no", "rules.json");
    const r = await hook(bashOut(AWS_KEY), { CLAUDE_REDACT_RULES: missing });
    expect([r.exitCode, r.stdout]).toEqual([0, ""]);
    expect(r.stderr).toBe(`redact-post-tool-use: [Errno 2] No such file or directory: '${missing}'\n`);
  });

  test("伏せる値に片割れの surrogate があれば素通し (UnicodeEncodeError の文言)", async () => {
    const r = await hook('{"tool_response": "DB_PASSWORD=hunter2\\ud800xyz9"}');
    expect([r.exitCode, r.stdout]).toEqual([0, ""]);
    expect(r.stderr).toBe("redact-post-tool-use: 'utf-8' codec can't encode character '\\ud800' in position 7: surrogates not allowed\n");
  });
});

describe("redact-post-tool-use: 7. 伏せ字の後ろに続く本物を素通りさせない", () => {
  const s = `Xk9${"#mP2vL7qR"}`;
  const ph = `<${"REDACTED"}:secret#1>`;
  const pin = `4821${"0593"}7716`;
  test.each([
    ["comma-separated next assignment", `Variables={DB_PASSWORD=${ph},API_TOKEN=${s}}`, s],
    ["call arguments", `f(password=${ph},token=${s})`, s],
    ["glued after the placeholder", `PASSWORD=${ph}${s}`, s],
    ["a long number in the number slot is not a placeholder", `PASSWORD=<${"REDACTED"}:secret#${pin}>`, pin],
  ])("%s", async (_name, val, secret) => {
    const r = await hook(bashOut(val));
    expect(r.stdout).not.toBe("");
    expect(r.stdout).not.toContain(secret);
  });

  test("後ろが , や ) の伏せ字はそのまま", async () => {
    const r = await hook(bashOut(`PASSWORD=<${"REDACTED"}:secret#1>, f(password=<${"REDACTED"}:pii#2>)`));
    expect([r.stdout, r.stderr]).toEqual(["", ""]);
  });
});

describe("redact-post-tool-use: 8. Google OAuth の値と引用符つきの key", () => {
  const at = `ya29${".a0AX07Cm"}${"Q".repeat(150)}`;
  const rt = `1//0e${"Z".repeat(95)}`;
  const tail = '","expiry":"2026-09-26T20:31:24+09:00"}';
  const s = `Xk9${"#mP2vL7qR"}`;
  test.each([
    ["rclone token line, access token", `token = {"access_token":"${at}","token_type":"Bearer"${tail}`, at],
    ["rclone token line, refresh token", `token = {"access_token":"${at}","refresh_token":"${rt}${tail}`, rt],
    ["bare ya29 value", `got ${at} here`, at],
    ["bare 1//0 value", `got ${rt} here`, rt],
    ["JSON quoted key", `{"password": "${s}"}`, s],
    ["JSON quoted key, no space", `{"api_key":"${s}"}`, s],
    ["single-quoted key", `{'secret': '${s}'}`, s],
    ["YAML quoted key", `"client_secret": ${s}`, s],
    ["unquoted number is still a secret", `PASSWORD=${"4821"}0593`, `${"4821"}0593`],
    ["closing quote then next assignment", `PASSWORD="x1y2z3w4"TOKEN=${s}`, s],
    ["closing quote then next assignment, single", `PASSWORD='x1y2z3w4'TOKEN=${s}`, s],
  ])("%s", async (_name, line, secret) => {
    const r = await hook(bashOut(line));
    expect(r.exitCode).toBe(0);
    const o = parse(r.stdout).hookSpecificOutput;
    expect(o.updatedToolOutput.stdout as string).not.toContain(secret);
  });
});

describe("redact-post-tool-use: 9. Google OAuth に似た形は伏せない", () => {
  test.each([
    ["ya29 too short", "see ya29.short for details"],
    ["token_type key is not a token", '{"token_type":"Bearer","scope":"drive"}'],
    ["path with 1//0 after a slash", "https://h.example.net/a/1//0abcdefghijklmnopqrstuvwx"],
    ["word ending in ya29", "gooya29.abcdefghijklmnopqrstuvwxyz"],
    ["usage counter in JSON", '{"ephemeral_5m_input_tokens":145009},"inference_geo":"x"}'],
    ["usage counter before the next key", '{"output_tokens":14500912,"cache":1}'],
    ["usage counter at object end", '{"output_tokens":14500912}}'],
    ["usage counter, pretty-printed", '{\n  "input_tokens": 1234567890,\n  "x": 1\n}'],
    ["usage counter, comma then space", '{"max_tokens": 12345678, "a": 1}'],
    ["usage counter, decimal at object end", '{"total_tokens": 1234567.5}'],
    ["opencode env reference", '{"Modal-Secret": "{env:VENDOR_PROXY_SECRET}"}'],
  ])("%s", async (_name, line) => {
    const r = await hook(bashOut(line));
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", ""]);
  });
});

describe("redact-post-tool-use: 長い値と相対パスの HOME", () => {
  /** BEGIN と END の間をそのまま値にする規則 */
  const rules = (extra: object = {}) => {
    const p = sb.path("long-rules.json");
    writeFileSync(p, JSON.stringify({ patterns: [{ id: "t", regex: "BEGIN([^~]*)END", secret_group: 1, ...extra }] }));
    return { CLAUDE_REDACT_RULES: p };
  };
  const stdoutOf = (stdout: string) => parse(stdout).hookSpecificOutput.updatedToolOutput.stdout;

  test("値の途中に空白が 20 万個あっても 5 秒未満で伏せる", async () => {
    const r = await hook(bashOut(`BEGINa1${" ".repeat(200_000)}b2END`), rules());
    expect(stdoutOf(r.stdout)).toBe("BEGIN<REDACTED:secret#1>END");
    expect(r.durationMs).toBeLessThan(5000);
  }, 60_000);

  // Python 版の _has_non_alpha の re.sub は同じ入力で 2 乗の時間になる
  bunOnly("値の途中に閉じ括弧の類が 20 万個あっても 5 秒未満で伏せる", async () => {
    const r = await hook(bashOut(`BEGINa1${",".repeat(200_000)}b2END`), rules({ validate: "has_non_alpha" }));
    expect(stdoutOf(r.stdout)).toBe("BEGIN<REDACTED:secret#1>END");
    expect(r.durationMs).toBeLessThan(5000);
  }, 60_000);

  bunOnly("HOME が相対パスなら、cwd の redact/rules.json を使わず埋めた規則で伏せる (対照: 絶対パスなら使う)", async () => {
    const work = sb.path("work");
    sb.write("work/decoy/redact/rules.json", '{"patterns":[]}');
    mkdirSync(join(work, "decoy", "hook-scripts"), { recursive: true });
    mkdirSync(join(work, "rel", ".claude"), { recursive: true });
    symlinkSync(join(work, "decoy", "hook-scripts"), join(work, "rel", ".claude", "hook-scripts"));
    const call = (HOME: string) =>
      run(sb, hookCommand(sb, "redact-post-tool-use"), { stdin: bashOut(AWS_KEY), cwd: work, env: { CLAUDE_REDACT_MAP: mapPath(), HOME } });
    expect(stdoutOf((await call("rel")).stdout)).toBe("<REDACTED:secret#1>");
    expect((await call(join(work, "rel"))).stdout).toBe("");
  });
});
