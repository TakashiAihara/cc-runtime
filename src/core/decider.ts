// 判断モデル (System One の決定 API) への問い合わせ。claude-config の hook-scripts/decider.py を移したもの。
// どの主体 (Claude Code / Devin) の hook も使えるよう core に置く。呼び手は core/stop-guard.ts の止まった理由の判定 (Devin の
// hook herdr と Claude Code の hook stop-continuation-guard が使う) と、Claude Code の hook dangerous-command-guard。
//
// POST {"state", "model", "questions"} -> {"answers": {...}} を、provider を順に試して最初に答えたものを返す。
//   free   OpenRouter の pplx (key: OPENROUTER_API_KEY)
//   local  手元のモデル (key なし。Authorization を付けず、proxy も通さない)。宛先は DECIDER_LOCAL_URL で渡し、既定は持たない
//   jev    TypeSafe Jev (key: TYPESAFE_API_KEY。model は呼び出し側が選ぶ)
// key は env を先に見て、無ければ ~/.claude/hook-scripts/secrets-env-get で読む。
//
// 次のとき送らず、attempts に skip の理由を残す:
//   secret        外 (free / jev) だけ。state・inspect・questions のどれかが明示的な秘密の形 (secretLike) を含むか、5 万字を越える
//                 (長さは別々に数える)。local には送る (宛先は下の条件の localhost / 私用アドレスだけ。URL が http なら平文で流れる)
//   no-url        local だけ。DECIDER_LOCAL_URL が無いか、下の条件に合わない
//   private       外 (free / jev) だけ。state・inspect・questions のどれかが業務の語
//                 (~/.config/claude-config/forbidden-words.txt) かメールアドレスを含む
//   no-word-list  外 (free / jev) だけ。その語の一覧が読めない、または語が 1 つも無い (業務の語を見分けられないので全件送らない)
//   no-key        key の要る provider で key が無い、またはヘッダに載せられない文字を含む
//   rate-limited  この process で 429 を受けた
//   unreachable   この process で接続できなかった (接続拒否・名前解決)。HTTP の応答が返ったもの、時間切れ、期限で縮めた上限で
//                 切れたものは覚えない
//   deadline      期限を過ぎた (key の取得中に過ぎた場合を含む)
// 長い英数字の連続 (LONG_RUN) は skip の理由にせず、ask() が state と questions の文字列を [long] に伏せてから送る。
// inspect は、呼び出し側が伏せる・切る前の生の入力。state に載せない部分に秘密や業務の語があるかを見るために渡す。
// accept は答えの形を呼び出し側が確かめる関数で、false を返す・例外を出すと bad-answer の失敗として次の provider に回す。
//
// DECIDER_LOCAL_URL は http(s) で、host が localhost か、loopback / 私用アドレス (127.0.0.0/8・::1・10.0.0.0/8・172.16.0.0/12・
// 192.168.0.0/16) の IP リテラルのときだけ受ける (本文が平文で外の網に出ないように。名前は引く先が変わるので受けない)。
// テスト用に DECIDER_FREE_URL / DECIDER_JEV_URL でも宛先を差し替えられる。こちらは 127.0.0.1 / localhost の http(s) だけ受ける
// (key が任意のホストに出ないように)。
//
// Python 版との違い: 1 回の問いの上限は AbortSignal で縛る (Python 版は SIGALRM で縛っていた)。失敗の名前は Python 版の例外の名前に寄せる
// (pyErrorName。止まった理由のログや dangerous-command-guard の記録に残る)。本文が JSON として読めない → JSONDecodeError、
// 接続を始められない → URLError
import { readFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import type { Json } from "./payload.ts";
import { absoluteHome, homeOf, runTimed } from "./proc.ts";
import { pyCasefold } from "./py-casefold.ts";
import { PyError } from "./py-error.ts";
import { pyDumps, pyDumpsAscii } from "./py-json.ts";
import { PY_WS, pyStrip } from "./text.ts";

type Env = Readonly<Record<string, string | undefined>>;

export type Provider = "free" | "local" | "jev";

const PROVIDERS: Readonly<Record<Provider, { url: string | null; model: string | null; key: string | null }>> = {
  free: { url: "https://openrouter.ai/api/v1/systemone", model: "perplexity/pplx-decider-v1.3:free", key: "OPENROUTER_API_KEY" },
  local: { url: null, model: "x", key: null },
  jev: { url: "https://api.typesafe.ai/v1/systemone", model: null, key: "TYPESAFE_API_KEY" },
};
const EXTERNAL: readonly Provider[] = ["free", "jev"];
const URL_ENV: Readonly<Record<Provider, string>> = { free: "DECIDER_FREE_URL", local: "DECIDER_LOCAL_URL", jev: "DECIDER_JEV_URL" };
// 伏せる対象ではないアドレス (commit の trailer と ssh の remote)。完全一致だけ除く
const ALLOWED_EMAILS = ["noreply@anthropic.com", "git@github.com"];
// Python の re.ASCII | re.I と同じ (\w は ASCII)。`local@domain` の 1 本の式にすると @ の無い長い列で 2 乗の時間になるので分ける
const EMAIL_LOCAL = /[\w.+-]/;
const EMAIL_DOMAIN = /(?:[\w-]+\.)+[a-z]{2,}/iy;

// Python の \s / \S / \w / \b (Unicode) を JS の u フラグの式で書く
const S = `[${PY_WS}]`;
const NS = `[^${PY_WS}]`;
const W = "[\\p{L}\\p{N}_]";

/**
 * 送る本文の秘密検査。明示的な形があれば外の provider (free / jev) には送らない。長い英数字の連続 (LONG_RUN) では止めず、
 * ask() が [long] に伏せてから送る。鍵ファイルの貼り付け (PEM / AWS credentials / .env) は短い値が伏せに掛からないので、
 * 形で拾う。短い basic 認証 (user:pw@ / -u a:b / Authorization: Basic) は拾わない。
 * 判定には secretLike を使う (JWT はこの式に入れず、長い入力ではこの式だけだと見落とす)
 */
const EXPLICIT_SECRET = new RegExp(
  `(token=|Bearer |passw(or)?d${S}*[:=]|REDACTED|sk-[A-Za-z0-9]{16,}` +
    `|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_|xox[abpc]-|AKIA[0-9A-Z]{12,}` +
    `|PRIVATE KEY|token${S}*[:=]${S}*${NS}|AIza(?:${W}|-){30,}|sk_live_|npm_[A-Za-z0-9]{30,}` +
    `|(?<!${W})[A-Z][A-Z0-9_]*(KEY|SECRET|TOKEN|PASSWORD)${S}*=${S}*${NS})`,
  "iu",
);

/**
 * 秘密があるかを見る長さの上限。JavaScriptCore は一致を探す手数が上限に当たると、黙って「一致なし」を返す。
 * Bun 1.4.4 で 25 形の繰り返しの後ろに秘密を置き、新しいプロセスの 1 回目で測ると、40 万字未満で見落としたのは `AIza` を
 * 切れ目なく繰り返した形だけで約 10.7 万字から。5 万字なら約 2 倍の余裕がある
 */
const MAX_SECRET_SCAN = 50_000;

const TOKEN_RUN = new RegExp(`(?:${W}|-)+`, "giu");

/**
 * JWT の形 (`eyJ….eyJ`) があるか。1 本の式 `eyJ(?:…)+\.eyJ` にすると、eyJ が続く入力 (JSON の base64) で 2 乗の手数になり、
 * Bun 1.4.4 では eyJ が切れ目なく続くと 2 万〜2.5 万字から上限に当たって、後ろにある別の秘密まで見落とした (間の空いた
 * base64 は 5 万字でも見つかった)。語ごとに 1 回だけ見る
 */
function jwtLike(text: string): boolean {
  for (const m of text.matchAll(TOKEN_RUN)) {
    const end = m.index + m[0].length;
    if (/^\.eyJ/i.test(text.slice(end, end + 4)) && /eyJ./iu.test(m[0])) return true;
  }
  return false;
}

/** 明示的な秘密の形があるか。見切れない長さの入力も、あるものとして扱う */
export function secretLike(text: string): boolean {
  return text.length > MAX_SECRET_SCAN || EXPLICIT_SECRET.test(text) || jwtLike(text);
}

/** 長い英数字の連続 (48 字以上)。送る前に [long] に伏せる */
export const LONG_RUN = /[A-Za-z0-9+/_-]{48,}/g;

/** 1 回の ask() の試行 (skip の理由か、失敗の名前か、答えた秒数) */
export type Attempt = { provider: Provider; skip?: string; error?: string; sec?: number };

/** process の中で覚える状態 (Python 版の module の大域変数と同じ。1 process で 1 回しか聞かない呼び手には効かない) */
const rateLimited = new Set<Provider>();
const down = new Set<Provider>();
const keys = new Map<string, string>();

/** 今の時刻 (秒、単調)。deadline はこの時計の値 */
export function monotonic(): number {
  return performance.now() / 1000;
}

/** 誰も答えなかったときの最後の理由 */
export function lastError(attempts: readonly Attempt[]): string {
  const a = attempts.at(-1);
  if (a === undefined) return "no-provider";
  return a.error ?? a.skip ?? "";
}

function wordList(env: Env): string[] {
  const home = absoluteHome(homeOf(env));
  if (home === undefined) return [];
  let text: string;
  try {
    // Python の utf-8-sig: 先頭の BOM は落とし、壊れた列があれば一覧ごと読めないとする (置き換えて読むと語が欠けて外に送る)
    text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(join(home, ".config", "claude-config", "forbidden-words.txt")));
  } catch {
    return [];
  }
  const lines = text.split("\n").map((w) => pyStrip(w));
  return lines.filter((w) => w !== "" && !w.startsWith("#")).map((w) => pyCasefold(w.normalize("NFKC")));
}

/** `[\w.+-]+@(?:[\w-]+\.)+[a-z]{2,}` を全体に当てたのと同じ一致。前の一致の直後は、語の途中からでも次の一致が始まる */
function emails(text: string): string[] {
  const out: string[] = [];
  let end = 0;
  for (let at = text.indexOf("@"); at >= 0; at = text.indexOf("@", at + 1)) {
    let start = at;
    while (start > end && EMAIL_LOCAL.test(text.charAt(start - 1))) start--;
    EMAIL_DOMAIN.lastIndex = at + 1;
    if (start === at || !EMAIL_DOMAIN.test(text)) continue;
    end = EMAIL_DOMAIN.lastIndex;
    out.push(text.slice(start, end));
  }
  return out;
}

function hasPrivateWord(text: string, words: readonly string[]): boolean {
  // 語が 1 つも読めないリストを「業務の語は無い」と読むと、外に全件送る側に倒れる
  if (words.length === 0) return true;
  const normalized = text.normalize("NFKC");
  const folded = pyCasefold(normalized);
  if (words.some((w) => folded.includes(w))) return true;
  return emails(normalized).some((m) => !ALLOWED_EMAILS.includes(m.toLowerCase()));
}

async function storedKey(name: string, env: Env, deadline: number | undefined): Promise<string> {
  const known = keys.get(name);
  if (known !== undefined) return known;
  const limit = deadline === undefined ? 2 : Math.min(2, deadline - monotonic());
  if (limit <= 0) return "";
  const home = absoluteHome(homeOf(env));
  if (home === undefined) return "";
  const r = await runTimed([join(home, ".claude", "hook-scripts", "secrets-env-get"), name], {
    env,
    timeoutSec: limit,
    killAfterSec: 0.5,
    captureStdout: true,
  });
  // 期限で縮めた取得は、次の呼び出しでは取れるかもしれないので覚えない。2 秒まるごと使って取れなかったものは覚える
  if (r.timedOut && limit < 2) return "";
  const value = !r.notFound && !r.timedOut && r.exitCode === 0 ? r.stdout : "";
  keys.set(name, value);
  return value;
}

async function keyFor(name: string, env: Env, deadline: number | undefined): Promise<string> {
  const key = pyStrip(env[name] || (await storedKey(name, env, deadline)));
  return /^[\x21-\x7e]+$/.test(key) ? key : "";
}

/** local の宛先に使える host か。hostname は URL が正規形にした後の値なので、IPv4 は 4 つの数として範囲を見る */
function isPrivateHost(host: string): boolean {
  if (host === "localhost" || host === "[::1]") return true;
  if (!isIPv4(host)) return false;
  const [a, b] = host.split(".").map(Number) as [number, number];
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** (url, 差し替え済みか)。差し替えが許されない宛先なら既定の url に戻し、既定の無い local は undefined */
function endpoint(provider: Provider, env: Env): { url: string; overridden: boolean } | undefined {
  const def = PROVIDERS[provider].url;
  const fallback = def === null ? undefined : { url: def, overridden: false };
  const url = env[URL_ENV[provider]];
  if (!url || url === def) return fallback;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return fallback;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return fallback;
  const host = parsed.hostname;
  const allowed = provider === "local" ? isPrivateHost(host) : host === "127.0.0.1" || host === "localhost";
  return allowed ? { url, overridden: true } : fallback;
}

async function skipReason(provider: Provider, texts: readonly string[], env: Env, deadline: number | undefined): Promise<string> {
  if (deadline !== undefined && monotonic() >= deadline) return "deadline";
  if (endpoint(provider, env) === undefined) return "no-url";
  if (rateLimited.has(provider)) return "rate-limited";
  if (down.has(provider)) return "unreachable";
  // local は宛先を localhost / 私用アドレスに限っているので、秘密と業務の語の検査は外の provider にだけ掛ける
  if (EXTERNAL.includes(provider)) {
    if (texts.some(secretLike)) return "secret";
    // 語の一覧が読めない・空のときは業務の語を見分けられないので、private とは別の理由で送らない
    const words = wordList(env);
    if (words.length === 0) return "no-word-list";
    if (texts.some((t) => hasPrivateWord(t, words))) return "private";
  }
  const keyEnv = PROVIDERS[provider].key;
  if (keyEnv !== null && (await keyFor(keyEnv, env, deadline)) === "") {
    return deadline !== undefined && monotonic() >= deadline ? "deadline" : "no-key";
  }
  return "";
}

class HttpError extends Error {
  constructor(readonly code: number) {
    super(`HTTPError ${code}`);
  }
}

/**
 * 接続を始められなかった失敗 (接続拒否・名前解決・経路なし) か。Python 版では urllib が URLError に包むので、
 * attempts にはその名前で残す。接続の後の切断 (ECONNRESET など) は Python 版でも包まれ方が場合によるので、JS の名前のまま
 */
/** 接続できなかった (相手が届かない証拠になる) 失敗か。時間切れ・中断は含めない */
function isConnectError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  if (e.name === "TimeoutError" || e.name === "AbortError") return false;
  const code = (e as { code?: unknown }).code;
  return typeof code === "string" && /^(ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ConnectionRefused|ConnectionClosed)$/.test(code);
}

/**
 * 失敗の名前を Python 版 (urllib) の例外の名前にする。止まった理由の印のログ (`local:URLError` など) に残るので揃える。
 * 接続できなかった → URLError、時間切れ → TimeoutError (Python 版は本文を待つ間の alarm で切れる)、本文が JSON でない →
 * JSONDecodeError、接続が切れた → ConnectionResetError / RemoteDisconnected。接続の途中で時間切れになった形 (Python 版の
 * URLError) は fetch からは見分けられないので TimeoutError になる
 */
function pyErrorName(e: unknown): string {
  if (e instanceof HttpError) return e.message;
  if (!(e instanceof Error)) return "Error";
  if (e.name === "TimeoutError" || e.name === "AbortError") return "TimeoutError";
  if (e instanceof SyntaxError) return "JSONDecodeError";
  const code = (e as { code?: unknown }).code;
  if (code === "ECONNRESET") return "ConnectionResetError";
  if (code === "ConnectionClosed") return "RemoteDisconnected";
  if (isConnectError(e)) return "URLError";
  return e.name;
}

/**
 * 手元と差し替え先 (テストの偽サーバ) は proxy を通さない。fetch は NO_PROXY を呼んだ時点の env から読むので、
 * 問いの間だけその host を足す (既定の free / jev は環境の proxy を通す)
 */
async function withoutProxy<T>(host: string, fn: () => Promise<T>): Promise<T> {
  const saved = { upper: process.env.NO_PROXY, lower: process.env.no_proxy };
  const add = (v: string | undefined) => (v ? `${v},${host}` : host);
  process.env.NO_PROXY = add(saved.upper);
  process.env.no_proxy = add(saved.lower);
  try {
    return await fn();
  } finally {
    if (saved.upper === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = saved.upper;
    if (saved.lower === undefined) delete process.env.no_proxy;
    else process.env.no_proxy = saved.lower;
  }
}

async function post(provider: Provider, state: Json, questions: Json, cap: number, jevModel: string, env: Env, loads: (text: string) => unknown): Promise<unknown> {
  const { url, overridden } = endpoint(provider, env)!;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const keyEnv = PROVIDERS[provider].key;
  if (keyEnv !== null) headers.Authorization = `Bearer ${await keyFor(keyEnv, env, undefined)}`;
  const model = provider === "jev" ? jevModel : PROVIDERS[provider].model;
  const body = pyDumpsAscii({ state, model, questions });
  const fetchIt = async () => {
    // Authorization を付けたまま別の宛先に回されないよう、redirect は辿らない (3xx も失敗)
    const resp = await fetch(url, { method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(Math.max(1, Math.round(cap * 1000))) });
    if (resp.status < 200 || resp.status >= 300) throw new HttpError(resp.status);
    const text = await resp.text();
    try {
      return loads(text);
    } catch (e) {
      // Python 版の json.loads の失敗と同じ名前で残す
      if (e instanceof PyError) throw e;
      throw new PyError("JSONDecodeError", e instanceof Error ? e.message : String(e));
    }
  };
  return overridden ? await withoutProxy(new URL(url).hostname, fetchIt) : await fetchIt();
}

/** Python の dict に当たる値 (JSON.parse か loads が返した素の object) か */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** 値の文字列だけを伏せる。questions の名前は答えを引くキーなので変えない (JSON の文字列に直接掛けると \n の n を数えて壊れる) */
function sanitized(value: Json): Json {
  if (typeof value === "string") return value.replaceAll("<|", "＜|").replaceAll("|>", "|＞").replace(LONG_RUN, "[long]");
  if (Array.isArray(value)) return value.map(sanitized);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sanitized(v)]));
  return value;
}

export type AskOptions = {
  env: Env;
  order?: readonly Provider[];
  /** 1 回の問いの上限 (秒) */
  timeout: number;
  /** 全体の期限 (monotonic() の値)。無ければ期限なし */
  deadline?: number;
  jevModel?: string;
  inspect?: string;
  accept?: (answers: Record<string, unknown>) => boolean;
  /**
   * 応答の本文を読む関数 (既定 JSON.parse)。Python の json.loads と同じ値 (NaN を受ける・1.0 と 1 を分ける) が要る呼び手が渡す。
   * dict は素の object で返す (それ以外の object は dict と見なさない)
   */
  loads?: (text: string) => unknown;
};

export type AskResult = { provider: Provider | undefined; answers: Record<string, unknown> | undefined; attempts: Attempt[] };

/** provider を順に試し、最初に答えたものを返す。誰も答えなければ provider / answers は undefined */
export async function ask(state: string, questions: Json, opts: AskOptions): Promise<AskResult> {
  const env = opts.env;
  const raw = state.replaceAll("<|", "＜|").replaceAll("|>", "|＞");
  // 秘密と業務の語の検査は伏せる前の文で行う (伏せた後では長い連続の中の語が見えない)
  const sent = sanitized(state);
  const sentQuestions = sanitized(questions);
  // questions も送る本文なので同じ検査に掛ける。つなぐと長さの上限を合算で数えてしまうので、別々に渡す
  const inspected = [raw, opts.inspect ?? "", pyDumps(questions)];
  const timeout = opts.timeout;
  const deadline = opts.deadline;
  const attempts: Attempt[] = [];
  for (const provider of opts.order ?? ["free", "local", "jev"]) {
    let reason = await skipReason(provider, inspected, env, deadline);
    const cap = deadline === undefined ? timeout : Math.min(timeout, deadline - monotonic());
    if (reason === "" && cap <= 0) reason = "deadline";
    if (reason !== "") {
      attempts.push({ provider, skip: reason });
      continue;
    }
    const t0 = monotonic();
    let answers: Record<string, unknown>;
    try {
      const data = await post(provider, sent, sentQuestions, cap, opts.jevModel ?? "jev-1.14.0", env, opts.loads ?? JSON.parse);
      const a = isPlainObject(data) ? data.answers : undefined;
      if (!isPlainObject(a)) throw new TypeError("answers");
      answers = a as Record<string, unknown>;
    } catch (e) {
      if (e instanceof HttpError && e.code === 429) rateLimited.add(provider);
      // 期限で縮めた上限で切れた接続は、相手が届かない証拠にならない
      else if (!(e instanceof HttpError) && isConnectError(e) && cap >= timeout) down.add(provider);
      const name = pyErrorName(e);
      attempts.push({ provider, sec: Math.round((monotonic() - t0) * 100) / 100, error: name });
      continue;
    }
    const sec = Math.round((monotonic() - t0) * 100) / 100;
    let ok = true;
    if (opts.accept !== undefined) {
      try {
        ok = Boolean(opts.accept(answers));
      } catch {
        ok = false;
      }
    }
    if (!ok) {
      attempts.push({ provider, sec, error: "bad-answer" });
      continue;
    }
    attempts.push({ provider, sec });
    return { provider, answers, attempts };
  }
  return { provider: undefined, answers: undefined, attempts };
}
