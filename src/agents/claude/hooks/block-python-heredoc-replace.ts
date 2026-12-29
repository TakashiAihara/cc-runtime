// PreToolUse(Bash): 既存ファイルを読んで文字列置換して書き戻す python ヒアドキュメントを拒否する。
// claude-config の hook-scripts/block-python-heredoc-replace.py を移したもの。
//
// bypass permissions モードでは Edit の代わりに `python3 - <<'EOF'` + `assert old in s` + `s.replace(old, new)` + `write_text` を
// 書き下ろす形が定着した。同じ保証 (ちょうど 1 箇所 / MISS / AMBIGUOUS をブロックごとに出す) を持つ `bin/subst` があり
// CLAUDE.md にも memory にも載っているが、規約では守られなかった (2026-09-11..18 の 1 週間で 1,090 本、65 セッション超。
// うち複数置換を 1 本に詰めたものが 392 本)。詰めた 1 本は途中の assert で全部が破棄され、何も書かれないまま次の手に進む
// (2026-09-18: rename 未適用のまま commit message が「rename した」と書いた)。単置換も subst と同じことを長く書いているだけなので、
// 置換の形はすべて subst に寄せる。
//
// 判定 (ヒアドキュメントごと):
//   - コマンド語が python / python3 / uv run python のヒアドキュメント本文で、読み (`read_text(` / `.read()` / `open(...)` の読み) と
//     書き (`write_text(` / `open(..., 'w')` / `.write(`) と literal 置換 (`.replace(`) の 3 つが同居すれば拒否
//   - `re.sub` だけの置換、置換の無い書き出し (生成 / 追記)、集計や JSON 整形 (書かない)、python 以外のヒアドキュメントは通す
//   - 読んだ path と書く path が両方読めて食い違う (テンプレートから別ファイルへ書き出す) ものも通す
//   - ヒアドキュメントの外の引用符の中身は見ない (規約を説明する文章で誤爆しないため)
//   - 本文の文字列リテラルとコメントの中の `.replace(` は数えない。Python の tokenize で数える。
//     tokenize できない本文は素の文字数えで判定する
//   - `sh -c '...'` の引数は実行されるコマンドなので展開して判定する (shell-c.ts)
//   - 入力の JSON が壊れていれば通さず拒否する (fail-closed)
//
// tokenize は Python 3.13 の tokenize.generate_tokens と同じもの (core/py-tokenize.ts)。3.12 からは f-string が 1 つの STRING ではなく
// 式の部分に分かれた token になるので、f-string の式の中の本物の呼び出しは token として数え、f-string の地の文の `.replace(` は数えない。
// Python 版の「STRING で f 接頭辞のものを素の文字数えで足す」分は 3.11 以前のためのもので、3.13 では 0 になる (ここも同じく数える)。
// Python が f-string の `\{` で出す SyntaxWarning (stderr の 1 行) も同じく出す。
// main() で受けていない例外 (payload や tool_input が dict でない、command が文字列でない) は traceback を出して exit 1。
import type { Handler } from "../../../core/io.ts";
import { type PyToken, pyGenerateTokens } from "../../../core/py-tokenize.ts";
import { pyGet, type PyVal } from "../../../core/py-value.ts";
import { pyStrip, pyTruthy } from "../../../core/text.ts";
import { PyRe, loadStdinPayload, notStr, stderrText, uncaught } from "./py-bash-gate.ts";
import { surface } from "./shell-c.ts";

const DENIAL = (n: number) => `BLOCKED: 既存ファイルを読んで \`.replace(\` して書き戻す python ヒアドキュメントです (${n} 箇所の置換)。

この形は \`bin/subst\` が同じ保証 (ちょうど 1 箇所 / MISS / AMBIGUOUS をブロックごとに出す) で行います。
python に詰めると途中の assert で全ブロックが破棄され、何も書かれないまま次の手に進みます。

  subst <file> <<'EOF'
  <<<< tag1
  <古い文字列 (ちょうど 1 箇所に一致)>
  ====
  <新しい文字列>
  >>>>
  <<<< tag2
  ...
  >>>>
  EOF

この Bash 呼び出しは丸ごと実行されていません。同じ呼び出しに並べた他のコマンド (\`cat > file <<'EOF'\` で scratchpad に書く等) も走っていないので、後続でそのファイルを前提にしないでください。

ファイルが複数なら subst をファイルごとに呼びます。全箇所なら \`--all\`、挿入は anchor 行を old に、anchor + 追記を new に書きます。
regex が要る置換 (\`re.sub\`) と、置換を伴わない書き出し (生成 / 追記) はこの hook の対象外です。

詳細は global CLAUDE.md の CLI tools 節 \`subst\` と「1 つのスクリプトに複数の置換を詰めない」を参照。
`;

const HEREDOC = new PyRe(String.raw`<<-?\s*(['"]?)(\w+)\1`);
const PY_WORD = new PyRe(String.raw`(?:^|[\s;&|(])(?:uv\s+run\s+)?python[23]?(?:\.\d+)?\b`);
const READS = new PyRe(String.raw`read_text\(|\.read\(\)|\.readlines\(\)|open\([^)]*\)\.read|open\([^)]*['"]r`);
const WRITES = new PyRe(String.raw`write_text\(|open\([^)]*['"][wa]['"]|\.write\(`);
const LITERAL_REPLACE = new PyRe(String.raw`\.replace\(`);
// 読む側 / 書く側の path 式。`Path(X).read_text` / `open(X).read` / `X.read_text(` の X
const READ_PATHS = new PyRe(String.raw`Path\(([^)]*)\)\.read_text|open\(([^,)]*)[^)]*\)\.read|(\w+)\.read_text\(`);
const WRITE_PATHS = new PyRe(String.raw`Path\(([^)]*)\)\.write_text|open\(([^,)]*),\s*['"][wa]|(\w+)\.write_text\(`);
const PREFIX = new PyRe(String.raw`\w*`);

/** (コマンド語を含む直前の行, 本文) を順に返す。終端の無いものは末尾までを本文とする */
function* heredocs(command: string): Generator<[string, string]> {
  let pos = 0;
  for (;;) {
    const m = HEREDOC.search(command, pos);
    if (m === null) return;
    const tag = m[2] ?? "";
    const lineStart = m.index === 0 ? 0 : command.lastIndexOf("\n", m.index - 1) + 1;
    const head = command.slice(lineStart, m.index);
    let bodyStart = command.indexOf("\n", m.index + m[0].length);
    if (bodyStart < 0) return;
    bodyStart += 1;
    // tag は \w だけなので re.escape しても字は変わらない
    const end = new PyRe(String.raw`^\s*${tag}\s*$`, "m").search(command.slice(bodyStart));
    let body: string;
    if (end !== null) {
      body = command.slice(bodyStart, bodyStart + end.index);
      pos = bodyStart + end.index + end[0].length;
    } else {
      body = command.slice(bodyStart);
      pos = command.length;
    }
    yield [head, body];
  }
}

/** 文字列リテラルとコメントの外にある `.replace(` 呼び出しの数。tokenize できなければ素の文字数え */
function replaceCalls(body: string, warn: (line: string) => void): number {
  let toks: PyToken[];
  try {
    // 括弧の中の改行とコメントは呼び出しを分けない。NEWLINE は文を分けるので残す
    toks = pyGenerateTokens(body, warn).filter((t) => t.type !== "NL" && t.type !== "COMMENT");
  } catch {
    return LITERAL_REPLACE.finditer(body).length;
  }
  let calls = 0;
  for (let i = 0; i + 2 < toks.length; i++) {
    if (toks[i]?.string === "." && toks[i + 1]?.string === "replace" && toks[i + 2]?.string === "(") calls++;
  }
  // 3.11 以前の f-string (1 つの STRING) の中の素の数え。3.12 からは f-string は STRING にならないので 0
  let oldFstrings = 0;
  for (const t of toks) {
    if (t.type === "STRING" && (PREFIX.match(t.string)?.[0] ?? "").toLowerCase().includes("f")) {
      oldFstrings += LITERAL_REPLACE.finditer(t.string).length;
    }
  }
  return calls + oldFstrings;
}

function paths(pattern: PyRe, body: string): Set<string> {
  const out = new Set<string>();
  for (const m of pattern.finditer(body)) {
    for (const g of m.slice(1)) if (g && pyStrip(g)) out.add(pyStrip(g));
  }
  return out;
}

function offendingCount(command: string, warn: (line: string) => void): number {
  for (const [head, body] of heredocs(command)) {
    if (PY_WORD.search(head) === null) continue;
    if (!(READS.search(body) && WRITES.search(body))) continue;
    const n = replaceCalls(body, warn);
    if (!n) continue;
    const reads = paths(READ_PATHS, body);
    const writes = paths(WRITE_PATHS, body);
    if (reads.size > 0 && writes.size > 0 && ![...reads].some((p) => writes.has(p))) continue;
    return n;
  }
  return 0;
}

export const blockPythonHeredocReplace: Handler = async (ctx) => {
  let payload: PyVal;
  try {
    payload = await loadStdinPayload(ctx);
  } catch {
    ctx.err("BLOCKED: hook input could not be parsed; refusing to guess.\n");
    return 2;
  }
  let n: number;
  try {
    const raw = pyGet(pyGet(payload, "tool_input", new Map()), "command", "");
    // _shell_c.surface: 偽の値はそのまま返し、文字列でない真の値は re が TypeError を投げる
    if (!pyTruthy(raw)) return 0;
    if (typeof raw !== "string") throw notStr(raw);
    const command = surface(raw);
    if (!command) return 0;
    n = offendingCount(command, (line) => ctx.err(stderrText(line)));
  } catch (e) {
    return uncaught(ctx, e);
  }
  if (n) {
    ctx.err(DENIAL(n));
    return 2;
  }
  return 0;
};
