// PreToolUse(Bash): run_in_background の Bash で、出力をパイプで切り捨てる形 (`| tail` / `| head`) を止める。
// claude-config の hook-scripts/block-background-output-truncation.py を移したもの。
//
// background の task の出力は完了の通知まで手元に来ないので、`| tail` / `| head` で切ると、切り落とした分は二度と
// 手に入らない。長い調査を走らせておいて結果を自分で捨て、同じものをもう一度回すことになる。
// 正しい形は「ファイルに落としてから読む」で、それは stdout のリダイレクトがあるかで見分けられる:
//   NG: agy -p '...' --output-format json | tail -c 100
//   OK: agy -p '...' --output-format json > "$SP/out.json"; head -c 6000 "$SP/out.json"
// 前者だけを止める。foreground の `| tail` は出力がすぐ返るので見ない。
import type { Handler } from "../../../core/io.ts";
import { PyError } from "../../../core/py-error.ts";
import { isDict, pyGet } from "../../../core/py-value.ts";
import { pyTruthy } from "../../../core/text.ts";
import { pyCompile } from "./collect-pyregex.ts";
import { loadPayload, maskQuotes, PARSE_DENIAL, pyCrash, surfaceAny } from "./py-gate.ts";
import { dropHeredocs } from "./shell-c.ts";

const NAME = "block-background-output-truncation";

const denial = (word: string) => `BLOCKED: run_in_background の出力を \`| ${word}\` で切り捨てています。

background タスクの出力は完了通知まで手元に来ないので、パイプで切ると
**切り落とした分は二度と手に入りません**。長い調査を走らせて結果を自分で捨て、
同じものをもう一度回すことになります。

  NG: <cmd> | ${word} -c 100
  OK: <cmd> > "$(scratchpad)/out.json"        # 全部ファイルに落としてから
      # 完了通知が来たら好きなだけ切って読む

stdout をファイルにリダイレクトしていれば通ります。foreground の \`| ${word}\` も対象外です。

詳細は global CLAUDE.md の「Shell / cwd」節を参照。
`;

function offendingWord(command: string): string | undefined {
  // 引用符の中身は空白に潰す。規約を説明する文章や echo の引数で誤爆しないため
  const text = maskQuotes(dropHeredocs(command), `'"`, false);
  // stdout をファイルに落としているなら通す (2> / >& / &> は落とし先が stdout ではないので数えない)
  if (pyCompile(String.raw`(?<![0-9&])>{1,2}(?![&>])`).test(text)) return undefined;
  const m = pyCompile(String.raw`\|\s*(tail|head)\b`).exec(text);
  return m ? m[1] : undefined;
}

export const blockBackgroundOutputTruncation: Handler = async (ctx) => {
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
    const toolInput = pyGet(payload, "tool_input", new Map());
    if (!pyTruthy(pyGet(toolInput, "run_in_background"))) return 0;
    const command = surfaceAny(pyGet(toolInput, "command", ""));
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
