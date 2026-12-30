// Devin CLI の PreToolUse hook `guard`: claude-config の devin/policy.json の deny を、どの permission mode でも掛け直す
// (claude-config の devin/hooks/guard.py を移したもの。判定は次を除いて Python 版と同じ: glob の展開は上限を越えたら止め、
// パスを期限の内に見終えられないほど長い語も止め、zsh の書き方 (`{` か `=` で始まる語と、tables.ts の LAUNCHERS の 4 語) と実行ファイルへの書き込みと
// glob の記号があるコマンド名・サブコマンド (`yarn npm` の次の語も) と 3 万字を越えるコマンドも止め、`NAME+=` / `NAME[添字]=` と zsh だけの名前 (`1=`) の前置きも代入として読み飛ばす。
// ただし `[` より前に / があるサブコマンドの語は通す)。
//
// 製品側 (Devin) の deny だけに頼らず、ここ 1 か所で当てる。hook はどの mode でも走るので、deny の一覧 (guard.allow_write を除く) を
// ここで掛け直す。
//
// 守る相手は弱いモデルのしくじり (パッケージの公開、ssh や cloud の CLI、.env を読む、dotfiles を書き換える) で、敵ではない。
// git と gh は絞らない (個人の repo では Devin が PR まで運ぶ)。shell の文の deny は完全にはできないので exec は fail-closed:
// guard が読めない形 (展開・予約語・shell / eval / launcher・subcommand の前の知らない option・inf-run の決まった形以外) は止める。
// `devin cloud` / `devin --cloud` は Devin Cloud の利用が別に課金されるので policy に関わらず止める。
// 詳しい説明は claude-config の skills/ta.devin/SKILL.md (「権限で絞る」)。
//
// 呼び方: `cc-runtime devin hook guard --clone <claude-config の checkout の絶対パス>` (Devin の設定に書く)。
// Python 版は script の隣 (`<checkout>/devin/hooks/guard.py`) から policy を探していたが、Bun 版は 1 本のバイナリなので
// checkout の場所を引数で受ける。policy は `<clone>/devin/policy.json`、`<clone>/**` は policy に関わらず Write を止める。
// Python 版の guard.py は clone の中にいたので `<clone>/**` の deny が guard 自身も守っていた。バイナリは clone の外にいるので、
// 動いている実行ファイル (process.execPath の realpath) も同じく Write を止める。
// --clone が無い・空・相対・`..` の要素入り・dir でない・glob の記号入り (symlink の先も)・他の引数があるなど、argv が決まった形で
// なければ全部止める。
//
// Devin は exit 2 以外を「止めない」と読む (落ちても timeout でも通る) ので、失敗はどこでも exit 2 で止める:
// 止めるときは stdout に `{"decision": "block", "reason": "guard: ..."}` (Python の json.dumps と同じバイト列) と exit 2、
// 通すときは何も書かずに exit 0。
import { statSync } from "node:fs";
import { join } from "node:path";
import type { Handler } from "../../../core/io.ts";
import type { Json } from "../../../core/payload.ts";
import { isDict, pyDictGet, PyError, pyExcText, pyGetItem, pyIter } from "../../../core/py-error.ts";
import { fnmatchcase } from "../../../core/py-glob.ts";
import { pyDumpsAscii } from "../../../core/py-json.ts";
import { PyJsonError, pyLoads } from "../../../core/py-json-loads.ts";
import { fsEncode, type GlobBudget, normpath, realpath } from "../../../core/py-os.ts";
import { pyPlain, type PyVal } from "../../../core/py-value.ts";
import { pyTruthy } from "../../../core/text.ts";
import { block, type Env, type GlobLimit, GuardBlock, type GuardCtx, origOf } from "../guard/context.ts";
import { checkExec } from "../guard/exec.ts";
import { deniedAfterAllow, readDenyBelow, type ToolInput } from "../guard/paths.ts";
import { loadPolicy } from "../guard/policy.ts";
import { READ_TOOLS, WRITE_TOOLS } from "../guard/tables.ts";
import { toolPaths } from "../guard/tools.ts";

const USAGE = "run as `cc-runtime devin hook guard --clone <absolute path of the claude-config checkout>`";

/** argv から clone の場所を取る。決まった形 (`--clone <既存の dir の絶対パス>`) でなければ止める */
function cloneFromArgv(argv: readonly string[]): string {
  const got = JSON.stringify(argv);
  if (argv.length !== 2 || argv[0] !== "--clone") block(`unexpected arguments ${got}; ${USAGE}`);
  const raw = argv[1] ?? "";
  // glob の記号があると `<clone>/**` の deny が fnmatch の pattern になって clone を外しうるので断る
  if (raw === "" || !raw.startsWith("/") || /[*?[]/.test(raw)) block(`--clone must be an absolute path without glob characters (got ${got}); ${USAGE}`);
  // 字面で畳むと、symlink を挟んだ `..` (`<link>/..`) は指した先と別の dir を policy の根にする
  if (raw.split("/").includes("..")) block(`--clone must not contain \`..\` elements (got ${got}); ${USAGE}`);
  // Python 版の CLONE は os.path.abspath から作るので、字面で畳む (symlink は deny の側で解く)
  const clone = normpath(raw);
  let isDir = false;
  try {
    isDir = statSync(fsEncode(clone)).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) block(`--clone is not an existing directory (got ${got}); ${USAGE}`);
  // deny の glob は realpath した clone で当てるので、symlink の先の `*` も pattern になって言った以上に当たる
  if (/[*?[]/.test(realpath(clone))) block(`--clone resolves to a path with glob characters (got ${got}); ${USAGE}`);
  return clone;
}

/** stdin を UTF-8 として読む。Python の sys.stdin (UTF-8 の locale) と同じく、壊れた UTF-8 は投げ、BOM は残す (json で落ちる) */
function decodeStdin(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

const GLOB_NAMES = 200_000;
const GLOB_MS = 5_000;

/**
 * glob の展開の上限 (名前の数と期限)。期限は stdin を読み終え、argv と実行ファイルのパスを確かめた後、payload の decode・parse と
 * policy の読み込みの前から数える (stdin を読む時間は含まない)。Devin の hook の timeout (Devin の設定で 10 秒) に当たると
 * 呼び出しが通るので、その前に自分で止める。開発機の実測 (負荷 6 前後): 上限に近い 18.7 万件の展開と照合で、読む道具 (ls) は
 * 3.75 秒・RSS 約 240 MB、書く道具 (rm) は同じ一致を 3 度照合するので 18.2 万件で 4.73 秒。期限の 5 秒に近く、負荷しだいで止まる側に倒れる。
 * 一致の全部が symlink を通る形 (pnpm の node_modules/*\/package.json) は symlink の途中の綴りも照合するので、5 万件で ls / cat が 3.6 秒、
 * rm が 4.3 秒・RSS 約 300 MB (Bun 1.4.4、負荷 7 前後、1 回ずつ)。
 * 期限は syscall の合間の決まった所 (列挙の前後、照合の前、パスを解く途中の 64 要素ごと) でだけ見るので、1 回の syscall が固まった
 * (応答しない mount) ときと、その間の計算 (候補の文字列を作るなど) は縛れない。ファイル系の道具は照合の前に期限を見ないので、
 * 短いパスがいくら多くても止めない。
 * DEVIN_GUARD_GLOB_LIMIT / DEVIN_GUARD_GLOB_MS はテストが小さくするためのもので、既定より大きくはできない
 */
export function globLimit(env: Env): GlobLimit {
  // 10 進の数字だけを受ける (" " や "1e2" は既定に戻す)。既定より大きい値は既定に揃える
  const pick = (v: string | undefined, max: number): number => (v !== undefined && /^\d+$/.test(v) ? Math.min(Number(v), max) : max);
  return { names: pick(env.DEVIN_GUARD_GLOB_LIMIT, GLOB_NAMES), ms: pick(env.DEVIN_GUARD_GLOB_MS, GLOB_MS) };
}

function globBudget(limit: GlobLimit): GlobBudget {
  return { entries: limit.names, until: performance.now() + limit.ms };
}

function inspect(env: Env, argv: readonly string[], stdin: Uint8Array): void {
  const clone = cloneFromArgv(argv);
  const selfDeny = realpath(process.execPath);
  // fnmatch の pattern になって自分から外れうるので、clone の glob 記号と同じく断る
  if (/[*?[]/.test(selfDeny)) block(`the guard's own executable path has glob characters (got ${JSON.stringify(selfDeny)})`);
  const limit = globLimit(env);
  const g: GuardCtx = { env, clone, cloneDeny: `${clone}/**`, selfDeny, orig: new Map(), realBases: new Map(), glob: globBudget(limit), globLimit: limit, expanded: new Map(), matchHops: new Map(), links: new Map() };
  const text = decodeStdin(stdin);
  // Python の json.loads の写し (NaN / Infinity は読み、桁の多すぎる整数と深すぎる入れ子は読まない) で読む
  let loaded: PyVal;
  try {
    loaded = pyLoads(text);
  } catch (e) {
    if (!(e instanceof PyJsonError)) throw e;
    if (e.limit) block("could not inspect the tool call (the payload JSON nests 9999 levels or more, or has an integer past 4300 digits)");
    throw new PyError("JSONDecodeError", e.message);
  }
  const data = pyPlain(loaded) as Json;
  const tool = pyGetItem(data, "tool_name");
  const rawInput = pyDictGet(data, "tool_input");
  const ti = pyTruthy(rawInput) ? (rawInput as Json) : {};
  if (typeof tool !== "string" || tool === "" || !isDict(ti)) block("unexpected hook payload");
  const input: ToolInput = ti;
  const rules = loadPolicy(g, join(clone, "devin", "policy.json"));
  for (const pattern of pyIter(rules.tools)) {
    if (fnmatchcase(tool, pattern)) block(`tool \`${tool}\` is denied by devin/policy.json`);
  }
  if (tool === "exec") {
    const command = pyGetItem(input, "command");
    if (typeof command !== "string") block("tool_input.command is not a string");
    checkExec(g, command, rules, input);
  } else if (READ_TOOLS.has(tool) || WRITE_TOOLS.has(tool)) {
    const kind = READ_TOOLS.has(tool) ? "Read" : "Write";
    for (const p of toolPaths(g, tool, input)) {
      let hit = deniedAfterAllow(g, p, kind === "Read" ? rules.Read : rules.Write, kind === "Write" ? rules.allowWrite : []);
      // 祖先から再帰で探すと deny の dir に届く
      if (hit === undefined && (tool === "grep" || tool === "glob")) hit = readDenyBelow(g, p, rules.Read);
      if (hit !== undefined) block(`${tool} on ${p} is denied by ${kind}(${origOf(g, hit)})`);
    }
  }
}

export const guard: Handler = async (ctx) => {
  let reason: string | undefined;
  try {
    const stdin = ctx.stdinBytes !== undefined ? await ctx.stdinBytes() : new TextEncoder().encode(await ctx.stdin());
    inspect(ctx.env, ctx.argv, stdin);
  } catch (e) {
    // 想定外の失敗も通さない (Python 版の except Exception)
    reason = e instanceof GuardBlock ? e.reason : `could not inspect the tool call (${pyExcText(e)})`;
  }
  if (reason === undefined) return 0;
  try {
    ctx.out(`${pyDumpsAscii({ decision: "block", reason: `guard: ${reason}` })}\n`);
  } catch {
    // 書けなくても exit 2 で止める
  }
  return 2;
};
