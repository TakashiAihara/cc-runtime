// 送る前のマスク。shell 版の hook-scripts/redact-payload.py と、それが読む redact_lib.py の Redactor を移したもの。
// collect-send のほか、redact-pre-tool-use (入力側の拒否: findInputBlocking・isKnown) と redact-post-tool-use (出力側の差し替え) が使う。
// 規則 (redact/rules.json) は claude-config が持つ 1 本を、hook / proxy addon / 収集が同じく読む。
// 伏せ字は <REDACTED:{category}#{n}>。番号はセッションの対応表 (値の sha256 → 伏せ字) で保ち、同じ値は同じ番号になる。
// 対応表の形 (sha256 の hex → 伏せ字の JSON) は Python 側と共有するので変えない。Python の proxy (redact-proxy.py) や
// redact-payload.py と同じファイルを読み書きするので、読み方 (json.load: NaN や桁の大きい整数も読む) と書き方
// (json.dump: ", " と ": "、ASCII 以外は \uXXXX、tmp に書いて置き換える) も Python に揃える。
// 対応表が dict でない・値が文字列でないときに Python が投げる例外も、同じ名前と文言で投げる (hook が stderr に出す)。
import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, realpathSync, renameSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { absoluteHome, homeOf } from "../../../core/proc.ts";
import { PyError } from "../../../core/py-error.ts";
import { fsEncode } from "../../../core/py-os.ts";
import { pureMkdirParents, pureParent, purePath, pureWithSuffix } from "../../../core/py-pathlib.ts";
import { cpLen, pyRstrip, pyStrip, pyTruthy } from "../../../core/text.ts";
import { pyDumpsVal } from "../../../core/py-json.ts";
import { pyLoads, WALKED_MAX_DEPTH } from "../../../core/py-json-loads.ts";
import { isDict, pyTypeName, type PyVal } from "../../../core/py-value.ts";
import { pyCompile, pyFullmatch, pyMatch } from "./collect-pyregex.ts";
import EMBEDDED_RULES from "./redact-rules.json" with { type: "json" };

export class RedactError extends Error {}

type Env = Readonly<Record<string, string | undefined>>;

type Pattern = {
  readonly id: string;
  readonly category: string;
  readonly re: RegExp;
  readonly group: number;
  readonly entropyMin: number | undefined;
  readonly validate: ((v: string) => boolean) | undefined;
  /** 入力側 (コマンドライン) で拒否してよい、形が確定した規則か */
  readonly blockOnInput: boolean;
};

export function shannonEntropy(s: string): number {
  if (s === "") return 0;
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  const n = cpLen(s);
  let sum = 0;
  // Python と同じ順 (最初に出た順) で足す。境目の値で丸めの差が出ないように
  for (const c of counts.values()) sum += (c / n) * Math.log2(c / n);
  return -sum;
}

/** Unicode の 10 進数字 1 字の値 (Nd は 0-9 が 10 字ずつ並ぶ) */
function digitValue(ch: string): number {
  let cp = ch.codePointAt(0)!;
  let k = 0;
  while (cp > 0 && /^\p{Nd}$/u.test(String.fromCodePoint(cp - 1))) {
    cp--;
    k++;
  }
  return k % 10;
}

/** マイナンバーの検査符号 (mod 11)。全桁が同じものは弾く (パディングやゼロ埋めの記録がそう見えるだけ) */
export function validMynumberJp(s: string): boolean {
  const digits = [...s.replace(/\P{Nd}/gu, "")];
  if (digits.length !== 12) return false;
  if (digits.every((d) => d === digits[0])) return false;
  const v = digits.map(digitValue);
  const weights = [6, 5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  let total = 0;
  for (let i = 0; i < 11; i++) total += v[i]! * weights[i]!;
  const r = total % 11;
  const expect = r <= 1 ? 0 : 11 - r;
  return expect === v[11];
}

// 変数参照やテンプレートの穴は、秘密の「置き場所」であって秘密ではない (redact_lib.py の _PLACEHOLDER_RE)
const PLACEHOLDER_PY = String.raw`^(?:\$\{[^}]*\}|\$[A-Za-z_]\w*|%[\w.-]+%|\{\{[^}]*\}\}|\{env:[^}]*\}|<[\w .-]+>|x{3,}|\*{3,}|(?:change|replace)[_-]?me\w*|your[_-]?\w+|dummy\w*|placeholder\w*)$`;
// 伏せた結果。代入形は値の後ろの , や ) まで取るので、その分だけ許す
const REDACTED_PY = String.raw`<REDACTED:(?:secret|pii)#\d{1,6}>[,)\]}]*`;

export function isPlaceholder(value: string): boolean {
  const v = pyStrip(value);
  return pyMatch(PLACEHOLDER_PY, v, "i") || pyFullmatch(REDACTED_PY, v);
}

/**
 * 英字だけの値を弾く (英字だけの 8 文字以上は製品名や英単語のほうが多い)。
 * kebab-case・大文字の環境変数名・snake_case の識別子も弾く。理由は redact_lib.py の _has_non_alpha を参照
 */
export function hasNonAlpha(value: string): boolean {
  const trimmed = pyRstrip(value, ",)]}");
  if (pyFullmatch("[a-z]+(?:-[a-z]+)+|[A-Z]+(?:_[A-Z]+)+|[a-z]+(?:_[a-z]+)+", trimmed)) return false;
  // Python の str.isalpha: 1 字以上で、全部が L の文字
  return !/^\p{L}+$/u.test(value);
}

const VALIDATORS: Readonly<Record<string, (v: string) => boolean>> = {
  mynumber_jp: validMynumberJp,
  has_non_alpha: hasNonAlpha,
};

/** Python の dict.get の値を、型を確かめて取り出す */
function field<T>(obj: Record<string, unknown>, key: string, ok: (v: unknown) => v is T, dflt: T): T {
  if (!(key in obj)) return dflt;
  const v = obj[key];
  if (!ok(v)) throw new RedactError(`rules: bad ${key}`);
  return v;
}
const isStr = (v: unknown): v is string => typeof v === "string";
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * 規則の置き場。shell 版は redact_lib.py の隣 (claude-config の redact/rules.json) を読んでいた。
 *   1. CLAUDE_REDACT_RULES があればそれだけ (読めなければ失敗。ほかに逃げない)
 *   2. ~/.claude/hook-scripts (claude-config への symlink。Python の redact hook が残る間は張られている) の隣の redact/rules.json
 *   3. どちらも無い機械では、このバイナリに埋めた写し (src/agents/claude/hooks/redact-rules.json)
 * 2 を先に見るのは、claude-config の規則を直したときに写しが古いまま送ることを避けるため。
 * 3 の写しは claude-config の redact/rules.json と同じバイト列であること (spec/claude/hooks/collect-send.test.ts が見る。README の「マスクの規則」)
 */
function loadRules(env: Env): unknown {
  const explicit = env.CLAUDE_REDACT_RULES;
  if (explicit) {
    // Python は Path(env) を open する。読めなければ OSError の str にパス (字面を畳んだもの) が出るので、それを持たせる
    const path = purePath(explicit);
    let raw: string;
    try {
      raw = readFileSync(fsEncode(path), "utf8");
    } catch (e) {
      if (typeof (e as NodeJS.ErrnoException).code === "string") (e as NodeJS.ErrnoException).path = path;
      throw e;
    }
    return JSON.parse(raw);
  }
  const home = absoluteHome(homeOf(env));
  if (home !== undefined) {
    let canonical: string | undefined;
    try {
      canonical = join(dirname(realpathSync(join(home, ".claude", "hook-scripts"))), "redact", "rules.json");
      readFileSync(canonical);
    } catch {
      canonical = undefined;
    }
    if (canonical !== undefined) return JSON.parse(readFileSync(canonical, "utf8"));
  }
  return EMBEDDED_RULES;
}

export class Redactor {
  private readonly patterns: Pattern[] = [];
  private readonly allow: ReadonlySet<string>;
  /** 対応表。Python の json.load で読んだものと同じ値 (dict でないこともある) */
  private map: PyVal = new Map();
  /** 対応表の置き場。Python の Path と同じく字面を畳んだもの */
  private readonly mappingPath: string | undefined;

  constructor(env: Env, mappingPath: string | undefined) {
    this.mappingPath = mappingPath ? purePath(mappingPath) : undefined;
    const cfg = loadRules(env);
    if (!isObj(cfg)) throw new RedactError("rules: not an object");
    const allow = field(cfg, "allow", Array.isArray, [] as unknown[]);
    if (!allow.every(isStr)) throw new RedactError("rules: allow must be strings");
    this.allow = new Set(allow);
    for (const p of field(cfg, "patterns", Array.isArray, [] as unknown[])) {
      if (!isObj(p) || !isStr(p.id) || !isStr(p.regex)) throw new RedactError("rules: bad pattern");
      const group = field(p, "secret_group", (v): v is number => Number.isInteger(v), 0);
      const entropyMin = field(p, "entropy_min", (v): v is number | null => v === null || typeof v === "number", null);
      const validate = field(p, "validate", isStr, "");
      this.patterns.push({
        id: p.id,
        category: field(p, "category", isStr, "secret"),
        re: pyCompile(p.regex),
        group,
        entropyMin: entropyMin ?? undefined,
        validate: Object.hasOwn(VALIDATORS, validate) ? VALIDATORS[validate] : undefined,
        blockOnInput: pyTruthy(p.block_on_input),
      });
    }
    this.loadMap();
  }

  // 値から伏せ字への対応をセッション内で保つ。hook は呼ばれるたびに別のプロセスなのでファイルに落とす
  private loadMap(): void {
    if (!this.mappingPath) return;
    try {
      // open() は UTF-8 で厳しく読む (壊れたバイトは UnicodeDecodeError)。BOM も残して json に渡す (json は BOM で落ちる)
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(fsEncode(this.mappingPath)));
      this.map = pyLoads(text, { depth: WALKED_MAX_DEPTH });
    } catch {
      this.map = new Map();
    }
  }

  private saveMap(): void {
    if (!this.mappingPath) return;
    try {
      pureMkdirParents(pureParent(this.mappingPath));
      // Path.with_suffix(".tmp"): 最後の拡張子を差し替える (無ければ足す)。名前が空なら ValueError
      const tmp = pureWithSuffix(this.mappingPath, ".tmp");
      if (tmp === undefined) return;
      const fd = openSync(fsEncode(tmp), "w", 0o600);
      try {
        writeSync(fd, pyDumpsVal(this.map));
      } finally {
        closeSync(fd);
      }
      renameSync(fsEncode(tmp), fsEncode(this.mappingPath));
    } catch {
      // 対応表を書けなくてもマスクは済んでいる
    }
  }

  static fingerprint(value: string): string {
    // 値そのものではなく指紋を持つ (対応表はディスクに残るので、平文を置くと新しい漏洩面になる)
    // Python の value.encode("utf-8") は片割れの surrogate で UnicodeEncodeError になる。同じく投げる
    const bad = loneSurrogateError(value);
    if (bad !== undefined) throw bad;
    return createHash("sha256").update(value, "utf8").digest("hex");
  }

  /** `fp in self._map` からの流れ。対応表が dict でない・値が文字列でないときは Python と同じ例外を投げる */
  private placeholder(value: string, category: string): PyVal {
    const fp = Redactor.fingerprint(value);
    const map = this.map;
    if (isDict(map)) {
      const known = map.get(fp);
      if (known !== undefined) return known;
    } else if (Array.isArray(map)) {
      if (map.includes(fp)) throw new PyError("TypeError", "list indices must be integers or slices, not str");
    } else if (typeof map === "string") {
      if (map.includes(fp)) throw new PyError("TypeError", "string indices must be integers, not 'str'");
    } else {
      throw new PyError("TypeError", `argument of type '${pyTypeName(map)}' is not iterable`);
    }
    if (!isDict(map)) throw new PyError("AttributeError", `'${pyTypeName(map)}' object has no attribute 'values'`);
    let n = 1;
    for (const v of map.values()) {
      if (typeof v !== "string") throw new PyError("AttributeError", `'${pyTypeName(v)}' object has no attribute 'startswith'`);
      if (v.startsWith(`<REDACTED:${category}#`)) n++;
    }
    const ph = `<REDACTED:${category}#${n}>`;
    map.set(fp, ph);
    return ph;
  }

  /**
   * この値を前に伏せたことがあるなら、その伏せ字 (対応表の値。Python と同じく文字列とは限らない) を返す。
   * 入力側の照合はここを通る。パターン照合と違って誤検知が原理的に起きないので、コマンドラインを止める判断に使える。
   * Python の `self._map.get(self.fingerprint(value))` と同じく、対応表が dict でなければ指紋を取る前に AttributeError
   */
  isKnown(value: string): PyVal | undefined {
    const map = this.map;
    if (!isDict(map)) throw new PyError("AttributeError", `'${pyTypeName(map)}' object has no attribute 'get'`);
    return map.get(Redactor.fingerprint(value));
  }

  private isAllowed(value: string): boolean {
    if (this.allow.has(value)) return true;
    // アドレスは完全一致だけ。部分一致にすると、それを含む秘密や別のアドレスまで素通りする
    for (const a of this.allow) if (!a.includes("@") && value.includes(a)) return true;
    return false;
  }

  /** [値, category, 規則の id]。重複は取り除く */
  find(text: string): Array<[string, string, string]> {
    return this.scan(text, false);
  }

  /**
   * 入力側で拒否してよいものだけを返す。find が使う全規則のうち、形が確定したもの (block_on_input) に絞り、
   * entropy は見ない。代入形 (PASSWORD=...) は誤検知で通常の作業を止めるので入れない
   */
  findInputBlocking(text: string): Array<[string, string, string]> {
    return this.scan(text, true);
  }

  private scan(text: string, inputBlocking: boolean): Array<[string, string, string]> {
    const out: Array<[string, string, string]> = [];
    const seen = new Set<string>();
    for (const p of this.patterns) {
      if (inputBlocking && !p.blockOnInput) continue;
      for (const m of text.matchAll(p.re)) {
        // 無い group を指す規則は Python では IndexError で落ちる
        if (p.group >= m.length) throw new RedactError(`rules: ${p.id} has no group ${p.group}`);
        const value = p.group ? m[p.group] : m[0];
        if (!value || seen.has(value)) continue;
        if (this.isAllowed(value) || isPlaceholder(value)) continue;
        if (p.validate && !p.validate(value)) continue;
        if (!inputBlocking && p.entropyMin !== undefined && shannonEntropy(value) < p.entropyMin) continue;
        seen.add(value);
        out.push([value, p.category, p.id]);
      }
    }
    return out;
  }

  redactText(text: string): [string, number] {
    const found = this.find(text);
    if (found.length === 0) return [text, 0];
    // 長い値から先に置換する。短い値が長い値の一部だと、先に短いほうを潰すと長いほうが残る
    found.sort((a, b) => cpLen(b[0]) - cpLen(a[0]));
    let n = 0;
    for (const [value, category] of found) {
      const ph = this.placeholder(value, category);
      if (typeof ph !== "string") {
        throw new PyError("TypeError", `replace() argument 2 must be str, not ${ph === null ? "None" : pyTypeName(ph)}`);
      }
      const next = text.split(value).join(ph);
      if (next !== text) {
        n++;
        text = next;
      }
    }
    if (n) this.saveMap();
    return [text, n];
  }

  /** dict / list / 文字列をたどる。形は保つ (key は伏せない) */
  redactValue(v: PyVal): PyVal {
    return this.redactValueCount(v)[0];
  }

  /**
   * redact_value: 伏せた後の値と、差し替えた数。
   * 形を崩すと Claude Code が updatedToolOutput を捨てて元の出力を使う (警告は出ない) ので、dict / list の形と順は保つ
   */
  redactValueCount(v: PyVal): [PyVal, number] {
    let count = 0;
    const walk = (x: PyVal): PyVal => {
      if (typeof x === "string") {
        const [next, n] = this.redactText(x);
        count += n;
        return next;
      }
      if (Array.isArray(x)) return x.map(walk);
      if (isDict(x)) return new Map([...x].map(([k, y]) => [k, walk(y)]));
      return x;
    };
    return [walk(v), count];
  }
}

/** str.encode("utf-8") が片割れの surrogate で投げる UnicodeEncodeError (位置は code point で数え、続く片割れはまとめる) */
function loneSurrogateError(value: string): PyError | undefined {
  if (value.isWellFormed()) return undefined;
  const cps = Array.from(value);
  const lone = (ch: string | undefined) => ch !== undefined && ch.length === 1 && /[\ud800-\udfff]/.test(ch);
  const i = cps.findIndex(lone);
  let j = i;
  while (lone(cps[j + 1])) j++;
  const msg =
    i === j
      ? `'utf-8' codec can't encode character '\\u${cps[i]!.charCodeAt(0).toString(16)}' in position ${i}: surrogates not allowed`
      : `'utf-8' codec can't encode characters in position ${i}-${j}: surrogates not allowed`;
  return new PyError("UnicodeEncodeError", msg);
}
