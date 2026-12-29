// 収集系 (collect-send / 各 event の入口) と SessionStart 系のテストで共有する小道具。
// 中を知らずに外から見るためのものだけを置く: 偽 curl に届いた送信の読み出し、待ち合わせ、秘密の組み立て。
import { readdirSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { type Sandbox, type StubCall, shq } from "./sandbox.ts";

/** 条件が真になるまで待つ (既定 3 秒)。裏で走る書き込みを固定の sleep で待たないため。実体は wait.ts */
export { waitFor } from "./wait.ts";

/** 「起きないこと」を見る前の猶予。切り離した処理が起きるならこの間に起きる */
export const settle = (ms = 300) => Bun.sleep(ms);

/** 偽 curl の argv から --data-raw の値を取り出す */
export function dataRaw(argv: string[]): string | undefined {
  const i = argv.indexOf("--data-raw");
  return i >= 0 ? argv[i + 1] : undefined;
}

// stdin を body にする curl の option (`-d @-` / `-d@-` など、値が @- のとき)
const DATA_FROM_STDIN = new Set(["-d", "--data", "--data-binary", "--data-ascii", "--json"]);

function bodyFromStdin(argv: string[]): boolean {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (DATA_FROM_STDIN.has(a) && argv[i + 1] === "@-") return true;
    if (a === "-d@-") return true;
  }
  return false;
}

/**
 * 偽 curl への 1 回の送信の body。argv の --data-raw か、`--data-binary @-` などで stdin から渡したもの。
 * どちらの渡し方を約束にもしない (argv は /proc/<pid>/cmdline から読め、長いと exec が E2BIG で落ちるので、
 * 実装が stdin に移す余地を残す)。stdin はヘッダ (-H @-) のこともあるので、option で stdin を指したときだけ読む
 */
export function sentBody(call: StubCall): string | undefined {
  const raw = dataRaw(call.argv);
  if (raw !== undefined) return raw;
  return bodyFromStdin(call.argv) ? call.stdin : undefined;
}

/** 偽 curl に届いた送信 (body を JSON として読んだもの) */
export function sentPayloads(sb: Sandbox): Array<Record<string, unknown>> {
  return sb.calls("curl").map((c) => {
    const body = sentBody(c);
    if (body === undefined) throw new Error(`curl に body (--data-raw か stdin の @-) が無い: ${JSON.stringify(c.argv)}`);
    return JSON.parse(body) as Record<string, unknown>;
  });
}

// 秘密は実行時に組み立てる。字面で書くと repo の PreToolUse hook がテストを走らせるコマンドごと止める
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const UPPER_DIGIT = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const pick = (chars: string, n: number) =>
  Array.from({ length: n }, () => chars[Math.floor(Math.random() * chars.length)]).join("");

/** redact/rules.json の github-pat に当たる値 */
export const fakeGithubPat = () => `${"gh"}p_${pick(ALNUM, 36)}`;
/** redact/rules.json の aws-access-key-id に当たる値 */
export const fakeAwsKeyId = () => `${"AK"}IA${pick(UPPER_DIGIT, 16)}`;

/** 木全体の atime / mtime を ageSec 秒前にする (sweep に「古い」と見せる) */
export function ageTree(path: string, ageSec: number): void {
  const t = new Date(Date.now() - ageSec * 1000);
  const walk = (p: string) => {
    if (statSync(p).isDirectory()) for (const e of readdirSync(p)) walk(join(p, e));
    utimesSync(p, t, t);
  };
  walk(path);
}

/** env file を空の env の bash で source し、指定の変数を読む (Bash tool が毎回 source するのと同じ) */
export function sourceEnvFile(file: string, names: string[]): Record<string, string> {
  const script = `. ${shq(file)} || exit 3; ${names.map((n) => `printf '%s\\0' "\${${n}-}"`).join("; ")}`;
  const r = Bun.spawnSync(["/bin/bash", "-c", script], { env: {} });
  if (r.exitCode !== 0) throw new Error(`source に失敗 (exit ${r.exitCode}): ${r.stderr.toString()}`);
  const vals = r.stdout.toString().split("\0");
  return Object.fromEntries(names.map((n, i) => [n, vals[i] ?? ""]));
}
