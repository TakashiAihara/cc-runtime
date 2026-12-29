// Derived from CPython (Parser/lexer/lexer.c, Parser/token.c), Python Software Foundation, PSF License (LICENSES/PSF-LICENSE.txt).
// Modified: translated to TypeScript and reduced to what tokenize.generate_tokens needs.
//
// Python 3.13 の tokenize.generate_tokens(readline) を同じ結果になるように移したもの。
// Python 3.12 からは tokenize も C の字句解析器 (Parser/lexer/lexer.c の extra_tokens の形) で読む。
// ここも lexer.c の tok_get_normal_mode / tok_get_fstring_mode を 1 行ずつ写し、UTF-8 のバイト列の上で同じ順に読む。
//   - f-string は 1 つの STRING ではなく FSTRING_START / FSTRING_MIDDLE / FSTRING_END と、式の部分の token に分かれる
//   - readline は io.StringIO の readline と同じく \n でだけ行を切る (\r は行の中の字)。最後の行に \n が無ければ足して読む
//   - Python が例外を投げる入力 (閉じない文字列、括弧が開いたままの EOF、字下げの食い違い、行継続の後ろの字、
//     NUL、片割れの surrogate、数の書き損じ、f-string の誤りなど) では PyError を投げる。
//     呼び手が `except Exception` で受けていた所は、これを受ければ同じ所で同じように落ちる
//   - f-string の中の `\{` `\}` (raw でないもの) は Python が SyntaxWarning を stderr に出す。onWarning にその行を渡す
// 型の名前は tokenize.tok_name と同じ。字は token の文字列 (TokenInfo.string)。位置 (行・列) は持たない。
import { PyError } from "./py-error.ts";

export type PyToken = { readonly type: string; readonly string: string };

const EOF = -1;
const TABSIZE = 8;
const ALTTABSIZE = 1;
const MAXINDENT = 100;
const MAXLEVEL = 200;
const MAXFSTRINGLEVEL = 150;
const MAX_EXPR_NESTING = 3;

const ch = (s: string): number => s.charCodeAt(0);
const isDigit = (c: number) => c >= 0x30 && c <= 0x39;
const isXDigit = (c: number) => isDigit(c) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
const isIdStart = (c: number) => (c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a) || c === 0x5f || c >= 128;
const isIdChar = (c: number) => isIdStart(c) || isDigit(c);
const toLower = (c: number) => (c >= 0x41 && c <= 0x5a ? c + 32 : c);
// ASCII で印字できるか (Py_UNICODE_ISPRINTABLE をバイトに当てたもの。128 以上はここまで来ない)
const isPrintable = (c: number) => c >= 0x20 && c < 0x7f;

// 2 字・3 字の演算子 (Parser/token.c の _PyToken_TwoChars / _PyToken_ThreeChars)。`<>` は barry_as_bdfl でないので外す
const TWO_CHARS = new Set(["!=", "%=", "&=", "**", "*=", "+=", "-=", "->", "//", "/=", ":=", "<<", "<=", "==", ">=", ">>", "@=", "^=", "|="]);
const THREE_CHARS = new Set(["**=", "...", "//=", "<<=", ">>="]);

type Mode = {
  kind: "regular" | "fstring";
  curlyDepth: number;
  exprStartDepth: number;
  quote: number;
  quoteSize: number;
  raw: boolean;
  fstringStart: number;
  inFormatSpec: boolean;
};

const fresh = (): Mode => ({
  kind: "regular",
  curlyDepth: 0,
  exprStartDepth: 0,
  quote: 0,
  quoteSize: 0,
  raw: false,
  fstringStart: 0,
  inFormatSpec: false,
});

class TokError extends PyError {}

class Lexer {
  private readonly lines: string[];
  private lineIdx = 0;
  private buf: number[] = [];
  private cur = 0;
  private inp = 0;
  private lineStart = 0;
  private start: number | null = null;
  private lineno = 0;
  private done: "ok" | "eof" = "ok";
  private atbol = true;
  private pendin = 0;
  private indent = 0;
  private readonly indstack: number[] = [0];
  private readonly altindstack: number[] = [0];
  private level = 0;
  private readonly parenstack: number[] = [];
  private readonly parenlinenostack: number[] = [];
  private implicitNewline = false;
  private commentNewline = false;
  private readonly modes: Mode[] = [fresh()];
  private modeIdx = 0;

  constructor(
    source: string,
    private readonly onWarning: (line: string) => void,
  ) {
    // io.StringIO(source).readline と同じ切り方 (\n の後ろで切る)
    this.lines = [];
    let at = 0;
    while (at < source.length) {
      const nl = source.indexOf("\n", at);
      const end = nl < 0 ? source.length : nl + 1;
      this.lines.push(source.slice(at, end));
      at = end;
    }
  }

  private fail(msg: string): never {
    throw new TokError("TokenError", msg);
  }

  private get mode(): Mode {
    return this.modes[this.modeIdx] as Mode;
  }

  private underflow(): boolean {
    if (this.lineIdx >= this.lines.length) {
      this.done = "eof";
      return false;
    }
    const line = this.lines[this.lineIdx++] as string;
    // PyUnicode_AsUTF8AndSize が片割れの surrogate で失敗する (decoding_erred → ERRORTOKEN)
    if (!line.isWellFormed()) this.fail("'utf-8' codec can't encode character: surrogates not allowed");
    const bytes = new TextEncoder().encode(line);
    for (const b of bytes) this.buf.push(b);
    this.inp += bytes.length;
    this.implicitNewline = false;
    if (this.buf[this.inp - 1] !== 0x0a) {
      this.buf.push(0x0a);
      this.inp++;
      this.implicitNewline = true;
    }
    this.lineno++;
    return true;
  }

  private nextc(): number {
    for (;;) {
      if (this.cur !== this.inp) return this.buf[this.cur++] as number;
      if (this.done !== "ok") return EOF;
      if (!this.underflow()) {
        this.cur = this.inp;
        return EOF;
      }
      this.lineStart = this.cur;
      for (let i = this.lineStart; i < this.inp; i++) {
        if (this.buf[i] === 0) this.fail("source code cannot contain null bytes");
      }
    }
  }

  private backup(c: number): void {
    if (c !== EOF) this.cur--;
  }

  private text(from: number, to: number): string {
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(new Uint8Array(this.buf.slice(from, to)));
  }

  private tok(type: string, from: number | null, to: number | null): PyToken {
    let s = from === null || to === null ? "" : this.text(from, to);
    // Python-tokenize.c の extra_tokens の手直し
    // NEWLINE は足した改行なら元の字 (改行の前まで。行末の \r だけが残る) のまま
    if (type === "NEWLINE") {
      if (!this.implicitNewline) s = this.buf[this.start ?? 0] === 0x0d ? "\r\n" : "\n";
    } else if (type === "NL" && this.implicitNewline) {
      s = "";
    }
    return { type, string: s };
  }

  /** tok_continuation_line: `\` の後ろは改行だけ。続きの行が無ければ EOF */
  private continuationLine(): number {
    let c = this.nextc();
    if (c === 0x0d) c = this.nextc();
    if (c !== 0x0a) this.fail("unexpected character after line continuation character");
    c = this.nextc();
    if (c === EOF) {
      this.done = "eof";
      this.cur = this.inp;
      this.fail("unexpected EOF in multi-line statement");
    }
    this.backup(c);
    return c;
  }

  private decimalTail(): number {
    let c: number;
    for (;;) {
      do {
        c = this.nextc();
      } while (isDigit(c));
      if (c !== ch("_")) break;
      c = this.nextc();
      if (!isDigit(c)) {
        this.backup(c);
        this.fail("invalid decimal literal");
      }
    }
    return c;
  }

  private warnInvalidEscape(c: number): void {
    this.onWarning(`<string>:${this.lineno}: SyntaxWarning: invalid escape sequence '\\${String.fromCharCode(c)}'\n`);
  }

  next(): PyToken {
    return this.mode.kind === "regular" ? this.normal(this.mode) : this.fstring(this.mode);
  }

  private normal(current: Mode): PyToken {
    let c: number;
    let blankline: boolean;
    // nextline:
    for (;;) {
      this.start = null;
      blankline = false;
      if (this.atbol) {
        let col = 0;
        let altcol = 0;
        this.atbol = false;
        let contLineCol = 0;
        for (;;) {
          c = this.nextc();
          if (c === 0x20) {
            col++;
            altcol++;
          } else if (c === 0x09) {
            col = (Math.trunc(col / TABSIZE) + 1) * TABSIZE;
            altcol = (Math.trunc(altcol / ALTTABSIZE) + 1) * ALTTABSIZE;
          } else if (c === 0x0c) {
            col = altcol = 0;
          } else if (c === 0x5c) {
            contLineCol = contLineCol ? contLineCol : col;
            c = this.continuationLine();
          } else {
            break;
          }
        }
        this.backup(c);
        if (c === ch("#") || c === 0x0a || c === 0x0d) blankline = true;
        if (!blankline && this.level === 0) {
          col = contLineCol ? contLineCol : col;
          altcol = contLineCol ? contLineCol : altcol;
          const top = this.indstack[this.indent] as number;
          if (col === top) {
            if (altcol !== this.altindstack[this.indent]) this.fail("inconsistent use of tabs and spaces in indentation");
          } else if (col > top) {
            if (this.indent + 1 >= MAXINDENT) this.fail("too many levels of indentation");
            if (altcol <= (this.altindstack[this.indent] as number)) this.fail("inconsistent use of tabs and spaces in indentation");
            this.pendin++;
            this.indent++;
            this.indstack[this.indent] = col;
            this.altindstack[this.indent] = altcol;
          } else {
            while (this.indent > 0 && col < (this.indstack[this.indent] as number)) {
              this.pendin--;
              this.indent--;
            }
            if (col !== this.indstack[this.indent]) this.fail("unindent does not match any outer indentation level");
            if (altcol !== this.altindstack[this.indent]) this.fail("inconsistent use of tabs and spaces in indentation");
          }
        }
      }

      this.start = this.cur;
      if (this.pendin !== 0) {
        if (this.pendin < 0) {
          this.pendin++;
          return this.tok("DEDENT", this.cur, this.cur);
        }
        this.pendin--;
        return this.tok("INDENT", this.lineStart, this.cur);
      }

      c = this.nextc();
      this.backup(c);

      // again:
      let gotoAgain = true;
      while (gotoAgain) {
        gotoAgain = false;
        this.start = null;
        do {
          c = this.nextc();
        } while (c === 0x20 || c === 0x09 || c === 0x0c);
        this.start = this.cur - 1;
        const start = this.start;

        if (c === ch("#")) {
          while (c !== EOF && c !== 0x0a && c !== 0x0d) c = this.nextc();
          this.backup(c);
          this.commentNewline = blankline;
          return this.tok("COMMENT", start, this.cur);
        }

        if (c === EOF) {
          if (this.level) this.fail("unexpected EOF in multi-line statement");
          if (this.done !== "eof") this.fail("unknown tokenization error");
          return this.tok("ENDMARKER", null, null);
        }

        // 識別子と、b"" r"" u"" f"" の接頭辞
        let toFstring = false;
        let toLetterQuote = false;
        if (isIdStart(c)) {
          let sawB = false;
          let sawR = false;
          let sawU = false;
          let sawF = false;
          for (;;) {
            if (!(sawB || sawU || sawF) && (c === ch("b") || c === ch("B"))) sawB = true;
            else if (!(sawB || sawU || sawR || sawF) && (c === ch("u") || c === ch("U"))) sawU = true;
            else if (!(sawR || sawU) && (c === ch("r") || c === ch("R"))) sawR = true;
            else if (!(sawF || sawB || sawU) && (c === ch("f") || c === ch("F"))) sawF = true;
            else break;
            c = this.nextc();
            if (c === ch('"') || c === ch("'")) {
              if (sawF) toFstring = true;
              else toLetterQuote = true;
              break;
            }
          }
          if (!toFstring && !toLetterQuote) {
            while (isIdChar(c)) c = this.nextc();
            this.backup(c);
            return this.tok("NAME", start, this.cur);
          }
        }

        if (!toFstring && !toLetterQuote) {
          if (c === 0x0d) c = this.nextc();

          if (c === 0x0a) {
            this.atbol = true;
            if (blankline || this.level > 0) {
              if (this.commentNewline) this.commentNewline = false;
              return this.tok("NL", start, this.cur);
            }
            if (this.commentNewline) {
              this.commentNewline = false;
              return this.tok("NL", start, this.cur);
            }
            return this.tok("NEWLINE", start, this.cur - 1);
          }

          let number = false;
          let state: "int" | "fraction" | "exponent" | "imaginary" | "end" = "end";
          if (c === ch(".")) {
            c = this.nextc();
            if (isDigit(c)) {
              number = true;
              state = "fraction";
            } else if (c === ch(".")) {
              c = this.nextc();
              if (c === ch(".")) return this.tok("OP", start, this.cur);
              this.backup(c);
              this.backup(ch("."));
              return this.tok("OP", start, this.cur);
            } else {
              this.backup(c);
              return this.tok("OP", start, this.cur);
            }
          } else if (isDigit(c)) {
            number = true;
            state = "int";
          }

          if (number) {
            c = this.number(c, state);
            this.backup(c);
            return this.tok("NUMBER", start, this.cur);
          }
        }

        // f_string_quote:
        // 識別子の節から letter_quote へ飛んだもの (r"" b"" u"") はここを通らない
        if (toFstring) {
          const quote = c;
          let quoteSize = 1;
          const afterQuote = this.nextc();
          if (afterQuote === quote) {
            const afterAfter = this.nextc();
            if (afterAfter === quote) quoteSize = 3;
            else {
              this.backup(afterAfter);
              this.backup(afterQuote);
            }
          }
          if (afterQuote !== quote) this.backup(afterQuote);
          if (this.modeIdx + 1 >= MAXFSTRINGLEVEL) this.fail("too many nested f-strings");
          const m = fresh();
          m.kind = "fstring";
          m.quote = quote;
          m.quoteSize = quoteSize;
          m.fstringStart = start;
          const first = this.buf[start] as number;
          m.raw = first === ch("f") || first === ch("F") ? toLower(this.buf[start + 1] as number) === ch("r") : true;
          m.curlyDepth = 0;
          m.exprStartDepth = -1;
          this.modeIdx++;
          this.modes[this.modeIdx] = m;
          return this.tok("FSTRING_START", start, this.cur);
        }

        // letter_quote:
        if (c === ch("'") || c === ch('"')) {
          const quote = c;
          let quoteSize = 1;
          let endQuoteSize = 0;
          c = this.nextc();
          if (c === quote) {
            c = this.nextc();
            if (c === quote) quoteSize = 3;
            else endQuoteSize = 1;
          }
          if (c !== quote) this.backup(c);
          while (endQuoteSize !== quoteSize) {
            c = this.nextc();
            if (c === EOF || (quoteSize === 1 && c === 0x0a)) {
              if (this.modeIdx > 0) {
                const m = this.mode;
                if (m.quote === quote && m.quoteSize === quoteSize) this.fail("f-string: expecting '}'");
              }
              this.fail(quoteSize === 3 ? "unterminated triple-quoted string literal" : "unterminated string literal");
            }
            if (c === quote) endQuoteSize += 1;
            else {
              endQuoteSize = 0;
              if (c === 0x5c) {
                c = this.nextc();
                if (c === 0x0d) c = this.nextc();
              }
            }
          }
          return this.tok("STRING", start, this.cur);
        }

        if (c === 0x5c) {
          this.continuationLine();
          gotoAgain = true;
          continue;
        }

        // f-string の式の中の : } ! {
        const isPunct = c === ch(":") || c === ch("}") || c === ch("!") || c === ch("{");
        if (isPunct && this.modeIdx > 0 && current.exprStartDepth >= 0) {
          const cursor = current.curlyDepth - (c !== ch("{") ? 1 : 0);
          if (c === ch(":") && cursor === current.exprStartDepth) {
            current.kind = "fstring";
            current.inFormatSpec = true;
            return this.tok("OP", start, this.cur);
          }
        }

        {
          const c2 = this.nextc();
          if (c2 !== EOF && TWO_CHARS.has(String.fromCharCode(c, c2))) {
            const c3 = this.nextc();
            if (c3 !== EOF && THREE_CHARS.has(String.fromCharCode(c, c2, c3))) {
              // 3 字の演算子
            } else this.backup(c3);
            return this.tok("OP", start, this.cur);
          }
          this.backup(c2);
        }

        switch (c) {
          case ch("("):
          case ch("["):
          case ch("{"):
            if (this.level >= MAXLEVEL) this.fail("too many nested parentheses");
            this.parenstack[this.level] = c;
            this.parenlinenostack[this.level] = this.lineno;
            this.level++;
            if (this.modeIdx > 0) current.curlyDepth++;
            break;
          case ch(")"):
          case ch("]"):
          case ch("}"):
            if (this.modeIdx > 0 && !current.curlyDepth && c === ch("}")) this.fail("f-string: single '}' is not allowed");
            if (this.level > 0) this.level--;
            if (this.modeIdx > 0) {
              current.curlyDepth--;
              if (current.curlyDepth < 0) this.fail(`f-string: unmatched '${String.fromCharCode(c)}'`);
              if (c === ch("}") && current.curlyDepth === current.exprStartDepth) {
                current.exprStartDepth--;
                current.kind = "fstring";
                current.inFormatSpec = false;
              }
            }
            break;
          default:
            break;
        }

        if (!isPrintable(c)) this.fail(`invalid non-printable character U+${c.toString(16).toUpperCase().padStart(4, "0")}`);

        return this.tok("OP", start, this.cur);
      }
    }
  }

  /** 数の続き (lexer.c の Number の節)。読み終えた次の字を返す (呼び手が backup する) */
  private number(c0: number, from: "int" | "fraction" | "exponent" | "imaginary" | "end"): number {
    let c = c0;
    let state = from;
    if (state === "int") {
      if (c === ch("0")) {
        c = this.nextc();
        if (c === ch("x") || c === ch("X")) {
          c = this.nextc();
          do {
            if (c === ch("_")) c = this.nextc();
            if (!isXDigit(c)) {
              this.backup(c);
              this.fail("invalid hexadecimal literal");
            }
            do {
              c = this.nextc();
            } while (isXDigit(c));
          } while (c === ch("_"));
          return c;
        }
        if (c === ch("o") || c === ch("O")) {
          c = this.nextc();
          do {
            if (c === ch("_")) c = this.nextc();
            if (c < ch("0") || c >= ch("8")) {
              if (isDigit(c)) this.fail(`invalid digit '${String.fromCharCode(c)}' in octal literal`);
              this.backup(c);
              this.fail("invalid octal literal");
            }
            do {
              c = this.nextc();
            } while (ch("0") <= c && c < ch("8"));
          } while (c === ch("_"));
          if (isDigit(c)) this.fail(`invalid digit '${String.fromCharCode(c)}' in octal literal`);
          return c;
        }
        if (c === ch("b") || c === ch("B")) {
          c = this.nextc();
          do {
            if (c === ch("_")) c = this.nextc();
            if (c !== ch("0") && c !== ch("1")) {
              if (isDigit(c)) this.fail(`invalid digit '${String.fromCharCode(c)}' in binary literal`);
              this.backup(c);
              this.fail("invalid binary literal");
            }
            do {
              c = this.nextc();
            } while (c === ch("0") || c === ch("1"));
          } while (c === ch("_"));
          if (isDigit(c)) this.fail(`invalid digit '${String.fromCharCode(c)}' in binary literal`);
          return c;
        }
        // 0 の並び (古い 8 進は extra_tokens では咎めない)
        for (;;) {
          if (c === ch("_")) {
            c = this.nextc();
            if (!isDigit(c)) {
              this.backup(c);
              this.fail("invalid decimal literal");
            }
          }
          if (c !== ch("0")) break;
          c = this.nextc();
        }
        if (isDigit(c)) c = this.decimalTail();
        if (c === ch(".")) {
          c = this.nextc();
          state = "fraction";
        } else if (c === ch("e") || c === ch("E")) {
          state = "exponent";
        } else if (c === ch("j") || c === ch("J")) {
          state = "imaginary";
        } else {
          return c;
        }
      } else {
        c = this.decimalTail();
        if (c === ch(".")) {
          c = this.nextc();
          state = "fraction";
        } else state = "end";
      }
    }
    if (state === "fraction") {
      if (isDigit(c)) c = this.decimalTail();
      state = "end";
    }
    if (state === "end") {
      if (c === ch("e") || c === ch("E")) state = "exponent";
      else if (c === ch("j") || c === ch("J")) state = "imaginary";
      else return c;
    }
    if (state === "exponent") {
      const e = c;
      c = this.nextc();
      if (c === ch("+") || c === ch("-")) {
        c = this.nextc();
        if (!isDigit(c)) {
          this.backup(c);
          this.fail("invalid decimal literal");
        }
      } else if (!isDigit(c)) {
        // `1e` の e は数に入れない
        this.backup(c);
        return e;
      }
      c = this.decimalTail();
      if (c === ch("j") || c === ch("J")) state = "imaginary";
      else return c;
    }
    // imaginary
    return this.nextc();
  }

  private fstring(current: Mode): PyToken {
    let endQuoteSize = 0;
    let unicodeEscape = false;
    this.start = this.cur;
    const start = this.start;

    const startChar = this.nextc();
    if (startChar === ch("{")) {
      const peek1 = this.nextc();
      this.backup(peek1);
      this.backup(startChar);
      if (peek1 !== ch("{")) {
        current.exprStartDepth++;
        if (current.exprStartDepth >= MAX_EXPR_NESTING) this.fail("f-string: expressions nested too deeply");
        this.mode.kind = "regular";
        return this.normal(current);
      }
    } else {
      this.backup(startChar);
    }

    let atEnd = true;
    for (let i = 0; i < current.quoteSize; i++) {
      const q = this.nextc();
      if (q !== current.quote) {
        this.backup(q);
        atEnd = false;
        break;
      }
    }
    if (atEnd) {
      this.modeIdx--;
      return this.tok("FSTRING_END", start, this.cur);
    }

    // f_string_middle:
    while (endQuoteSize !== current.quoteSize) {
      const c = this.nextc();
      const inFormatSpec = current.inFormatSpec && current.exprStartDepth >= 0;
      if (c === EOF || (current.quoteSize === 1 && c === 0x0a)) {
        if (inFormatSpec && c === 0x0a) {
          if (current.quoteSize === 1) this.fail("f-string: newlines are not allowed in format specifiers for single quoted f-strings");
          this.backup(c);
          this.mode.kind = "regular";
          current.inFormatSpec = false;
          return this.tok("FSTRING_MIDDLE", start, this.cur);
        }
        this.fail(current.quoteSize === 3 ? "unterminated triple-quoted f-string literal" : "unterminated f-string literal");
      }
      if (c === current.quote) {
        endQuoteSize += 1;
        continue;
      }
      endQuoteSize = 0;

      if (c === ch("{")) {
        const peek = this.nextc();
        if (peek !== ch("{") || inFormatSpec) {
          this.backup(peek);
          this.backup(c);
          current.exprStartDepth++;
          if (current.exprStartDepth >= MAX_EXPR_NESTING) this.fail("f-string: expressions nested too deeply");
          this.mode.kind = "regular";
          current.inFormatSpec = false;
          return this.tok("FSTRING_MIDDLE", start, this.cur);
        }
        return this.tok("FSTRING_MIDDLE", start, this.cur - 1);
      }
      if (c === ch("}")) {
        if (unicodeEscape) return this.tok("FSTRING_MIDDLE", start, this.cur);
        const peek = this.nextc();
        if (peek === ch("}") && !inFormatSpec && current.curlyDepth === 0) {
          return this.tok("FSTRING_MIDDLE", start, this.cur - 1);
        }
        this.backup(peek);
        this.backup(c);
        this.mode.kind = "regular";
        current.inFormatSpec = false;
        return this.tok("FSTRING_MIDDLE", start, this.cur);
      }
      if (c === 0x5c) {
        let peek = this.nextc();
        if (peek === 0x0d) peek = this.nextc();
        if (peek === ch("{") || peek === ch("}")) {
          if (!current.raw) this.warnInvalidEscape(peek);
          this.backup(peek);
          continue;
        }
        if (!current.raw && peek === ch("N")) {
          peek = this.nextc();
          if (peek === ch("{")) unicodeEscape = true;
          else this.backup(peek);
        }
      }
    }
    for (let i = 0; i < current.quoteSize; i++) this.backup(current.quote);
    return this.tok("FSTRING_MIDDLE", start, this.cur);
  }
}

/**
 * tokenize.generate_tokens(io.StringIO(source).readline) を全部読んだ token の並び。
 * Python が途中で例外を投げる入力では PyError を投げる (それまでに出た SyntaxWarning は onWarning に渡し済み)
 */
export function pyGenerateTokens(source: string, onWarning: (line: string) => void = () => {}): PyToken[] {
  const lx = new Lexer(source, onWarning);
  const out: PyToken[] = [];
  for (;;) {
    const t = lx.next();
    out.push(t);
    if (t.type === "ENDMARKER") return out;
  }
}
