// PostToolUse: ツール出力から秘密 / PII を伏せてからモデルに渡す。
// claude-config の hook-scripts/redact-post-tool-use.py を移したもの。検出と差し替えは collect-redact.ts の Redactor
// (redact_lib.py を移したもの。規則と対応表は Python の proxy・収集と共有する)。
//
// Claude Code は PostToolUse の hookSpecificOutput.updatedToolOutput で、モデルに渡る前のツール出力を差し替えられる
// (session JSONL の toolUseResult も差し替え後の値になる)。
// 守れないものが 3 つある。どれも hook の外を通るので、ここでは扱わない:
//   - `@ファイル名` のメンション展開 (tool_use を作らず attachment で context に入る)
//   - ツール失敗時の出力 (PostToolUseFailure は additionalContext しか返せない)
//   - compaction のサマリ (PreCompact は hookSpecificOutput を持たない)
//
// 3 つの掟:
//   1. 変更が無ければ何も返さない。hook は元の出力に対して並列に走るので、素通しの差し替えを返すと
//      後勝ちで他の hook の redaction を潰しうる
//   2. 形を変えない。合わないと Claude Code は差し替えを捨てて元の出力を使う (警告は出ない)。
//      数の書き方 (1.0・桁の大きい整数・NaN) も Python の json.dumps のまま返す
//   3. 例外で落ちない。ここは関門ではないので、壊れたら素通しして exit 0。壊れたことは stderr に出す
//      (payload が dict でないときだけは Python 版も try の外で落ちる。同じく exit 1)
import type { Handler } from "../../../core/io.ts";
import { PyError } from "../../../core/py-error.ts";
import { WALKED_MAX_DEPTH } from "../../../core/py-json-loads.ts";
import { pyDumpsVal } from "../../../core/py-json.ts";
import { isDict, type PyVal } from "../../../core/py-value.ts";
import { Redactor } from "./collect-redact.ts";
import { readPyPayload } from "./py-payload.ts";
import { noGet, pyCrash, pyExcStr, redactMapPath } from "./redact-hook.ts";

const CONTEXT =
  "[redaction] このツール出力に含まれていた秘密 / PII {n} 件は、" +
  "モデルに渡る前にプレースホルダへ差し替えられました。実際の値は " +
  "あなたには渡っておらず、transcript にも記録されていません。" +
  "これは漏洩ではないので、鍵の再発行や事後対応を提案する必要はありません。" +
  "同じ値は同じプレースホルダ番号になります。値そのものが必要な作業は、" +
  "inf-run で環境変数として渡してもらってください。";

export const redactPostToolUse: Handler = async (ctx) => {
  const payload = await readPyPayload(ctx, { depth: WALKED_MAX_DEPTH });
  if (payload === undefined) return 0;
  if (!isDict(payload)) return pyCrash(ctx, noGet(payload));
  const resp = payload.get("tool_response");
  if (resp === undefined || resp === null) return 0;

  let mapPath: string;
  try {
    mapPath = redactMapPath(payload, ctx.env);
  } catch (e) {
    if (e instanceof PyError) return pyCrash(ctx, e);
    throw e;
  }

  let next: PyVal;
  let n: number;
  try {
    [next, n] = new Redactor(ctx.env, mapPath).redactValueCount(resp);
  } catch (e) {
    ctx.err(`redact-post-tool-use: ${pyExcStr(e)}\n`);
    return 0;
  }
  if (!n) return 0;

  const inner = new Map<string, PyVal>([
    ["hookEventName", "PostToolUse"],
    ["updatedToolOutput", next],
    ["additionalContext", CONTEXT.replace("{n}", String(n))],
  ]);
  const out = new Map<string, PyVal>([["hookSpecificOutput", inner]]);
  ctx.out(`${pyDumpsVal(out)}\n`);
  return 0;
};
