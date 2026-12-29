// PreToolUse(Bash): ss の出力から PID を掘って kill する手組みを止める。
// claude-config の hook-scripts/block-hand-rolled-port-kill.py を移したもの。
//
// `port-kill <port>...` がもうある。何を止めるか (PID + cmdline) を先に出し、kill の後に空いたことを確かめ、
// `pkill -f` が自分の命令行に当たって自滅する事故も避けてある。CLAUDE.md にも専用の節があり「手順を組み直さない」と書いてある。
// それでも組み直される。実測: 2026-08-19 の akapen で `ss -lntp | awk | grep -o 'pid=' | cut | kill` を 9 回、
// 2026-08-26 の akapen で同じ形を 8 回 (同じセッションで port-kill / free-port は 0 回)。節に「前回 9 回踏んだ」と
// 書いてある状態で 8 回踏んだので、文章では効かないと見て、block-redundant-cd などと同じく関門で塞ぐ。
//
// 見るのは「ss で listen を引く」と「kill する」が同じ呼び出しに同居することだけ:
//   - ss の読み取りだけ (`ss -lntp | grep 4307`) は通す。確かめることは止めない
//   - port-kill 自体は ss を含まないので通る
//   - pgrep / ps から PID を出す形は見ない。port-kill が扱うのは「ポートで指して止める」場合で、名前で止めるのは別の話
// heredoc と引用符の中身は先に落とす (規約を説明する文章や、手順を引いた commit message を止めないため)。
// 入力が読めなければ素通りさせずに止める (壊れた瞬間に関門が消えないように)。
import type { Handler } from "../../../core/io.ts";
import { PyError } from "../../../core/py-error.ts";
import { pyGet } from "../../../core/py-value.ts";
import { pySplit, pyTruthy } from "../../../core/text.ts";
import { pyCompile } from "./collect-pyregex.ts";
import { loadPayload, PARSE_DENIAL, pyCrash, surfaceAny } from "./py-gate.ts";
import { dropHeredocs } from "./shell-c.ts";

const NAME = "block-hand-rolled-port-kill";

const SEGMENT_SPLIT = String.raw`\|\||&&|[;\n|&]`;
const SS_LISTEN = String.raw`(?:^|[\s(;&|` + "`" + String.raw`$])ss\s+-[a-zA-Z]*l[a-zA-Z]*n[a-zA-Z]*t`;
const KILLERS = new Set(["kill", "xargs", "pkill"]);

const DENIAL = `BLOCKED: ss の出力から PID を掘って kill しています。

\`port-kill <port>...\` を使ってください。

  port-kill --dry-run 4399     何を止めるか (PID + cmdline) を先に出す
  port-kill 4399               止めて、解放されたことまで確認する

手で組むと毎回失うもの: 何を殺すか確認する段、kill 後の解放確認、そして
\`pkill -f\` / \`grep -f\` が自分のコマンドラインにマッチして自滅する事故の回避。

ss の読み取りだけ (\`ss -lntp | grep <port>\`) は拒否していません。禁止しているのは
同じ呼び出しの中で kill まで繋ぐことです。

ポートではなくプロセス名で止めたいなら port-kill の対象外なので、\`pgrep -x <name>\`
から PID を出す形にしてください (ss を経由しない)。

詳細は global CLAUDE.md の「Shell / cwd」節の port-kill の項を参照。
`;

/** Python の s.lstrip(chars) */
function lstripChars(s: string, chars: string): string {
  let i = 0;
  while (i < s.length && chars.includes(s[i]!)) i++;
  return s.slice(i);
}

function killsFromSs(command: string): boolean {
  // 引用符の中は走らせる命令ではないので落とす (`echo "... | kill"`・手順を引いた commit message・kill と書いた grep の pattern)
  const text = dropHeredocs(command).replace(pyCompile(String.raw`'[^']*'|"[^"]*"`), " ");
  if (!pyCompile(SS_LISTEN).test(text)) return false;
  for (const segment of text.split(pyCompile(SEGMENT_SPLIT))) {
    const tokens = pySplit(segment);
    if (tokens.length === 0) continue;
    const head = lstripChars(tokens[0]!, "(){$`");
    // `kill -0 <pid>` / `kill -s 0 <pid>` は生きているかを見るだけで何も止めない。
    // ss で listen を見た同じ呼び出しで poller の生存を見る形が 2026-09-14 に誤って止められた
    if (head === "kill" && (tokens[1] === "-0" || (tokens[1] === "-s" && tokens[2] === "0"))) continue;
    if (KILLERS.has(head) && (head !== "xargs" || segment.includes("kill"))) return true;
  }
  return false;
}

export const blockHandRolledPortKill: Handler = async (ctx) => {
  const loaded = await loadPayload(ctx);
  if (!loaded.ok) {
    ctx.err(PARSE_DENIAL);
    return 2;
  }
  try {
    const command = surfaceAny(pyGet(pyGet(loaded.value, "tool_input", new Map()), "command", ""));
    if (!pyTruthy(command)) return 0;
    if (killsFromSs(command as string)) {
      ctx.err(DENIAL);
      return 2;
    }
    return 0;
  } catch (e) {
    if (e instanceof PyError) return pyCrash(ctx, NAME, e);
    throw e;
  }
};
