// PreToolUse(Bash): パイプの直後に `$?` を読む呼び出しを止める。claude-config の hook-scripts/block-pipe-exit-misread.py を移したもの。
//
// `cmd | tail -5; echo "exit=$?"` の `$?` は末尾の `tail` の終了コードで、`cmd` のものではない。`tail` はほぼ必ず 0 を返すので、
// build / typecheck / rebase が落ちていても `exit=0` と出て、それを成功として報告してしまう。過去 1 か月の実データで 17 件あり、
// 16 件がこの読み違いだった (bun run build / typecheck / lint / git rebase / cc-lock / retro-metrics ...)。
// 残る 1 件は `ls ... | grep x; echo rc=$?` で、grep の終了コード (一致したか) を見るのが目的だった。
//
// 見方:
//   - 前の文がパイプで、次の文が `$?` を読む → 止める
//   - 止めるのはパイプの末尾が出力を切る・整える道具 (tail / head / sed / cut / sort / uniq / tee / wc / tr / column / cat) の
//     ときだけ。それ以外なら `$?` はその命令の値で、読む意味がある (`printf ... | hook; echo $?` で stdin を渡して本体の
//     終了コードを見る形 / `| grep ...; echo $?` で一致を見る形)。初版は末尾を問わず止め、hook のテストを手で叩く呼び出しを止めた (2026-09-16)
//   - `pipefail` / `pipestatus` が命令の中にあれば通す (正しく読む手段を使っている)。大文字の `PIPESTATUS` は `bash -c` / `bash <<` で
//     包んだときだけ通す。Bash の道具の shell は zsh で、そこでは空を返すので読めていない
//   - 引用符 (パイプは両方、`$?` は single quote) と heredoc の中身は見ない。規約を説明する文章で誤爆しないため
//   - `sh -c '...'` の引数は走る命令なので開いて見る (shell-c)
import type { Handler } from "../../../core/io.ts";
import { PyError } from "../../../core/py-error.ts";
import { isDict, pyGet } from "../../../core/py-value.ts";
import { pyTruthy } from "../../../core/text.ts";
import { basename } from "../../../core/py-os.ts";
import { pyCompile } from "./collect-pyregex.ts";
import { loadPayload, maskQuotes, needStr, PARSE_DENIAL, pyContains, pyCrash, surfaceAny } from "./py-gate.ts";
import { dropHeredocs } from "./shell-c.ts";

const NAME = "block-pipe-exit-misread";

const denial = (word: string) => `BLOCKED: パイプの直後に \`$?\` を読んでいます (末尾が \`${word}\`)。

その \`$?\` は **\`${word}\` の終了コード**で、パイプの前のコマンドのものではありません。
\`${word}\` はほぼ 0 を返すので、前のコマンドが失敗していても成功に見えます。

  NG: bun run build 2>&1 | tail -15; echo "exit=$?"
  OK: set -o pipefail; bun run build 2>&1 | tail -15; echo "exit=$?"
  OK: bun run build 2>&1 | tail -15; echo "exit=$pipestatus[1]"
  OK: bun run build > "$(scratchpad build.log)" 2>&1; echo "exit=$?"; tail -15 "$(scratchpad build.log)"

\`pipefail\` / zsh の \`$pipestatus[1]\` を使っていれば通ります。bash の \`\${PIPESTATUS[0]}\` はこの shell (zsh) では空なので、\`bash -c '...'\` の中でだけ通します。パイプの末尾が tail / head のような出力を切る道具でなければ (\`| grep\`、stdin を渡した本体) 通ります。

詳細は global CLAUDE.md の「成否を判定するコマンドをパイプに繋がない」を参照。
`;

// これらはほぼいつも 0 を返すので、`$?` を読むと前段の失敗が消える
const FILTER_WORDS = new Set(["tail", "head", "sed", "cut", "sort", "uniq", "tee", "wc", "tr", "column", "cat"]);

function offendingWord(command: string): string | undefined {
  const text = dropHeredocs(command);
  if (pyCompile("pipefail|pipestatus").test(text)) return undefined;
  // 引用符の中身を同じ長さの空白に潰す。位置を保つので 2 つの見え方を突き合わせられる
  const noQuotes = maskQuotes(text, `'"`, true);
  const noSingle = maskQuotes(text, "'", true);

  const bounds = [0];
  for (const m of noQuotes.matchAll(pyCompile(String.raw`\n|;|&&|\|\|`))) bounds.push(m.index, m.index + m[0].length);
  bounds.push(text.length);
  const stmts: [number, number][] = [];
  for (let k = 0; k < bounds.length; k += 2) stmts.push([bounds[k]!, bounds[k + 1]!]);

  for (let k = 0; k + 1 < stmts.length; k++) {
    const [a0, a1] = stmts[k]!;
    const [b0, b1] = stmts[k + 1]!;
    // `||` は上で文の区切りとして切り出したので、ここに残る `|` はパイプ (`|&` を含む)
    const pipes = [...noQuotes.slice(a0, a1).matchAll(pyCompile(String.raw`\|`))];
    const last = pipes.at(-1);
    if (last === undefined) continue;
    const stage = noQuotes.slice(a0 + last.index + last[0].length, a1);
    const w = new RegExp(`^(?:${pyCompile(String.raw`&?\s*(\S+)`).source})`, "u").exec(stage);
    if (!w) continue;
    const word = basename(w[1] ?? "");
    if (!FILTER_WORDS.has(word)) continue;
    if (noSingle.slice(b0, b1).includes("$?")) return word;
  }
  return undefined;
}

export const blockPipeExitMisread: Handler = async (ctx) => {
  const loaded = await loadPayload(ctx);
  if (!loaded.ok) {
    ctx.err(PARSE_DENIAL);
    return 2;
  }
  const payload = loaded.value;
  if (!isDict(payload)) {
    ctx.err("BLOCKED: hook input is not a JSON object; refusing to guess.\n");
    return 2;
  }
  try {
    const raw = pyGet(pyGet(payload, "tool_input", new Map()), "command", "");
    if (pyContains(raw, "PIPESTATUS") && pyCompile(String.raw`\bbash\s+(-\w*c\b|<<)`).test(needStr(raw))) return 0;
    const command = surfaceAny(raw);
    if (!pyTruthy(command)) return 0;
    const word = offendingWord(command as string);
    if (word !== undefined) {
      ctx.err(denial(word));
      return 2;
    }
    return 0;
  } catch (e) {
    if (e instanceof PyError) return pyCrash(ctx, NAME, e);
    throw e;
  }
};
