// PreToolUse(Bash): scratchpad の絶対パスを直書きした命令を止める。
// claude-config の hook-scripts/block-scratchpad-hardcoded-path.py を移したもの。
//
// CLAUDE.md は `bin/scratchpad` を使えと決めているが、守られない。実測: 2026-08-27 のセッションで直書き 17 回 / CLI 0 回、
// 2026-09-06 の akapen では直書き 82 回 / CLI 0 回で、規約を書いた後にむしろ悪くなった。
// 理由ははっきりしている: harness の環境の説明が、そのセッションの scratchpad の絶対パスをそのまま見せてくる。
// 目の前の文字列を写せば動くので、CLI を思い出すきっかけが無い。規則として書いても効かないので塞ぐ。
// 直書きの害は長さではない:
//   - 古いノートや memory からパスを写すと、別のセッションの scratchpad に黙って書く
//   - セッションの uuid を含むので、同じ命令が次のセッションで壊れる
//   - `/tmp/claude-<uid>/` 直下や素の `/tmp` に縮めると、並んで走るセッションとぶつかる
// block-claude-config-hardcoded-path と同じ方針 (引用符と heredoc の中身は落とす、読めない入力は止める)。
import type { Handler } from "../../../core/io.ts";
import { PyError } from "../../../core/py-error.ts";
import { pyGet } from "../../../core/py-value.ts";
import { pyTruthy } from "../../../core/text.ts";
import { pyCompile } from "./collect-pyregex.ts";
import { loadPayload, PARSE_DENIAL, pyCrash, pyIgnoreCaseI, stripLiterals, surfaceAny } from "./py-gate.ts";

const NAME = "block-scratchpad-hardcoded-path";

// /tmp/claude-<uid>/<cwd を符号にしたもの>/<session uuid>/scratchpad の、セッション固有の部分まで書いたものだけを見る。
// `/tmp/claude-0/` で止まっているものは、そもそも scratchpad を指していないかもしれないので拾わない
const SCRATCHPAD = String.raw`/tmp/claude-\w+/[^/\s'"]+/` + String.raw`[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`;
// セッションの dir の下には scratchpad の兄弟として tasks/ がある (background task の出力先で、scratchpad の CLI からは
// 辿れない)。同じ直書きでも案内する先が違う (scratchpad ではなく Read の道具と完了の通知) ので分ける
const TASK_OUTPUT = `${SCRATCHPAD}/tasks/([\\w-]+)`;

const DENIAL = `BLOCKED: scratchpad の絶対パスを直書きしています。

このパスはセッション固有です。写して使うと次の 3 つが起きます:

  - 古いノートや memory から写すと、別セッションの scratchpad に黙って書き込む
  - session uuid を含むので、同じコマンドが次のセッションで壊れる
  - /tmp や /tmp/claude-<uid>/ に縮めると、並列セッションと名前が衝突する

CLI で解決してください:

  SP=$(scratchpad)          # このセッションの scratchpad
  scratchpad shots/01.png   # 中のパスも作れる

env が無ければ空文字ではなく exit 2 で落ちるので、$SP が空のまま進みません。

harness の環境説明にこのパスが出ていますが、それは「どこにあるかの説明」であって
コマンドに書き写すためのものではありません。

詳細は global CLAUDE.md の CLI tools 節 (scratchpad) を参照。
`;

const taskDenial = (taskId: string) => `BLOCKED: background task の出力を Bash から絶対パスで読んでいます。

Read ツールでそのパスを読んでください。Agent の出力は subagent の transcript なので読まず、
完了通知を待ちます。output が空なのは死亡の証拠にならず、\`ps\` にも出ません。終了は harness の
通知で受けます (即死も failed の通知で届く)。止めるなら TaskStop の task_id=${taskId} です。

このパスは harness が task 通知に出しますが、写して使うと scratchpad の直書きと
同じ事故が起きます (古い記録から写して別セッションのファイルを読む / session uuid
を含むので次のセッションで壊れる)。

詳細は global CLAUDE.md の「仕掛けた ≠ 動いている」節を参照。
`;

export const blockScratchpadHardcodedPath: Handler = async (ctx) => {
  const loaded = await loadPayload(ctx);
  if (!loaded.ok) {
    ctx.err(PARSE_DENIAL);
    return 2;
  }
  try {
    const command = surfaceAny(pyGet(pyGet(loaded.value, "tool_input", new Map()), "command", ""));
    if (!pyTruthy(command)) return 0;
    const stripped = stripLiterals(command as string);
    const task = pyCompile(pyIgnoreCaseI(TASK_OUTPUT), "i").exec(stripped);
    if (task) {
      ctx.err(taskDenial(task[1] ?? ""));
      return 2;
    }
    if (pyCompile(pyIgnoreCaseI(SCRATCHPAD), "i").test(stripped)) {
      ctx.err(DENIAL);
      return 2;
    }
    return 0;
  } catch (e) {
    if (e instanceof PyError) return pyCrash(ctx, NAME, e);
    throw e;
  }
};
