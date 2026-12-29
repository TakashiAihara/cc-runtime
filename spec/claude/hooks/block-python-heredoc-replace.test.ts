// block-python-heredoc-replace: 既存ファイルを読んで `.replace(` して書き戻す python ヒアドキュメントを exit 2 で止める。
// claude-config の tests/block-python-heredoc-replace.sh を移し、tokenize (Python 3.13) の振る舞いに掛かる入力を足したもの。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { run } from "../../lib/run.ts";
import { Sandbox } from "../../lib/sandbox.ts";
import { hookCommand } from "../../lib/targets.ts";

let sb: Sandbox;
beforeEach(() => {
  sb = new Sandbox();
});
afterEach(() => sb.dispose());

const hook = (stdin: string | object) => run(sb, hookCommand(sb, "block-python-heredoc-replace"), { stdin });
const cmd = (command: string) => hook({ tool_input: { command } });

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

const SINGLE = "python3 - <<'PYEOF'\nimport pathlib\nP = 'apps/x/y.ts'; s = pathlib.Path(P).read_text()\nold = \"a\"\nnew = \"b\"\nassert s.count(old) == 1\npathlib.Path(P).write_text(s.replace(old, new))\nPYEOF";
const MULTI = "python3 - <<'PYEOF'\np='docs/a.md'; s=open(p).read()\nold1=\"x\"; new1=\"y\"; assert old1 in s; s=s.replace(old1,new1)\nold2=\"p\"; new2=\"q\"; assert old2 in s; s=s.replace(old2,new2)\nopen(p,'w').write(s)\nPYEOF";
const DEFSUB = "python3 - <<'PYEOF'\nimport pathlib\nP = 'a.ts'; s = pathlib.Path(P).read_text()\ndef sub(old, new, tag):\n    global s\n    n = s.count(old); assert n == 1, f'{tag}: {n}'; s = s.replace(old, new)\nsub(\"a\", \"b\", \"t1\")\npathlib.Path(P).write_text(s)\nPYEOF";
const WITHARG = "python3 - \"$F\" <<'EOF'\nimport sys; p=sys.argv[1]; s=open(p).read()\ns=s.replace(\"a\",\"b\"); open(p,\"w\").write(s)\nEOF";
const NOHEREDOC_TAG_QUOTED = "python3 - <<EOF\ns=open(\"f\").read(); open(\"f\",\"w\").write(s.replace(\"a\",\"b\"))\nEOF";
const MIXED = "python3 - <<'EOF'\np=\"a.ts\"; s=open(p).read()\ns=s.replace(\"x.replace(1)\", \"y\")\nopen(p,\"w\").write(s)\nEOF";
const FSTR = "python3 - <<'EOF'\np=\"a.ts\"; s=open(p).read()\nopen(p,\"w\").write(f\"{s.replace('a', 'b')}\")\nEOF";

describe("block-python-heredoc-replace: 塞ぐ (tests/block-python-heredoc-replace.sh)", () => {
  const cases: Array<[string, string]> = [
    ["単置換 + assert + write_text", SINGLE],
    ["複数置換を 1 本に詰めた all-or-nothing", MULTI],
    ["def sub(old, new, tag) 形", DEFSUB],
    ["ファイル名を argv で渡す形", WITHARG],
    ["tag を引用符で囲まない heredoc", NOHEREDOC_TAG_QUOTED],
    ["前後に別コマンドが付いている", `git status; ${SINGLE}; git diff --stat`],
    ["文字列の中の .replace( と本物の置換が同居 (本物だけ数える)", MIXED],
    ["tokenize できない本文 (未閉じの三重引用符) は素の文字数えで塞ぐ", "python3 - <<'EOF'\np=\"a.ts\"; s=open(p).read(); x=\"\"\"unclosed\ns=s.replace(\"a\",\"b\")\nopen(p,\"w\").write(s)\nEOF"],
    ["括弧の中で改行とコメントを挟んだ呼び出し", "python3 - <<'EOF'\np=\"a.ts\"; s=open(p).read()\ns=(s.replace  # c\n  (\"a\",\"b\"))\nopen(p,\"w\").write(s)\nEOF"],
    ["f-string の式の中の置換 (Python 3.12 以降の tokenize)", FSTR],
  ];
  for (const [label, command] of cases) {
    test(label, async () => {
      const r = await cmd(command);
      expect(r.exitCode).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.stderr.startsWith("BLOCKED: 既存ファイルを読んで `.replace(` して書き戻す python ヒアドキュメントです")).toBe(true);
    });
  }
});

describe("block-python-heredoc-replace: 通す (tests/block-python-heredoc-replace.sh)", () => {
  const cases: Array<[string, string]> = [
    ["subst を使っている", "subst a.md <<'EOF'\n<<<< t\nold\n====\nnew\n>>>>\nEOF"],
    ["読むだけの集計 (書かない)", "python3 - <<'EOF'\nimport json,sys\nd=json.load(open(\"x.json\"))\nprint(d[\"a\"].replace(\"-\", \"_\"))\nEOF"],
    ["regex 置換だけ (re.sub)", "python3 - <<'EOF'\nimport re,pathlib\np=pathlib.Path(\"a.md\"); s=p.read_text()\ns=re.sub(r\"^as_of:.*$\", \"as_of: x\", s, flags=re.M)\np.write_text(s)\nEOF"],
    ["置換の無い生成 / 書き出し", "python3 - <<'EOF'\nimport pathlib\npathlib.Path(\"out.md\").write_text(\"# title\\n\")\nEOF"],
    ["読んで追記するだけ (replace 無し)", "python3 - <<'EOF'\np=\"a.md\"; s=open(p).read()\nopen(p,\"w\").write(s + \"\\nmore\\n\")\nEOF"],
    ["python 以外のヒアドキュメント (cat >> file)", "cat >> a.ts <<'EOF'\nconst s = x.replace(\"a\", \"b\"); fs.writeFileSync(p, s); fs.readFileSync(p)\nEOF"],
    ["ヒアドキュメントの外の引用符に語が並ぶ (規約の説明)", 'echo "python3 - <<EOF read_text .replace( write_text は subst にする"'],
    ["python -c (ヒアドキュメントではない) の 1 行置換", "python3 -c 'import sys; print(sys.argv[1].replace(\"a\",\"b\"))' x"],
    [
      "negative-control の breaker を書く (ヒアドキュメントは python ではない)",
      "cat > \"$SP/nc1.py\" <<'EOF'\nimport pathlib\np=pathlib.Path(\"a.ts\"); s=p.read_text(); p.write_text(s.replace(\"a\",\"b\"))\nEOF",
    ],
    [
      "breaker をファイルに書いてから python3 で実行する (heredoc は cat 側)",
      "cat > \"$SP/nc2.py\" <<'EOF'\nimport pathlib\np=pathlib.Path(\"a.ts\"); s=p.read_text(); p.write_text(s.replace(\"a\",\"b\"))\nEOF\npython3 \"$SP/nc2.py\"",
    ],
    [
      "テンプレートを読んで別ファイルへ書き出す (読む path と書く path が違う)",
      "python3 - <<'EOF'\nimport pathlib\nt=pathlib.Path(\"templates/queue.md\").read_text()\npathlib.Path(\"out/00-judgment-queue.md\").write_text(t.replace(\"{{sid}}\", \"ABC123\"))\nEOF",
    ],
    [
      "行リストを添字で差し替え、差し替える文字列に別言語の .replace( がある",
      "python3 - <<'EOF'\nimport pathlib\np=pathlib.Path(\"a.ts\"); L=p.read_text().splitlines(True)\nL[3]=r\"  return s.replace(/a/g, 'b');\\n\"\np.write_text(\"\".join(L))\nEOF",
    ],
    ["replace を参照した次の文が括弧で始まる (文が分かれていて呼び出しではない)", "python3 - <<'EOF'\np=\"a.md\"; s=open(p).read()\nf = s.replace\n(\"a\", \"b\")\nopen(p,\"w\").write(s)\nEOF"],
    ["コメントの中の .replace( だけ", "python3 - <<'EOF'\np=\"a.md\"; s=open(p).read()\n# s.replace(a, b) は使わない\nopen(p,\"w\").write(s + \"x\")\nEOF"],
  ];
  for (const [label, command] of cases) {
    test(label, async () => {
      const r = await cmd(command);
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe("");
    });
  }
});

describe("block-python-heredoc-replace: 文面と件数 (tests/block-python-heredoc-replace.sh)", () => {
  test("文字列の中の .replace( は件数に入らない (1 箇所)", async () => {
    const r = await cmd(MIXED);
    expect(r.stderr).toBe(DENIAL(1));
  });

  test("置換数 (2) と subst の使い方を出す", async () => {
    const r = await cmd(MULTI);
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toBe(DENIAL(2));
  });

  test("tokenize できない本文は文字列の中の .replace( も数える", async () => {
    const r = await cmd("python3 - <<'EOF'\np=\"a.ts\"; s=open(p).read()\ns=s.replace(\"x.replace(1)\", \"y\")\nopen(p,\"w\").write(s)\nx = 'unterminated\nEOF");
    expect(r.stderr).toBe(DENIAL(2));
  });

  test("f-string の地の文の .replace( は数えない (3.12 以降は f-string が token に分かれる)", async () => {
    const r = await cmd("python3 - <<'EOF'\np=\"a.ts\"; s=open(p).read()\ns=s.replace('a','b')\nopen(p,\"w\").write(f\"x.replace(y) {s}\")\nEOF");
    expect(r.stderr).toBe(DENIAL(1));
  });

  test("f-string の \\{ は Python と同じく SyntaxWarning を stderr に出してから判定する", async () => {
    const r = await cmd("python3 - <<'EOF'\np=\"a.ts\"; s=open(p).read()\nx = 1\nopen(p,\"w\").write(f\"\\{s.replace('a','b')}\")\nEOF");
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toBe(`<string>:3: SyntaxWarning: invalid escape sequence '\\{'\n${DENIAL(1)}`);
  });

  test("bash -c の引数の中の python ヒアドキュメントも見るが、引用符の直後の python3 はコマンド語と読まない (Python 版と同じ)", async () => {
    const inner = "python3 - <<EOF\ns=open(\"f\").read(); open(\"f\",\"w\").write(s.replace(\"a\",\"b\"))\nEOF";
    expect((await cmd(`bash -c 'cd x && ${inner}'`)).exitCode).toBe(2);
    expect((await cmd(`bash -c '${inner}'`)).exitCode).toBe(0);
  });

  test("uv run python・python3.12・python2 もコマンド語として見る", async () => {
    for (const w of ["uv run python", "python3.12", "python2", "(python"]) {
      const r = await cmd(`${w} - <<'EOF'\np="a"; s=open(p).read()\nopen(p,"w").write(s.replace("a","b"))\nEOF`);
      expect([w, r.exitCode]).toEqual([w, 2]);
    }
  });

  test("置換の無いヒアドキュメントの後ろのヒアドキュメントも見る", async () => {
    const first = `python3 - <<'A'\np="a"; s=open(p).read()\nopen(p,"w").write(s + "x")\nA`;
    const second = `python3 - <<'B'\np="b"; s=open(p).read()\nopen(p,"w").write(s.replace("a","b"))\nB`;
    expect((await cmd(`${first}\n${second}`)).exitCode).toBe(2);
    expect((await cmd(first)).exitCode).toBe(0);
  });

  test("終端の無いヒアドキュメントは末尾までを本文とする", async () => {
    const r = await cmd(`python3 - <<'EOF'\np="a"; s=open(p).read()\nopen(p,"w").write(s.replace("a","b"))`);
    expect(r.exitCode).toBe(2);
  });
});

describe("block-python-heredoc-replace: 読めない入力", () => {
  test("壊れた JSON は拒否 (exit 2)", async () => {
    for (const s of ["not json", "", "\ufeff{}"]) {
      const r = await hook(s);
      expect(r.exitCode).toBe(2);
      expect(r.stderr).toBe("BLOCKED: hook input could not be parsed; refusing to guess.\n");
    }
  });

  test("command 無しは通す (exit 0)", async () => {
    for (const p of [{}, { tool_input: {} }, { tool_input: { command: "" } }, { tool_input: { command: 0 } }, { tool_input: { command: {} } }]) {
      const r = await hook(p);
      expect([JSON.stringify(p), r.exitCode, r.stderr]).toEqual([JSON.stringify(p), 0, ""]);
    }
  });

  test("payload / tool_input が dict でない・command が文字列でない真の値は、Python と同じく受けていない例外で exit 1", async () => {
    const cases: Array<[string, string]> = [
      ["[]", "AttributeError: 'list' object has no attribute 'get'"],
      ['"x"', "AttributeError: 'str' object has no attribute 'get'"],
      ['{"tool_input": 1}', "AttributeError: 'int' object has no attribute 'get'"],
      ['{"tool_input": {"command": true}}', "TypeError: expected string or bytes-like object, got 'bool'"],
      ['{"tool_input": {"command": NaN}}', "TypeError: expected string or bytes-like object, got 'float'"],
    ];
    for (const [s, last] of cases) {
      const r = await hook(s);
      expect([s, r.exitCode]).toEqual([s, 1]);
      expect(r.stderr.startsWith("Traceback (most recent call last):\n")).toBe(true);
      expect(r.stderr.trimEnd().split("\n").at(-1)).toBe(last);
    }
  });
});
