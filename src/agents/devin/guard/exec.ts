// exec (shell の 1 行) の検査 (Python 版の segments / subcommand / check_exec / check_words / inf-run)。
// shell の文を完全には読めないので fail-closed: 読み切れない形 (展開・予約語・shell や launcher・知らない option) は止め、
// 読めた単純なコマンドごとに Exec の deny・引数の Read の deny・リダイレクト先と書く道具の引数の Write の deny を当てる。
import { fnmatchcase } from "../../../core/py-glob.ts";
import { PyError } from "../../../core/py-error.ts";
import { basename } from "../../../core/py-os.ts";
import { shlexTokens } from "../../../core/py-shlex.ts";
import { PY_WS } from "../../../core/text.ts";
import { block, type GuardCtx } from "./context.ts";
import { checkPaths, checkRemoved, type ToolInput } from "./paths.ts";
import type { Rules } from "./policy.ts";
import { CREATORS, FIND_ACTIONS, LAUNCHERS, SHELLS, SUBCOMMAND_TOOLS, WRITERS } from "./tables.ts";

// Python の re (str の pattern) の \s・\S・\w・\d に揃える: \s は str.isspace()、\w は isalnum() と _、\d は Nd
const NS = `[^${PY_WS}]`;
const WORD = "\\p{L}\\p{N}_";

const UNINSPECTABLE = /[$`]|<<|\\\n|[<>]\(/;
const BRACE_EXPANSION = new RegExp(`\\{[^{}${PY_WS}]*(?:,|\\.\\.)[^{}${PY_WS}]*\\}`, "u");
const QUOTED = /'[^']*'|"[^"]*"/g;
// shlex は引用・エスケープした `;` や `(` の単独の token を本物の演算子と同じ token で返すので、字句解析の前に
// ただの語に置き換える (`git -C ";" push`・`find \( ... \)`)
const QUOTED_OPERATOR = new RegExp(`(?<!${NS})(?:(["'])[;&|()<>]+\\1|\\\\[;&|()<>])(?!${NS})`, "gu");
// fd の複製 (2>&1) はパスを持たない。fd の番号と &> は普通のリダイレクトに畳む
const FD_DUP = new RegExp(`(?<![${WORD}/.~\\-])\\p{Nd}*[<>]&[${PY_WS}]*(?:\\p{Nd}+|-)(?![${WORD}/.~\\-])`, "gu");
const FD_NUM = new RegExp(`(?<![${WORD}/.~\\-])\\p{Nd}+(?=[<>])`, "gu");
// `NAME=` / `NAME+=` / `NAME[添字]=` (改行は語に分ける前に " ; " にしてある)。zsh は数字だけの名前と ASCII の外の字の名前にも
// 代入する (`1=x npm …`)。名前の字は \p{L} だと zsh が取る丸付き文字や母音記号が漏れるので \p{Alphabetic} にする。
// 添字は英数字と _ だけを読み、他の字が入る語は下の glob の検査で止める (bash は `a[x-y]=v npm …` でも後ろを走らせる)
const ASSIGNMENT = /^[\p{Alphabetic}\p{N}_]+(?:\[[A-Za-z0-9_]+\])?\+?=/u;
const SHELL_CMD_OPT = /^(?:-[A-Za-z]*[cs][A-Za-z]*|--command|--init-file|--rcfile)$/;
const OPERATOR_CHARS = new Set(";&|()<>");

const INF_RUN = "inf-run";

export type Segment = { words: string[]; redirects: string[] };

const anyOf = (tok: string, set: string) => Array.from(tok).some((c) => set.includes(c));

/** 単純なコマンドごとの (語, リダイレクト先) */
export function segments(command: string): Segment[] {
  let text = command.replace(QUOTED_OPERATOR, "__quoted_operator__");
  text = text.replaceAll("\n", " ; ").replace(FD_DUP, " ");
  text = text.replace(/&>|>&/g, ">");
  text = text.replace(FD_NUM, "");
  const out: Segment[] = [];
  let words: string[] = [];
  let redirects: string[] = [];
  let pending = false;
  for (const tok of shlexTokens(text, { punctuationChars: true, whitespaceSplit: true, commenters: "" })) {
    if (pending) {
      redirects.push(tok);
      pending = false;
    } else if (tok !== "" && Array.from(tok).every((c) => OPERATOR_CHARS.has(c))) {
      if (anyOf(tok, ";&|()") && (words.length > 0 || redirects.length > 0)) {
        out.push({ words, redirects });
        words = [];
        redirects = [];
      }
      if (anyOf(tok, "<>")) pending = true;
    } else {
      words.push(tok);
    }
  }
  if (pending) throw new PyError("ValueError", "redirect without a target");
  if (words.length > 0 || redirects.length > 0) out.push({ words, redirects });
  return out;
}

/**
 * shell が別の語に開きうる glob か。`[` より前に / がある語はファイルのパスなので除く。角括弧の中の / は除かない
 * (zsh は `publis[h/]` を `publish` に開く)。そのため `[id]/page.ts` のように最初の `[` より前に / が無い語は、ファイルでも止めたままになる
 */
const isGlobWord = (word: string) => /[*?[]/.test(word) && !/^[^[]*\//.test(word);

/** subcommand の前の option を読み飛ばして subcommand の位置を返す (無ければ rest の外)。知らない option があれば止める */
function subcommandAt(name: string, rest: readonly string[]): number {
  const tool = SUBCOMMAND_TOOLS.get(name);
  if (tool === undefined) return rest.length;
  const [flags, withArg] = tool;
  let i = 0;
  for (let a = rest[i]; a !== undefined && (a.startsWith("-") || a.startsWith("+")); a = rest[i]) {
    if (name === "cargo" && a.startsWith("+")) i += 1;
    else if (withArg.has(a.split("=", 1)[0] ?? "")) i += a.includes("=") ? 1 : 2;
    else if (flags.has(a)) i += 1;
    else block(`unknown option \`${a}\` before the ${name} subcommand; put options after the subcommand`);
  }
  return i;
}

/**
 * 検査するコマンドの長さの上限。下の式には同じ記号が続くと 2 乗の時間になるものがあり、Linux が 1 つの引数に許す 128 KiB では
 * 最長 7.3 秒かかった (Bun 1.5.0)。hook の timeout (10 秒) に当たると Devin は通すので、式が 1 秒かからない長さで止める。
 * 語をパスとして照合する時間はこの長さでも数秒になりうる (`-a…` の長い語が並ぶ形)。そちらは globLimit の期限が止める
 */
const MAX_COMMAND = 30_000;

export function checkExec(g: GuardCtx, command: string, rules: Rules, ti: ToolInput): void {
  if (command.length > MAX_COMMAND) {
    block(`the command is longer than ${MAX_COMMAND} characters; write the content with the write tool, or split the command`);
  }
  if (UNINSPECTABLE.test(command)) {
    block(
      "the command uses shell expansion ($, backticks, heredoc, line continuation or process substitution) the guard cannot inspect; write it literally",
    );
  }
  if (BRACE_EXPANSION.test(command.replace(QUOTED, ""))) {
    block("the command uses brace expansion the guard cannot inspect; write the paths out");
  }
  const segs = segments(command);
  const at: [number, number][] = [];
  segs.forEach((s, si) => {
    s.words.forEach((x, wi) => {
      if (isInfRun(x)) at.push([si, wi]);
    });
  });
  if (at.length > 0 && !(at.length === 1 && at[0]?.[0] === 0 && at[0][1] === 0)) {
    // inf-run の前のもの (export・printf -v・VAR=・それを動かす shell・cd ...) は login の URL・PATH・flag を変えうるので、
    // inf-run はコマンドの最初の語でなければならない
    block("inf-run must be the first word of the command and appear once; run `inf-run --only KEY -- <cmd>` on its own");
  }
  for (const { words, redirects } of segs) {
    checkPaths(g, redirects, rules.Read, "Read", ti);
    checkPaths(g, redirects, rules.Write, "Write", ti, rules.allowWrite);
    checkPaths(g, words, rules.Read, "Read", ti);
    checkWords(g, words, rules, ti);
  }
}

/**
 * devin が cloud mode か cloud subcommand に入るか。3000.17.16 で測ると、CLI は単独の `cloud` の語を、option が値として
 * 取りうる位置でも subcommand と読む。なので prompt の単独の `cloud` が安全なのは `--` の後だけ
 */
function devinCloudInvoked(rest: readonly string[]): boolean {
  const k = rest.indexOf("--");
  const before = k >= 0 ? rest.slice(0, k) : rest;
  return before.some((w) => w === "cloud" || w === "--cloud");
}

/** その語が inf-run を指すか。shell が inf-run に展開する glob (`bin/inf-ru?`) も含める */
export function isInfRun(word: string): boolean {
  const base = basename(word);
  // 名前のように始まる glob だけ: 裸の `*` (git ls-files '*') まで数えないため
  return base === INF_RUN || (base.startsWith("inf") && /[*?[]/.test(base) && fnmatchcase(INF_RUN, base));
}

/**
 * inf-run は --only / --list のときだけ名指しの秘密しか渡さない。検査する子のコマンドを返す。
 * `--` の前は inf-run 自身の option だけ (他は `infisical export` に渡る (--output-file など) し、`--` の無い子は割り方を誤る)
 */
function infRunChild(rest: readonly string[]): string[] {
  const k = rest.indexOf("--");
  const head = k >= 0 ? rest.slice(0, k) : rest;
  const child = k >= 0 ? rest.slice(k + 1) : null;
  let mode: "only" | "list" | null = null;
  let i = 0;
  while (i < head.length) {
    const cur = head[i] ?? "";
    const eqAt = cur.indexOf("=");
    const opt = eqAt < 0 ? cur : cur.slice(0, eqAt);
    let val = eqAt < 0 ? "" : cur.slice(eqAt + 1);
    if (opt === "--only" || opt === "--projectId" || opt === "--env") {
      if (eqAt < 0) {
        i += 1;
        val = head[i] ?? "";
      }
      if (val === "" || val.startsWith("-")) block(`inf-run \`${opt}\` needs a value`);
      if (opt === "--only") {
        if (/[*?[]/.test(val)) block("inf-run --only takes literal names; the shell would expand a glob (e.g. to INFISICAL_TOKEN)");
        if (val.split(",").includes("INFISICAL_TOKEN")) block("inf-run --only INFISICAL_TOKEN hands over the token that reads every secret");
        if (mode === "list") block("inf-run --list cannot be combined with --only");
        mode = "only";
      }
    } else if (cur === "--list" && mode === null) {
      mode = "list";
    } else {
      block(`inf-run option \`${cur}\` is not allowed; use \`inf-run --only KEY -- <cmd>\` (names: \`inf-run --list\`)`);
    }
    i += 1;
  }
  if (mode === null || (mode === "only" && (child === null || child.length === 0)) || (mode === "list" && child !== null)) {
    block("inf-run needs --only KEY with `-- <cmd>`, or --list alone; --all and bare inf-run pass every secret");
  }
  return child ?? [];
}

export function checkWords(g: GuardCtx, words0: readonly string[], rules: Rules, ti: ToolInput): void {
  let words = words0;
  while (words.length > 0 && ASSIGNMENT.test(words[0] ?? "")) words = words.slice(1);
  const first = words[0];
  if (first === undefined) return;
  const name = basename(first);
  const rest = words.slice(1);
  if (name === "devin" && devinCloudInvoked(rest)) {
    block("`devin cloud` / `devin --cloud` is denied because Devin Cloud usage has separate metered cost; use a local or herdr session");
  }
  if (isInfRun(first)) checkWords(g, infRunChild(rest), rules, ti);
  // zsh は `{npm publish}` のように `{` を語に付けても動かし、`=npm` は PATH の npm に開く
  if (/^[{=]/.test(first)) block(`a command that starts with \`${first[0]}\` is not inspectable; run the command directly`);
  if (LAUNCHERS.has(name)) block(`\`${name}\` runs code the guard cannot inspect; run the command directly`);
  // `np[m]` は cwd に `npm` というファイルがあれば npm に開き、名前の表には当たらない。`[` は test の組み込みで開かれない
  if (first !== "[" && /[*?[]/.test(first)) block("a command name (or an array subscript) with `*`, `?` or `[` is not inspectable; write it literally");
  if (SHELLS.has(name)) {
    const opts = rest.filter((w) => w.startsWith("-"));
    if (!rest.some((w) => !w.startsWith("-")) || opts.some((o) => SHELL_CMD_OPT.test(o))) {
      block(`\`${name}\` given a command string or stdin is not inspectable; run the command directly`);
    }
  }
  if (name === "find" && rest.some((w) => FIND_ACTIONS.has(w))) block("find -exec / -delete / -fprint acts on files the guard cannot list");
  if (WRITERS.has(name)) checkPaths(g, rest, rules.Write, "Write", ti, rules.allowWrite);
  if (WRITERS.has(name) && !CREATORS.has(name)) checkRemoved(g, rest, rules.Write, rules.allowWrite, ti);
  const at = subcommandAt(name, rest);
  const sub = rest[at];
  if (sub !== undefined && isGlobWord(sub)) block(`a ${name} subcommand with a glob (\`${sub}\`) is not inspectable; write it literally`);
  if (name === "yarn" && sub === "npm") {
    const next = rest.slice(at + 1).find((w) => !w.startsWith("-"));
    if (next !== undefined && isGlobWord(next)) block(`a yarn npm subcommand with a glob (\`${next}\`) is not inspectable; write it literally`);
  }
  for (const rule of rules.Exec) {
    const [r0, r1] = rule;
    if (r0 === name && (rule.length === 1 || r1 === sub || (name === "yarn" && sub === "npm" && r1 !== undefined && rest.includes(r1)))) {
      block(`\`${rule.join(" ")}\` is denied by devin/policy.json`);
    }
  }
}

