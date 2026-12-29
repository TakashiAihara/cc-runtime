// Python 3.13 の tokenize.generate_tokens と同じ token の並びと、同じ所で投げること (src/core/py-tokenize.ts)。
// block-python-heredoc-replace が本文の `.replace(` を数えるのに使う。期待値は
// `[(tok_name[t.type], t.string) for t in tokenize.generate_tokens(io.StringIO(src).readline)]` を取ったもので、
// CASES に最初に並べた分は python3.13、CASES.push で足した分と末尾の上限の 3 件は python3.12 (3.12.13) の結果。
// SyntaxWarning は stderr に出た行。投げるものの error は実装が投げる PyError の文言。Python の文言と違うのは、
// 末尾の (detected at line N) が無いことと、閉じない三重引用符、片割れの surrogate。
import { expect, test } from "bun:test";
import { PyError } from "../../src/core/py-error.ts";
import { pyGenerateTokens } from "../../src/core/py-tokenize.ts";

type Want = { tokens?: [string, string][]; error?: string; warnings: string };

const CASES: [string, string, Want][] = [
  ["\u6587\u306e\u4e2d\u306e .replace( \u547c\u3073\u51fa\u3057", "s = s.replace('a', 'b')\n", {"tokens": [["NAME", "s"], ["OP", "="], ["NAME", "s"], ["OP", "."], ["NAME", "replace"], ["OP", "("], ["STRING", "'a'"], ["OP", ","], ["STRING", "'b'"], ["OP", ")"], ["NEWLINE", "\n"], ["ENDMARKER", ""]], "warnings": ""}],
  ["\u62ec\u5f27\u306e\u4e2d\u306e\u6539\u884c\u3068\u30b3\u30e1\u30f3\u30c8\u306f NL \u3068 COMMENT", "s=(s.replace  # c\n  ('a','b'))\n", {"tokens": [["NAME", "s"], ["OP", "="], ["OP", "("], ["NAME", "s"], ["OP", "."], ["NAME", "replace"], ["COMMENT", "# c"], ["NL", "\n"], ["OP", "("], ["STRING", "'a'"], ["OP", ","], ["STRING", "'b'"], ["OP", ")"], ["OP", ")"], ["NEWLINE", "\n"], ["ENDMARKER", ""]], "warnings": ""}],
  ["\u62ec\u5f27\u306e\u5916\u306e\u6539\u884c\u306f NEWLINE\u3001\u6700\u5f8c\u306e\u884c\u306e\u8db3\u3057\u305f\u6539\u884c\u306f\u7a7a\u306e NEWLINE", "f = s.replace\n('a', 'b')", {"tokens": [["NAME", "f"], ["OP", "="], ["NAME", "s"], ["OP", "."], ["NAME", "replace"], ["NEWLINE", "\n"], ["OP", "("], ["STRING", "'a'"], ["OP", ","], ["STRING", "'b'"], ["OP", ")"], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["f-string \u306e\u5f0f\u306f token \u306b\u5206\u304b\u308c\u308b", "x = f\"{s.replace('a', 'b')}\"", {"tokens": [["NAME", "x"], ["OP", "="], ["FSTRING_START", "f\""], ["OP", "{"], ["NAME", "s"], ["OP", "."], ["NAME", "replace"], ["OP", "("], ["STRING", "'a'"], ["OP", ","], ["STRING", "'b'"], ["OP", ")"], ["OP", "}"], ["FSTRING_END", "\""], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["f-string \u306e\u5730\u306e\u6587\u30fb\u5909\u63db\u30fb\u66f8\u5f0f\u306e\u5165\u308c\u5b50", "x = f\"x.replace(y) {s!r:>{w}}\"", {"tokens": [["NAME", "x"], ["OP", "="], ["FSTRING_START", "f\""], ["FSTRING_MIDDLE", "x.replace(y) "], ["OP", "{"], ["NAME", "s"], ["OP", "!"], ["NAME", "r"], ["OP", ":"], ["FSTRING_MIDDLE", ">"], ["OP", "{"], ["NAME", "w"], ["OP", "}"], ["FSTRING_MIDDLE", ""], ["OP", "}"], ["FSTRING_END", "\""], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["f-string \u306e {{ }}", "x = f'{{a}}'", {"tokens": [["NAME", "x"], ["OP", "="], ["FSTRING_START", "f'"], ["FSTRING_MIDDLE", "{"], ["FSTRING_MIDDLE", "a}"], ["FSTRING_END", "'"], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["raw \u3067\u306a\u3044 f-string \u306e \\{ \u306f SyntaxWarning", "x = rf\"\\{s}\" + f\"\\{s}\"", {"tokens": [["NAME", "x"], ["OP", "="], ["FSTRING_START", "rf\""], ["FSTRING_MIDDLE", "\\"], ["OP", "{"], ["NAME", "s"], ["OP", "}"], ["FSTRING_END", "\""], ["OP", "+"], ["FSTRING_START", "f\""], ["FSTRING_MIDDLE", "\\"], ["OP", "{"], ["NAME", "s"], ["OP", "}"], ["FSTRING_END", "\""], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": "<string>:1: SyntaxWarning: invalid escape sequence '\\{'\n"}],
  ["\u6539\u884c\u3067\u306a\u3044 \\r \u306f\u6b21\u306e\u5b57\u3068 1 \u3064\u306e OP", "a\rb", {"tokens": [["NAME", "a"], ["OP", "\rb"], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["\u5b57\u4e0b\u3052\u3068\u5b57\u4e0b\u3052\u623b\u3057", "if x:\n\tpass\n", {"tokens": [["NAME", "if"], ["NAME", "x"], ["OP", ":"], ["NEWLINE", "\n"], ["INDENT", "\t"], ["NAME", "pass"], ["NEWLINE", "\n"], ["DEDENT", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["\u5148\u982d\u306e\u5b57\u4e0b\u3052", "  a\n", {"tokens": [["INDENT", "  "], ["NAME", "a"], ["NEWLINE", "\n"], ["DEDENT", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["\u30b3\u30e1\u30f3\u30c8\u3060\u3051\u306e\u884c", "#c", {"tokens": [["COMMENT", "#c"], ["NL", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["\u7a7a", "", {"tokens": [["ENDMARKER", ""]], "warnings": ""}],
  ["...", "...", {"tokens": [["OP", "..."], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["\u6570\u306e\u66f8\u304d\u65b9", "1e5j 0x_f 0o7 0b1 1_000.5e-3", {"tokens": [["NUMBER", "1e5j"], ["NUMBER", "0x_f"], ["NUMBER", "0o7"], ["NUMBER", "0b1"], ["NUMBER", "1_000.5e-3"], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["\u9589\u3058\u306a\u3044\u6587\u5b57\u5217", "x = \"unterminated", {"error": "unterminated string literal", "warnings": ""}],
  ["\u9589\u3058\u306a\u3044\u4e09\u91cd\u5f15\u7528\u7b26", "x = '''abc", {"error": "unterminated triple-quoted string literal", "warnings": ""}],
  ["\u62ec\u5f27\u304c\u958b\u3044\u305f\u307e\u307e\u306e EOF", "(a", {"error": "unexpected EOF in multi-line statement", "warnings": ""}],
  ["\u5b57\u4e0b\u3052\u306e\u98df\u3044\u9055\u3044", "if x:\n  a\n b\n", {"error": "unindent does not match any outer indentation level", "warnings": ""}],
  ["\u884c\u7d99\u7d9a\u306e\u5f8c\u308d\u306e\u5b57", "a \\ b", {"error": "unexpected character after line continuation character", "warnings": ""}],
  ["f-string \u306e\u9589\u3058\u306a\u3044 {", "f\"{x\"", {"error": "f-string: expecting '}'", "warnings": ""}],
  ["f-string \u306e 1 \u3064\u3060\u3051\u306e }", "f\"}\"", {"error": "f-string: single '}' is not allowed", "warnings": ""}],
  ["NUL", "a\u0000b", {"error": "source code cannot contain null bytes", "warnings": ""}],
  ["\u5370\u5b57\u3067\u304d\u306a\u3044\u5b57", "a\u000bb", {"error": "invalid non-printable character U+000B", "warnings": ""}],
  ["16 \u9032\u306e\u66f8\u304d\u640d\u3058", "0x", {"error": "invalid hexadecimal literal", "warnings": ""}],
  ["_ \u306e\u91cd\u306a\u308a", "1__0", {"error": "invalid decimal literal", "warnings": ""}],
  ["\u7247\u5272\u308c\u306e surrogate", "x = '\ud800'", {"error": "'utf-8' codec can't encode character: surrogates not allowed", "warnings": ""}],
  ["ASCII \u4ee5\u5916\u306f\u8b58\u5225\u5b50\u306e\u5b57 (BOM \u3082)", "\u00e9 = '\u3042'\ufeff", {"tokens": [["NAME", "\u00e9"], ["OP", "="], ["STRING", "'\u3042'"], ["NAME", "\ufeff"], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}]
];

// 分岐の境目。期待値は python3.12 (3.12.13) で同じ式を取ったもの
CASES.push(
  ["CRLF の行の NEWLINE は \\r\\n、改行の無い最後の行の \\r はそのまま", "a\r\nb\r", {"tokens": [["NAME", "a"], ["NEWLINE", "\r\n"], ["NAME", "b"], ["NEWLINE", "\r"], ["ENDMARKER", ""]], "warnings": ""}],
  ["行継続は次の行を同じ文につなぐ (\\n と \\r\\n)", "a \\\nb \\\r\nc", {"tokens": [["NAME", "a"], ["NAME", "b"], ["NAME", "c"], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["行継続の後に行が無ければ投げる", "a \\\n", {"error": "unexpected EOF in multi-line statement", "warnings": ""}],
  ["字下げの中の行継続は、\\ までの桁を字下げにする", "if x:\n    \\\n  a\n    b\n", {"tokens": [["NAME", "if"], ["NAME", "x"], ["OP", ":"], ["NEWLINE", "\n"], ["INDENT", "  "], ["NAME", "a"], ["NEWLINE", "\n"], ["NAME", "b"], ["NEWLINE", "\n"], ["DEDENT", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["行頭の \\ だけの行は、次の行の桁が字下げになる", "if x:\n\\\n    pass\n", {"tokens": [["NAME", "if"], ["NAME", "x"], ["OP", ":"], ["NEWLINE", "\n"], ["INDENT", "    "], ["NAME", "pass"], ["NEWLINE", "\n"], ["DEDENT", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["行の途中の formfeed は空白", "a \fb", {"tokens": [["NAME", "a"], ["NAME", "b"], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["字下げの formfeed は桁を 0 に戻す", "  \fa\n", {"tokens": [["NAME", "a"], ["NEWLINE", "\n"], ["ENDMARKER", ""]], "warnings": ""}],
  ["字下げのタブは次の 8 の倍数まで進む", "if x:\n \ta\n\t b\n", {"error": "inconsistent use of tabs and spaces in indentation", "warnings": ""}],
  ["同じ桁でもタブと空白の数え方が違えば投げる", "if x:\n\ta\n        b\n", {"error": "inconsistent use of tabs and spaces in indentation", "warnings": ""}],
  ["桁が深くてもタブの数え方で浅ければ投げる", "if x:\n      if y:\n\tz\n", {"error": "inconsistent use of tabs and spaces in indentation", "warnings": ""}],
  ["戻った先とタブの数え方が違えば投げる", "if a:\n        if b:\n            c\n\tz\n", {"error": "inconsistent use of tabs and spaces in indentation", "warnings": ""}],
  ["2 段戻れば DEDENT が 2 つ", "if a:\n if b:\n  c\nd\n", {"tokens": [["NAME", "if"], ["NAME", "a"], ["OP", ":"], ["NEWLINE", "\n"], ["INDENT", " "], ["NAME", "if"], ["NAME", "b"], ["OP", ":"], ["NEWLINE", "\n"], ["INDENT", "  "], ["NAME", "c"], ["NEWLINE", "\n"], ["DEDENT", ""], ["DEDENT", ""], ["NAME", "d"], ["NEWLINE", "\n"], ["ENDMARKER", ""]], "warnings": ""}],
  ["空行・コメントだけの行・CRLF の空行は字下げを変えない", "if x:\n  a\n\n# c\n\r\n  b\n", {"tokens": [["NAME", "if"], ["NAME", "x"], ["OP", ":"], ["NEWLINE", "\n"], ["INDENT", "  "], ["NAME", "a"], ["NEWLINE", "\n"], ["NL", "\n"], ["COMMENT", "# c"], ["NL", "\n"], ["NL", "\r\n"], ["NAME", "b"], ["NEWLINE", "\n"], ["DEDENT", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["括弧の中の行は字下げを見ない", "if x:\n  (\na)\n", {"tokens": [["NAME", "if"], ["NAME", "x"], ["OP", ":"], ["NEWLINE", "\n"], ["INDENT", "  "], ["OP", "("], ["NL", "\n"], ["NAME", "a"], ["OP", ")"], ["NEWLINE", "\n"], ["DEDENT", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["括弧の中のコメント行の後でも、閉じた後の改行は NEWLINE", "(\n#c\n)\n", {"tokens": [["OP", "("], ["NL", "\n"], ["COMMENT", "#c"], ["NL", "\n"], ["OP", ")"], ["NEWLINE", "\n"], ["ENDMARKER", ""]], "warnings": ""}],
  ["コメント行の次の文の改行は NEWLINE", "#c\na\n", {"tokens": [["COMMENT", "#c"], ["NL", "\n"], ["NAME", "a"], ["NEWLINE", "\n"], ["ENDMARKER", ""]], "warnings": ""}],
  ["行末のコメントは \\r の前で終わる", "a #c\r\nb", {"tokens": [["NAME", "a"], ["COMMENT", "#c"], ["NEWLINE", "\r\n"], ["NAME", "b"], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  [". と .. と小数の頭の .", "..x .5 . a", {"tokens": [["OP", "."], ["OP", "."], ["NAME", "x"], ["NUMBER", ".5"], ["OP", "."], ["NAME", "a"], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["b r u の接頭辞と大文字の組は STRING", "rb'x' br'x' Rb'x' bR'x' B'x' U'x' R'x'", {"tokens": [["STRING", "rb'x'"], ["STRING", "br'x'"], ["STRING", "Rb'x'"], ["STRING", "bR'x'"], ["STRING", "B'x'"], ["STRING", "U'x'"], ["STRING", "R'x'"], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["重ねられない接頭辞の組は NAME と STRING に分かれる", "bb'x' ub'x' fb'x' bu'x' uu'x' ru'x' fu'x' rr'x' ur'x' ff'x' bf'x' uf'x'", {"tokens": [["NAME", "bb"], ["STRING", "'x'"], ["NAME", "ub"], ["STRING", "'x'"], ["NAME", "fb"], ["STRING", "'x'"], ["NAME", "bu"], ["STRING", "'x'"], ["NAME", "uu"], ["STRING", "'x'"], ["NAME", "ru"], ["STRING", "'x'"], ["NAME", "fu"], ["STRING", "'x'"], ["NAME", "rr"], ["STRING", "'x'"], ["NAME", "ur"], ["STRING", "'x'"], ["NAME", "ff"], ["STRING", "'x'"], ["NAME", "bf"], ["STRING", "'x'"], ["NAME", "uf"], ["STRING", "'x'"], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["空の文字列と空の三重引用符", "'' \"\" ''''''", {"tokens": [["STRING", "''"], ["STRING", "\"\""], ["STRING", "''''''"], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["三重引用符の中の 1 つ 2 つの引用符では閉じない", "\"\"\"\"a\"b\"\"c\"\"\"", {"tokens": [["STRING", "\"\"\"\"a\"b\"\"c\"\"\""], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["\\ の後の改行 (\\n と \\r\\n) は一重引用符の文字列を続ける", "'a\\\nb' 'a\\\r\nb'", {"tokens": [["STRING", "'a\\\nb'"], ["STRING", "'a\\\r\nb'"], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["一重引用符の文字列は改行をまたげない", "'a\n'", {"error": "unterminated string literal", "warnings": ""}],
  ["三重引用符の文字列は改行をまたぐ", "'''a\nb'''", {"tokens": [["STRING", "'''a\nb'''"], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["空の f-string", "f''", {"tokens": [["FSTRING_START", "f'"], ["FSTRING_END", "'"], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["三重引用符の f-string の中の引用符", "f\"\"\" a \"\" b \"\"\"", {"tokens": [["FSTRING_START", "f\"\"\""], ["FSTRING_MIDDLE", " a \"\" b "], ["FSTRING_END", "\"\"\""], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["三重引用符の f-string の地の文の改行と引用符", "f'''a\n{b}\n''c'''", {"tokens": [["FSTRING_START", "f'''"], ["FSTRING_MIDDLE", "a\n"], ["OP", "{"], ["NAME", "b"], ["OP", "}"], ["FSTRING_MIDDLE", "\n''c"], ["FSTRING_END", "'''"], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["三重引用符の f-string の書式指定は改行をまたぐ", "f'''{a:x\ny}'''", {"tokens": [["FSTRING_START", "f'''"], ["OP", "{"], ["NAME", "a"], ["OP", ":"], ["FSTRING_MIDDLE", "x\ny"], ["OP", "}"], ["FSTRING_END", "'''"], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["一重引用符の f-string は改行をまたげない", "f'a\n'", {"error": "unterminated f-string literal", "warnings": ""}],
  ["閉じない三重引用符の f-string", "f'''a", {"error": "unterminated triple-quoted f-string literal", "warnings": ""}],
  ["書式指定を閉じた後の }} は地の文の }", "f\"{a:x}}}\"", {"tokens": [["FSTRING_START", "f\""], ["OP", "{"], ["NAME", "a"], ["OP", ":"], ["FSTRING_MIDDLE", "x"], ["OP", "}"], ["FSTRING_MIDDLE", "}"], ["FSTRING_END", "\""], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["入れ子の式を持つ書式指定を閉じた後の }}", "f\"{a:{b}}}}\"", {"tokens": [["FSTRING_START", "f\""], ["OP", "{"], ["NAME", "a"], ["OP", ":"], ["OP", "{"], ["NAME", "b"], ["OP", "}"], ["FSTRING_MIDDLE", ""], ["OP", "}"], ["FSTRING_MIDDLE", "}"], ["FSTRING_END", "\""], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["\\N{...} は地の文のまま", "f\"\\N{BULLET}\"", {"tokens": [["FSTRING_START", "f\""], ["FSTRING_MIDDLE", "\\N{BULLET}"], ["FSTRING_END", "\""], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["{ の続かない \\N の後の { は式", "f\"\\Na{b}\"", {"tokens": [["FSTRING_START", "f\""], ["FSTRING_MIDDLE", "\\Na"], ["OP", "{"], ["NAME", "b"], ["OP", "}"], ["FSTRING_END", "\""], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["raw の \\N{ の { は式", "rf\"\\N{b}\"", {"tokens": [["FSTRING_START", "rf\""], ["FSTRING_MIDDLE", "\\N"], ["OP", "{"], ["NAME", "b"], ["OP", "}"], ["FSTRING_END", "\""], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["f-string の中の \\\" は閉じない", "f\"a\\\"b{c}\"", {"tokens": [["FSTRING_START", "f\""], ["FSTRING_MIDDLE", "a\\\"b"], ["OP", "{"], ["NAME", "c"], ["OP", "}"], ["FSTRING_END", "\""], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["\\\\ の後の { は式で、警告も出ない", "f\"\\\\{x}\"", {"tokens": [["FSTRING_START", "f\""], ["FSTRING_MIDDLE", "\\\\"], ["OP", "{"], ["NAME", "x"], ["OP", "}"], ["FSTRING_END", "\""], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["\\ の後の \\r は飛ばして { を見る", "f\"\\\r{a}\"", {"tokens": [["FSTRING_START", "f\""], ["FSTRING_MIDDLE", "\\\r"], ["OP", "{"], ["NAME", "a"], ["OP", "}"], ["FSTRING_END", "\""], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": "<string>:1: SyntaxWarning: invalid escape sequence '\\{'\n"}],
  ["raw の接頭辞の並びと大文字では \\{ を警告しない", "fr\"\\{s}\" fR\"\\{s}\" Rf\"\\{s}\"", {"tokens": [["FSTRING_START", "fr\""], ["FSTRING_MIDDLE", "\\"], ["OP", "{"], ["NAME", "s"], ["OP", "}"], ["FSTRING_END", "\""], ["FSTRING_START", "fR\""], ["FSTRING_MIDDLE", "\\"], ["OP", "{"], ["NAME", "s"], ["OP", "}"], ["FSTRING_END", "\""], ["FSTRING_START", "Rf\""], ["FSTRING_MIDDLE", "\\"], ["OP", "{"], ["NAME", "s"], ["OP", "}"], ["FSTRING_END", "\""], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["大文字の F も raw でなければ \\{ を警告する", "F\"\\{s}\"", {"tokens": [["FSTRING_START", "F\""], ["FSTRING_MIDDLE", "\\"], ["OP", "{"], ["NAME", "s"], ["OP", "}"], ["FSTRING_END", "\""], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": "<string>:1: SyntaxWarning: invalid escape sequence '\\{'\n"}],
  ["警告の行番号は \\{ のある行", "x\nf\"\\{a}\"", {"tokens": [["NAME", "x"], ["NEWLINE", "\n"], ["FSTRING_START", "f\""], ["FSTRING_MIDDLE", "\\"], ["OP", "{"], ["NAME", "a"], ["OP", "}"], ["FSTRING_END", "\""], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": "<string>:2: SyntaxWarning: invalid escape sequence '\\{'\n"}],
  ["\\} も警告してから、1 つだけの } で投げる", "f\"\\}\"", {"error": "f-string: single '}' is not allowed", "warnings": "<string>:1: SyntaxWarning: invalid escape sequence '\\}'\n"}],
  ["式の中の括弧の中の : は書式指定でない", "f\"{a[1:2]}\" f\"{ {1:2} }\"", {"tokens": [["FSTRING_START", "f\""], ["OP", "{"], ["NAME", "a"], ["OP", "["], ["NUMBER", "1"], ["OP", ":"], ["NUMBER", "2"], ["OP", "]"], ["OP", "}"], ["FSTRING_END", "\""], ["FSTRING_START", "f\""], ["OP", "{"], ["OP", "{"], ["NUMBER", "1"], ["OP", ":"], ["NUMBER", "2"], ["OP", "}"], ["OP", "}"], ["FSTRING_END", "\""], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["式の一番外の := は : で切れて書式指定になる", "f\"{x:=10}\"", {"tokens": [["FSTRING_START", "f\""], ["OP", "{"], ["NAME", "x"], ["OP", ":"], ["FSTRING_MIDDLE", "=10"], ["OP", "}"], ["FSTRING_END", "\""], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["括弧で包んだ := は演算子のまま", "f\"{(x:=1)}\"", {"tokens": [["FSTRING_START", "f\""], ["OP", "{"], ["OP", "("], ["NAME", "x"], ["OP", ":="], ["NUMBER", "1"], ["OP", ")"], ["OP", "}"], ["FSTRING_END", "\""], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["括弧の数が合わなくても投げない", "a)\nb", {"tokens": [["NAME", "a"], ["OP", ")"], ["NEWLINE", "\n"], ["NAME", "b"], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["f-string の式の中で余った ) は投げる", "f\"{))}\"", {"error": "f-string: unmatched ')'", "warnings": ""}],
  ["書式指定の中の {{ は地の文でなく式の始まり", "f\"{a:x{{1}}}\"", {"tokens": [["FSTRING_START", "f\""], ["OP", "{"], ["NAME", "a"], ["OP", ":"], ["FSTRING_MIDDLE", "x"], ["OP", "{"], ["OP", "{"], ["NUMBER", "1"], ["OP", "}"], ["OP", "}"], ["FSTRING_MIDDLE", ""], ["OP", "}"], ["FSTRING_END", "\""], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["{ の続かない \\N の次の引用符は閉じ引用符", "f\"\\N\"", {"tokens": [["FSTRING_START", "f\""], ["FSTRING_MIDDLE", "\\N"], ["FSTRING_END", "\""], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["書式指定の中の式を閉じた後の {{ は地の文の {", "f\"{a:{b}{{1}}}\"", {"tokens": [["FSTRING_START", "f\""], ["OP", "{"], ["NAME", "a"], ["OP", ":"], ["OP", "{"], ["NAME", "b"], ["OP", "}"], ["FSTRING_MIDDLE", "{"], ["FSTRING_MIDDLE", "1"], ["OP", "}"], ["FSTRING_MIDDLE", "}"], ["FSTRING_END", "\""], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["コメントの中の NUL も投げる", "# \u0000\n", {"error": "source code cannot contain null bytes", "warnings": ""}],
  ["DEL は印字できない字", "a\u007fb", {"error": "invalid non-printable character U+007F", "warnings": ""}],
  ["書式指定の入れ子の式は 2 段まで", "f\"{a:{b:{c}}}\"", {"tokens": [["FSTRING_START", "f\""], ["OP", "{"], ["NAME", "a"], ["OP", ":"], ["OP", "{"], ["NAME", "b"], ["OP", ":"], ["OP", "{"], ["NAME", "c"], ["OP", "}"], ["FSTRING_MIDDLE", ""], ["OP", "}"], ["FSTRING_MIDDLE", ""], ["OP", "}"], ["FSTRING_END", "\""], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["書式指定の頭の式の入れ子が 3 段なら投げる", "f\"{a:{b:{c:{d}}}}\"", {"error": "f-string: expressions nested too deeply", "warnings": ""}],
  ["地の文の後の式の入れ子も 2 段まで", "f\"{a:x{b:x{c:x}}}\"", {"tokens": [["FSTRING_START", "f\""], ["OP", "{"], ["NAME", "a"], ["OP", ":"], ["FSTRING_MIDDLE", "x"], ["OP", "{"], ["NAME", "b"], ["OP", ":"], ["FSTRING_MIDDLE", "x"], ["OP", "{"], ["NAME", "c"], ["OP", ":"], ["FSTRING_MIDDLE", "x"], ["OP", "}"], ["FSTRING_MIDDLE", ""], ["OP", "}"], ["FSTRING_MIDDLE", ""], ["OP", "}"], ["FSTRING_END", "\""], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["地の文の後の式の入れ子が 3 段なら投げる", "f\"{a:x{b:x{c:x{d}}}}\"", {"error": "f-string: expressions nested too deeply", "warnings": ""}],
  ["16 進の大文字の X と _", "0X1f_A 0x_1", {"tokens": [["NUMBER", "0X1f_A"], ["NUMBER", "0x_1"], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["16 進の頭の後に 16 進の字が無い", "0xg", {"error": "invalid hexadecimal literal", "warnings": ""}],
  ["16 進の末尾の _", "0x1_", {"error": "invalid hexadecimal literal", "warnings": ""}],
  ["8 進の大文字の O と _", "0O1_7", {"tokens": [["NUMBER", "0O1_7"], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["8 進に 8 が続く", "0o78", {"error": "invalid digit '8' in octal literal", "warnings": ""}],
  ["8 進の頭だけ", "0o", {"error": "invalid octal literal", "warnings": ""}],
  ["2 進の大文字の B と _", "0B1_0", {"tokens": [["NUMBER", "0B1_0"], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["2 進に 2 が続く", "0b12", {"error": "invalid digit '2' in binary literal", "warnings": ""}],
  ["2 進の頭だけ", "0b", {"error": "invalid binary literal", "warnings": ""}],
  ["0 で始まる数", "00 0_0 007 0.5 0e1 0E+1 0j 0J 01.5", {"tokens": [["NUMBER", "00"], ["NUMBER", "0_0"], ["NUMBER", "007"], ["NUMBER", "0.5"], ["NUMBER", "0e1"], ["NUMBER", "0E+1"], ["NUMBER", "0j"], ["NUMBER", "0J"], ["NUMBER", "01.5"], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["0 の後の _ に数字が続かない", "0_a", {"error": "invalid decimal literal", "warnings": ""}],
  ["小数点・指数・虚数", "1. 1.e5 1.5J 2e-3 3E4j 12j", {"tokens": [["NUMBER", "1."], ["NUMBER", "1.e5"], ["NUMBER", "1.5J"], ["NUMBER", "2e-3"], ["NUMBER", "3E4j"], ["NUMBER", "12j"], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["指数の符号の後に数字が無い", "1e+a", {"error": "invalid decimal literal", "warnings": ""}],
  ["数字の続かない e は数に入れない", "1e 1ex", {"tokens": [["NUMBER", "1"], ["NAME", "e"], ["NUMBER", "1"], ["NAME", "ex"], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["小数点の直後の _ は数に入れない", "1._5", {"tokens": [["NUMBER", "1."], ["NAME", "_5"], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["指数の末尾の _", "1e5_", {"error": "invalid decimal literal", "warnings": ""}],
  ["2 字と 3 字の演算子", "!= %= &= ** *= += -= -> // /= := << <= == >= >> @= ^= |= **= ... //= <<= >>= ~ ^ @", {"tokens": [["OP", "!="], ["OP", "%="], ["OP", "&="], ["OP", "**"], ["OP", "*="], ["OP", "+="], ["OP", "-="], ["OP", "->"], ["OP", "//"], ["OP", "/="], ["OP", ":="], ["OP", "<<"], ["OP", "<="], ["OP", "=="], ["OP", ">="], ["OP", ">>"], ["OP", "@="], ["OP", "^="], ["OP", "|="], ["OP", "**="], ["OP", "..."], ["OP", "//="], ["OP", "<<="], ["OP", ">>="], ["OP", "~"], ["OP", "^"], ["OP", "@"], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["BMP の外の字 (surrogate の組) は読める", "x = '\ud83d\ude00'", {"tokens": [["NAME", "x"], ["OP", "="], ["STRING", "'\ud83d\ude00'"], ["NEWLINE", ""], ["ENDMARKER", ""]], "warnings": ""}],
  ["片割れの low surrogate", "a\udc00", {"error": "'utf-8' codec can't encode character: surrogates not allowed", "warnings": ""}],
  ["high surrogate が 2 つ並ぶ", "'\ud800\ud800'", {"error": "'utf-8' codec can't encode character: surrogates not allowed", "warnings": ""}],
);

for (const [label, src, want] of CASES) {
  test(label, () => {
    let warnings = "";
    let got: Want;
    try {
      got = { tokens: pyGenerateTokens(src, (w) => (warnings += w)).map((t) => [t.type, t.string] as [string, string]), warnings };
    } catch (e) {
      // 型の名前 (TokenError / IndentationError など) は揃えない (呼び手は Exception で受ける)。
      // TypeError / RangeError のような作りの壊れは、ここで通さない
      if (!(e instanceof PyError)) throw e;
      got = { error: e.message, warnings };
    }
    got.warnings = warnings;
    expect(got).toEqual(want);
  });
}

// 上限の両側。100 段目の字下げ、201 段目の括弧、150 段目の f-string で Python 3.12 も投げる
const count = (src: string, type: string) => pyGenerateTokens(src).filter((t) => t.type === type).length;

test("字下げは 99 段まで", () => {
  const nested = (n: number) => `${Array.from({ length: n }, (_, i) => `${" ".repeat(i)}if x:\n`).join("")}${" ".repeat(n)}a\n`;
  expect(count(nested(99), "INDENT")).toBe(99);
  expect(() => pyGenerateTokens(nested(100))).toThrow(PyError);
  expect(() => pyGenerateTokens(nested(100))).toThrow("too many levels of indentation");
});

test("括弧は 200 段まで", () => {
  expect(count(`${"(".repeat(200)}${")".repeat(200)}`, "OP")).toBe(400);
  const over = `${"(".repeat(201)}${")".repeat(201)}`;
  expect(() => pyGenerateTokens(over)).toThrow(PyError);
  expect(() => pyGenerateTokens(over)).toThrow("too many nested parentheses");
});

test("f-string の入れ子は 149 段まで", () => {
  const nested = (n: number) => `${'f"{'.repeat(n)}${'}"'.repeat(n)}`;
  expect(count(nested(149), "FSTRING_START")).toBe(149);
  expect(() => pyGenerateTokens(nested(150))).toThrow(PyError);
  expect(() => pyGenerateTokens(nested(150))).toThrow("too many nested f-strings");
});
