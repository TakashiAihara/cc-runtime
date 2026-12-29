// stop-continuation-guard が transcript (JSONL) を読んで「無言で止まったか」と「このターンの入力と最終文」を決める部分。
// claude-config の hook-scripts/stop-continuation-guard.py の transcript を読む関数を、1 つずつ同じ名前の関数に移したもの。
//
// python 版と同じ結果にするため、行は python の json.loads(bytes) と同じく読み (NaN を受ける・同じ key は後の値・BOM を外す。
// core/py-json-loads.ts)、値の扱いも python に合わせる: dict でないものへの .get は AttributeError、文字列でない
// 本文の .strip() は AttributeError、"\n".join に文字列でないものが混ざれば TypeError、for で回せないものは TypeError。
// 投げる例外は PyError (名前が python の例外の名前)。呼び手は python 版と同じ場所で捕まえ、ログに `error:<名前>` と残す
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { PyError } from "../../../core/py-error.ts";
import { pyTryLoads } from "../../../core/py-json-loads.ts";
import { pyOsError } from "../../../core/py-subprocess.ts";
import { isDict, pyGet, PyNum, pyTypeName, type PyVal } from "../../../core/py-value.ts";
import { pyStrip, pyTruthy } from "../../../core/text.ts";
import { translatePy } from "./collect-pyregex.ts";

/** transcript は巨大になり得るので末尾だけ読む。押し戻す直前にターンの始まりが無いときだけ読み広げる */
export const TAIL_BYTES = 256 * 1024;

/** ユーザーの意図的な中断・拒否。これらが tool_result にあれば正当な停止 */
export const INTERRUPT_MARKERS = [
  "[Request interrupted by user",
  "The user doesn't want to proceed",
  "The user doesn't want to take this action",
] as const;

/** ccx の heartbeat (待機中に cache を温めるだけの入力)。python の re.fullmatch と同じく \s は Unicode の空白 */
const HEARTBEAT = (() => {
  const t = translatePy('\\s*<channel source="ccx" kind="heartbeat">\\s*heartbeat\\s*</channel>\\s*');
  return new RegExp(`^(?:${t.source})(?![\\s\\S])`, `u${t.flags}`);
})();

export type Entry = PyVal;

// ── python の値の扱い ──────────────────────────────────

/** `x or {}` の後の .get */
function orGet(d: PyVal | undefined, k: string): PyVal {
  return pyGet(pyTruthy(d) ? d : new Map(), k);
}

/** v == s (文字列どうしのときだけ等しくなりうる) */
const eq = (v: PyVal | undefined, s: string): boolean => typeof v === "string" && v === s;

/** v.strip()。文字列でなければ AttributeError */
function strip(v: PyVal | undefined): string {
  if (typeof v !== "string") throw new PyError("AttributeError", `'${pyTypeName(v)}' object has no attribute 'strip'`);
  return pyStrip(v);
}

/** "\n".join(items)。文字列でないものがあれば TypeError */
function joinNl(items: Array<PyVal | undefined>): string {
  items.forEach((v, i) => {
    if (typeof v !== "string") throw new PyError("TypeError", `sequence item ${i}: expected str instance, ${pyTypeName(v)} found`);
  });
  return (items as string[]).join("\n");
}

/** `for x in v` で回るもの。list は要素、str は 1 文字ずつ、dict は key。それ以外は TypeError */
function iter(v: PyVal | undefined): PyVal[] {
  if (Array.isArray(v)) return v;
  if (typeof v === "string") return Array.from(v);
  if (isDict(v)) return [...v.keys()];
  throw new PyError("TypeError", `'${pyTypeName(v)}' object is not iterable`);
}

/** HEARTBEAT.fullmatch(s)。文字列でなければ TypeError */
function heartbeatFull(s: PyVal | undefined): boolean {
  if (typeof s !== "string") throw new PyError("TypeError", "expected string or bytes-like object");
  return HEARTBEAT.test(s);
}

/** python の == (dict / list は中身で比べる。True == 1、1 == 1.0。json の NaN は同じ物なので等しい) */
export function pyEq(a: PyVal | undefined, b: PyVal | undefined): boolean {
  const num = (v: PyVal | undefined): number | undefined =>
    v === true ? 1 : v === false ? 0 : v instanceof PyNum ? v.value : undefined;
  const na = num(a);
  const nb = num(b);
  if (na !== undefined || nb !== undefined) {
    if (na === undefined || nb === undefined) return false;
    if (a instanceof PyNum && b instanceof PyNum && !a.isFloat && !b.isFloat) return a.text === b.text;
    return na === nb || (Number.isNaN(na) && Number.isNaN(nb));
  }
  if (a === undefined || a === null || b === undefined || b === null) return (a ?? null) === (b ?? null);
  if (typeof a === "string" || typeof b === "string") return a === b;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((x, i) => pyEq(x, b[i]));
  }
  if (!isDict(a) || !isDict(b) || a.size !== b.size) return false;
  for (const [k, v] of a) if (!b.has(k) || !pyEq(v, b.get(k))) return false;
  return true;
}

/** json.dumps(v, ensure_ascii=False) のうち、中断の印を探すのに要る形 (文字列と key は JSON の escape) */
function dumpsForSearch(v: PyVal): string {
  if (v === null) return "null";
  if (v === true) return "true";
  if (v === false) return "false";
  if (typeof v === "string") return JSON.stringify(v);
  if (v instanceof PyNum) return v.text;
  if (Array.isArray(v)) return `[${v.map(dumpsForSearch).join(", ")}]`;
  return `{${[...v].map(([k, x]) => `${JSON.stringify(k)}: ${dumpsForSearch(x)}`).join(", ")}}`;
}

// ── transcript を読む ──────────────────────────────────

/** os.path.getsize */
export function getsize(path: string): number {
  try {
    return statSync(path).size;
  } catch (e) {
    throw pyOsError(e, path);
  }
}

/** bytes.strip() が空でないか (空白は ASCII の空白だけ) */
function bytesNonBlank(b: Uint8Array): boolean {
  for (const c of b) if (!(c === 0x20 || (c >= 0x09 && c <= 0x0d))) return true;
  return false;
}

/** 末尾 nbytes を読み (読み始めが途中なら最初の欠け行を落とし)、空白だけの行を除いた行 (bytes) */
export function tailLines(path: string, nbytes: number = TAIL_BYTES): Uint8Array[] {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (e) {
    throw pyOsError(e, path);
  }
  let data: Uint8Array;
  let size: number;
  try {
    size = fstatSync(fd).size;
    let pos = Math.max(0, size - nbytes);
    const chunks: Buffer[] = [];
    // python の f.read() は EOF まで読む (読む間に伸びた分も)
    for (;;) {
      const buf = Buffer.allocUnsafe(1 << 20);
      const got = readSync(fd, buf, 0, buf.length, pos);
      if (got === 0) break;
      chunks.push(buf.subarray(0, got));
      pos += got;
    }
    data = Buffer.concat(chunks);
  } catch (e) {
    throw pyOsError(e, path);
  } finally {
    closeSync(fd);
  }
  let lines: Uint8Array[] = [];
  let start = 0;
  for (let i = 0; i < data.length; i++) {
    if (data[i] === 0x0a) {
      lines.push(data.subarray(start, i));
      start = i + 1;
    }
  }
  lines.push(data.subarray(start));
  if (size > nbytes && lines.length > 0) lines = lines.slice(1);
  return lines.filter(bytesNonBlank);
}

/** 読めた行のうち type が assistant / user のもの。dict でない行は .get で AttributeError */
export function lastMessageEntries(lines: Uint8Array[]): Entry[] {
  const out: Entry[] = [];
  for (const ln of lines) {
    const d = pyTryLoads(ln);
    if (d === undefined) continue;
    const t = pyGet(d, "type");
    if (eq(t, "assistant") || eq(t, "user")) out.push(d);
  }
  return out;
}

export function blocksOf(entry: Entry): PyVal[] {
  const content = orGet(pyGet(entry, "message"), "content");
  return Array.isArray(content) ? content : [];
}

const typeIs = (b: PyVal, t: string): boolean => isDict(b) && eq(b.get("type"), t);

/** [decision, why]。decision は allow か block */
export function decide(entries: Entry[]): [string, string] {
  if (entries.length === 0) return ["allow", "no-message-entries"];
  const last = entries[entries.length - 1] as Entry;
  const blocks = blocksOf(last);

  if (eq(pyGet(last, "type"), "user")) {
    const results = blocks.filter((b) => typeIs(b, "tool_result"));
    if (results.length === 0) return ["allow", "last-is-plain-user-message"];
    const text = dumpsForSearch(results);
    if (INTERRUPT_MARKERS.some((m) => text.includes(m))) return ["allow", "user-interrupt-or-denial"];
    return ["block", "ended-on-tool-result-without-followup"];
  }

  // 最後は assistant
  const texts = blocks.filter((b) => typeIs(b, "text")).map((b) => pyGet(b, "text", ""));
  const hasToolUse = blocks.some((b) => typeIs(b, "tool_use"));
  const finalText = texts.length > 0 ? strip(texts[texts.length - 1]) : "";

  // tool_use のまま result 無しで Stop = abort 経路。触らない
  if (hasToolUse && finalText === "") return ["allow", "ended-on-tool-use-likely-abort"];
  if (finalText === "") return ["block", "assistant-message-has-no-text"];
  // 何か言って止まったなら、内容は問わず正当な停止として通す
  return ["allow", "has-final-text"];
}

/** assistant 行の text block を改行で繋いで strip したもの */
function joinedText(e: Entry): string {
  return pyStrip(joinNl(blocksOf(e).filter((b) => typeIs(b, "text")).map((b) => pyGet(b, "text", ""))));
}

/**
 * このターン (tool_result ではない最後の user 行の後) に書かれた、本文を持つ最後の assistant 行の本文。
 * last_assistant_message と同じく text block を改行で繋ぐ。ターンに本文が無ければ ""、本文もターンの始まりも無ければ undefined。
 * ターンの始まりが tail に無くても本文は返す (後ろから最初に当たる本文と末尾の間に始まりが無いので、その本文はこのターンのもの)
 */
export function turnWrittenText(entries: Entry[]): string | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i] as Entry;
    const blocks = blocksOf(e);
    if (eq(pyGet(e, "type"), "assistant")) {
      const text = joinedText(e);
      if (text !== "") return text;
    } else if (!blocks.some((b) => typeIs(b, "tool_result"))) {
      return "";
    }
  }
  return undefined;
}

/**
 * turnWrittenText を、本文かターンの始まりが見えるまで読む範囲を 4 倍ずつ広げて求める。
 * [本文, 読んだ entries, 読む範囲の上限バイト数]。ターンは attachment 行で普通に 256 KB を越える
 */
export function turnWrittenTextWide(path: string, entries0: Entry[]): [string | undefined, Entry[], number] {
  let entries = entries0;
  let written = turnWrittenText(entries);
  let nbytes = TAIL_BYTES;
  const size = getsize(path);
  while (written === undefined && nbytes < size) {
    nbytes *= 4;
    entries = lastMessageEntries(tailLines(path, nbytes));
    written = turnWrittenText(entries);
  }
  return [written, entries, nbytes];
}

export function finalTextOf(entries: Entry[]): string {
  const texts = blocksOf(entries[entries.length - 1] as Entry)
    .filter((b) => typeIs(b, "text"))
    .map((b) => pyGet(b, "text", ""));
  return texts.length > 0 ? strip(texts[texts.length - 1]) : "";
}

export function lastPromptOf(entries: Entry[]): string {
  return lastPromptAt(entries)[1];
}

/**
 * このターンを始めた入力の [entries での位置, 本文]。見つからなければ [undefined, ""]。
 * tool_result と isMeta (skill の注入本文など) は飛ばす。ただし channel (akapen のコメント / eda) と peer (SendMessage) の
 * イベントは isMeta でもターンを始めた入力なのでそのまま渡す。heartbeat は待機中の合図なので、その前の入力まで遡る。
 * 画像だけの入力もこのターンの依頼なので、遡らずに空で返す
 */
export function lastPromptAt(entries: Entry[]): [number | undefined, string] {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i] as Entry;
    const kind = orGet(pyGet(e, "origin"), "kind");
    const channel = eq(kind, "channel") || eq(kind, "peer");
    if (!eq(pyGet(e, "type"), "user") || (pyTruthy(pyGet(e, "isMeta")) && !channel)) continue;
    const content = orGet(pyGet(e, "message"), "content");
    let text: string;
    let blocks: PyVal[] = [];
    if (typeof content === "string") {
      text = content;
    } else {
      // tool_result と同じエントリに人の入力が入ったときに古い入力まで遡らないよう、text の block だけを取る
      blocks = (pyTruthy(content) ? iter(content) : []).filter((b) => isDict(b));
      text = joinNl(blocks.filter((b) => eq(pyGet(b, "type"), "text")).map((b) => pyGet(b, "text", "")));
    }
    if (pyStrip(text) !== "" && !heartbeatFull(text)) return [i, pyStrip(text)];
    if (typeof content !== "string" && pyStrip(text) === "" && !blocks.some((b) => eq(pyGet(b, "type"), "tool_result"))) return [i, ""];
  }
  return [undefined, ""];
}

/** user 行が heartbeat だけの入力か */
export function isHeartbeatInput(entry: Entry): boolean {
  if (!eq(pyGet(entry, "type"), "user")) return false;
  const content = orGet(pyGet(entry, "message"), "content");
  if (typeof content === "string") return heartbeatFull(content);
  const blocks = (pyTruthy(content) ? iter(content) : []).filter((b) => isDict(b));
  // tool_result と同居した heartbeat は作業の途中なので heartbeat のターンではない
  return blocks.length > 0 && blocks.every((b) => eq(pyGet(b, "type"), "text") && heartbeatFull(pyGet(b, "text", "")));
}

/**
 * ccx の heartbeat に "." を返すだけのターンか。tool を呼んだターンは逆順に見て最初に tool_result の user 行に当たり、
 * そこで false になる。heartbeat の後に文を書いて止まったなら通常の停止。応答がまだ書かれていなければ heartbeat と見る
 */
export function isHeartbeatTurn(entries: Entry[]): boolean {
  const reply = entries.length > 0 && eq(pyGet(entries[entries.length - 1] as Entry, "type"), "assistant") ? finalTextOf(entries) : "";
  if (reply !== "" && reply !== ".") return false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i] as Entry;
    if (eq(pyGet(e, "type"), "user")) return isHeartbeatInput(e);
  }
  return false;
}

/**
 * このターンの入力より前の、本文を持つ最後の assistant 行の本文。tail に無ければ読む範囲を 4 倍ずつ広げ、transcript 全体に
 * 無ければ "" (最初のターン) か、入力も見つからなければ undefined (照合できない)
 */
export function previousFinalText(path: string, entries0: Entry[]): string | undefined {
  let entries = entries0;
  let nbytes = TAIL_BYTES;
  const size = getsize(path);
  for (;;) {
    const [idx] = lastPromptAt(entries);
    const upto = idx ?? entries.length;
    for (let i = upto - 1; i >= 0; i--) {
      const e = entries[i] as Entry;
      if (eq(pyGet(e, "type"), "assistant")) {
        const text = joinedText(e);
        if (text !== "") return text;
      }
    }
    if (nbytes >= size) return idx !== undefined ? "" : undefined;
    nbytes *= 4;
    entries = lastMessageEntries(tailLines(path, nbytes));
  }
}

/**
 * channel / peer 以外の isMeta の user 行 (skill の注入本文など)。heartbeat の入力と、tool_result を持つ行は含めない
 */
function isMetaInjection(entry: Entry): boolean {
  if (!eq(pyGet(entry, "type"), "user") || !pyTruthy(pyGet(entry, "isMeta"))) return false;
  const kind = orGet(pyGet(entry, "origin"), "kind");
  if (eq(kind, "channel") || eq(kind, "peer")) return false;
  if (isHeartbeatInput(entry)) return false;
  return !blocksOf(entry).some((b) => typeIs(b, "tool_result"));
}

/**
 * 直近の本物のターン (heartbeat のターンは数えない) の [入力, decide の why, 最終文]。最終文は why が has-final-text のときだけ。
 * 入力のターンが transcript に無ければ undefined。ターンの始まりが tail に無ければ読む範囲を 4 倍ずつ広げる
 */
export function lastRealTurn(path: string): [string, string, string] | undefined {
  const size = getsize(path);
  let nbytes = TAIL_BYTES;
  let entries: Entry[];
  let idx: number | undefined;
  let prompt: string;
  for (;;) {
    entries = lastMessageEntries(tailLines(path, nbytes));
    [idx, prompt] = lastPromptAt(entries);
    if (idx !== undefined || nbytes >= size) break;
    nbytes *= 4;
  }
  if (idx === undefined) return undefined;
  // 注入 (channel / peer 以外の isMeta の user 行) は入力ではない。残すと、最終文の後に注入が 1 行あるだけで
  // 「入力に答えていない」(unexpected) に見える
  let turn = [entries[idx] as Entry, ...entries.slice(idx + 1).filter((e) => !isMetaInjection(e))];
  // 末尾の heartbeat だけの区間 (応答が "" か "." で tool を呼んでいない) は待機の続きなので落とす
  for (;;) {
    let j: number | undefined;
    for (let k = 1; k < turn.length; k++) if (isHeartbeatInput(turn[k] as Entry)) j = k;
    const segment = j !== undefined ? turn.slice(j) : [];
    if (j === undefined || !isHeartbeatTurn(segment) || segment.some((e) => blocksOf(e).some((b) => typeIs(b, "tool_use")))) break;
    turn = turn.slice(0, j);
  }
  let [, why] = decide(turn);
  // Esc で考え中・出力中に止めると tool_result の無い user 行 "[Request interrupted by user]" だけが残る。
  // 入力として拾うと「入力に答えていない」に見えるので中断として扱う。入力の途中で印に触れただけは中断ではない
  if (why === "last-is-plain-user-message" && INTERRUPT_MARKERS.some((m) => pyStrip(prompt).startsWith(m))) why = "user-interrupt-or-denial";
  return [prompt, why, why === "has-final-text" ? finalTextOf(turn) : ""];
}
