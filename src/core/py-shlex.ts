// Python の shlex.shlex (posix=True、Python 3.13) の字句解析を同じ結果になるように移したもの。
// `shlex.shlex(text, posix=True, punctuation_chars=...)` に whitespace_split・commenters を設定して
// `for tok in lex` で回したときの token の並びを返す。
//   - 空白は ' \t\r\n' だけ (他の Unicode の空白は語の字)。whitespace で差し替えられる
//   - 引用符は ' と "、エスケープは \ (" の中では \ は " と \ の前でだけ効く)
//   - punctuation_chars の字 (既定 `();<>|&`) の並びは 1 つの token。引用やエスケープで包んだ同じ字も同じ token になる
//     (呼ぶ側で区別が要るなら、先に字を置き換えておく)
//   - 閉じない引用符は "No closing quotation"、末尾の \ は "No escaped character" の ValueError
import { PyError } from "./py-error.ts";

export type ShlexOptions = {
  /** punctuation_chars。true は `();<>|&`、false か空は無し */
  punctuationChars?: boolean | string;
  /** whitespace_split (既定 false) */
  whitespaceSplit?: boolean;
  /** commenters (既定 '#') */
  commenters?: string;
  /** whitespace (既定 ' \t\r\n')。lexer.whitespace を差し替えたときの値 */
  whitespace?: string;
};

const BASE_WORDCHARS =
  "abcdfeghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_" +
  "ßàáâãäåæçèéêëìíîïðñòóôõöøùúûüýþÿÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝÞ";
const WHITESPACE = " \t\r\n";
const QUOTES = "'\"";
const ESCAPE = "\\";
const ESCAPED_QUOTES = '"';

/** `for tok in shlex.shlex(text, posix=True, ...)` の token の並び */
export function shlexTokens(text: string, opts: ShlexOptions = {}): string[] {
  const punct = opts.punctuationChars === true ? "();<>|&" : opts.punctuationChars || "";
  const whitespaceSplit = opts.whitespaceSplit ?? false;
  const commenters = opts.commenters ?? "#";
  const ws = opts.whitespace ?? WHITESPACE;
  let wordchars = BASE_WORDCHARS;
  if (punct !== "") wordchars = Array.from(`${wordchars}~-./*?=`).filter((c) => !punct.includes(c)).join("");
  const has = (set: string, c: string) => c !== "" && set.includes(c);

  const chars = Array.from(text);
  let at = 0;
  const pushback: string[] = [];
  const tokenPushback: string[] = [];
  const read = (): string => {
    if (punct !== "" && pushback.length > 0) return pushback.pop() ?? "";
    return at < chars.length ? (chars[at++] ?? "") : "";
  };
  const readline = () => {
    while (at < chars.length) if (chars[at++] === "\n") break;
  };

  // state: ' ' | 'a' | 'c' | 引用符 | エスケープ | null (終わり)。read_token の呼び出しをまたいで持ち越す
  let state: string | null = " ";
  const readToken = (): string | null => {
    let quoted = false;
    let escapedstate = " ";
    let token = "";
    for (;;) {
      const next = read();
      if (state === null) {
        token = "";
        break;
      } else if (state === " ") {
        if (next === "") {
          state = null;
          break;
        } else if (has(ws, next)) {
          if (token !== "" || quoted) break;
          continue;
        } else if (has(commenters, next)) {
          readline();
        } else if (has(ESCAPE, next)) {
          escapedstate = "a";
          state = next;
        } else if (has(wordchars, next)) {
          token = next;
          state = "a";
        } else if (has(punct, next)) {
          token = next;
          state = "c";
        } else if (has(QUOTES, next)) {
          state = next;
        } else if (whitespaceSplit) {
          token = next;
          state = "a";
        } else {
          token = next;
          if (token !== "" || quoted) break;
          continue;
        }
      } else if (has(QUOTES, state)) {
        quoted = true;
        if (next === "") throw new PyError("ValueError", "No closing quotation");
        if (next === state) {
          state = "a";
        } else if (has(ESCAPE, next) && has(ESCAPED_QUOTES, state)) {
          escapedstate = state;
          state = next;
        } else {
          token += next;
        }
      } else if (has(ESCAPE, state)) {
        if (next === "") throw new PyError("ValueError", "No escaped character");
        // 引用符の中では、引用符そのものとエスケープの字だけがエスケープできる
        if (has(QUOTES, escapedstate) && next !== state && next !== escapedstate) token += state;
        token += next;
        state = escapedstate;
      } else if (state === "a" || state === "c") {
        if (next === "") {
          state = null;
          break;
        } else if (has(ws, next)) {
          state = " ";
          if (token !== "" || quoted) break;
          continue;
        } else if (has(commenters, next)) {
          readline();
          state = " ";
          if (token !== "" || quoted) break;
          continue;
        } else if (state === "c") {
          if (has(punct, next)) token += next;
          else {
            if (!has(ws, next)) pushback.push(next);
            state = " ";
            break;
          }
        } else if (has(QUOTES, next)) {
          state = next;
        } else if (has(ESCAPE, next)) {
          escapedstate = "a";
          state = next;
        } else if (has(wordchars, next) || has(QUOTES, next) || (whitespaceSplit && !has(punct, next))) {
          token += next;
        } else {
          // punctuation_chars があれば 1 字として戻し、無ければその字を次の token として戻す (Python の pushback.appendleft)
          if (punct !== "") pushback.push(next);
          else tokenPushback.unshift(next);
          state = " ";
          if (token !== "" || quoted) break;
          continue;
        }
      }
    }
    if (!quoted && token === "") return null;
    return token;
  };

  const out: string[] = [];
  for (;;) {
    const tok = tokenPushback.length > 0 ? (tokenPushback.shift() ?? null) : readToken();
    if (tok === null) break;
    out.push(tok);
  }
  return out;
}
