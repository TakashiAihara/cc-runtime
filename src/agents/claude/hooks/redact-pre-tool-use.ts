// PreToolUse: 秘密がコマンドラインに乗ったまま実行されるのを止める。
// claude-config の hook-scripts/redact-pre-tool-use.py を移したもの。検出は collect-redact.ts の Redactor
// (redact_lib.py を移したもの。規則と、出力側が伏せた値の指紋の対応表は Python の proxy・収集と共有する)。
//
// 出力側 (redact-post-tool-use) が守るのは「ツール出力がモデルに入ること」で、この hook が守るのは
// 「Claude が打ったコマンドの中身が実行先に残ること」。別物で、実害は後者だった (DB password が実行先の
// session 履歴に残った)。
//
// 止めるしかない理由: updatedInput でマスクすると実行されるコマンドそのものが変わる。psql のパスワードを伏せたら
// 接続できない。伏せて実行することに意味が無いので、ここは拒否だけを返す。
//
// 何を見るか:
//   1. 指紋照合 — 出力側が伏せた値がコマンドラインに現れたら止める (Secrets Manager から出した値をそのまま次の
//      コマンドに貼る形)。ただし外に出るコマンドに限る。出力側は代入形 (`token: <8 文字以上の 1 語>`) も伏せるので、
//      ソースを読ませただけで指紋の対応表が汚れる。それを全コマンドの拒否に使うと、ソースの普通の語が使えなくなる。
//      ローカルで完結する呼び出しは元から対象外 (実測では指紋経路の deny 49 件が全部ローカルだった:
//      scratchpad へのコード書き込みと、自分で立てたサーバへの 127.0.0.1 / LAN の curl)。
//   2. 形が確定しているパターンだけ — AWS のキー、秘密鍵ブロック、JWT のように、それ以外の何かではありえないもの。
//      `DB_PASSWORD=...` のような代入形は入れない (compose ファイルを書く手が止まるほうが害が大きい)。
//
// 壊れたときの向き: 照合できるのに照合しなかった、が最悪なので、判定材料が揃っているときは必ず判定する。
// 規則か payload が読めないときは通す (ここで全ツール呼び出しを止めると復旧の手段まで奪う)。通した事実は stderr に出す。
// Python 版が try の外で落ちるところ (payload が dict でない、対応表が dict でない、片割れの surrogate の指紋) は、
// 同じく exit 1 で落ちる (Claude Code では止めない失敗)。
import type { Handler } from "../../../core/io.ts";
import { PyError } from "../../../core/py-error.ts";
import { pyJsonString } from "../../../core/py-json.ts";
import { isDict, pyStr, type PyVal } from "../../../core/py-value.ts";
import { cpLen, pyTruthy } from "../../../core/text.ts";
import { translatePy } from "./collect-pyregex.ts";
import { Redactor } from "./collect-redact.ts";
import { readPyPayload } from "./py-payload.ts";
import { noGet, pyCrash, pyExcStr, redactMapPath } from "./redact-hook.ts";

/** Python の pattern を、1 つ目の当たりを探す (re.search) 用の RegExp にする */
function pySearch(src: string, flags = ""): RegExp {
  const t = translatePy(src, flags);
  return new RegExp(t.source, `u${t.flags}`);
}

// コマンドラインを値の候補に割る。空白だけでなく、URL やヘッダに埋まった形も取れるようにする
// (postgres://user:PASS@host, Authorization: Bearer X)。
// Python の re.split は長さ 0 の当たり (区切り記号の前後) の扱いが JS の split と違い、空の要素の出方が変わる。
// 空でない要素は同じになる (長さのある当たりは区切り記号を含まない空白などの並びだけなので) ので、空の要素は捨てて使う
const TOKEN_SPLIT = pySearch("[\\s'\"`,;|&<>(){}\\[\\]]+|(?<=[:=@/])|(?=[:=@/])");
/** tok.strip("'\"`:=@/ \t") で落とす文字 */
const TOKEN_STRIP = new Set([..."'\"`:=@/ \t"]);

function stripChars(s: string, chars: ReadonlySet<string>): string {
  let a = 0;
  let b = s.length;
  while (a < b && chars.has(s[a]!)) a++;
  while (b > a && chars.has(s[b - 1]!)) b--;
  return s.slice(a, b);
}

/** 8 文字以上の候補 (重複は除く) */
function candidates(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const piece of text.split(TOKEN_SPLIT)) {
    if (!piece) continue;
    const tok = stripChars(piece, TOKEN_STRIP);
    if (cpLen(tok) < 8 || seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
  }
  return out;
}

// ローカルのファイルを読み書きするだけのツール。値がどこにも送られないので指紋照合の対象にしない。
// ここを対象にすると、ソースに出てくる語を伏せられた時点でそのファイルが編集できなくなる。
const LOCAL_TOOLS: ReadonlySet<string> = new Set(["Edit", "Write", "NotebookEdit", "Read", "Glob", "Grep"]);

// リモートで実行される / リモートに送られる形。ここに挙がっていないものはローカル扱いになるので、増えたら足す。
// Python 版は re.VERBOSE で書いてある。空白とコメントを落とした同じ pattern (sre の解析結果が一致することを確かめた)
const REMOTE_CMD = pySearch(
  "\\b(?:ssh|scp|sftp|rsync)\\b|\\baws\\s+ssm\\s+(?:start-session|send-command)\\b|\\bkubectl\\s+(?:exec|cp|run)\\b|\\bdocker\\s+(?:-H|--host)\\b",
);
const URL = (() => {
  const t = translatePy("\\b[a-z][a-z0-9+.-]*://([^/\\s'\\\"`|;)]+)", "i");
  return new RegExp(t.source, `gu${t.flags}`);
})();
// port は数字とは限らない。shell 変数のまま書かれる ($PORT / ${p})
const LOCAL_HOST = pySearch(
  "^(?:localhost|127\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}|\\[?::1\\]?|0\\.0\\.0\\.0|192\\.168\\.\\d{1,3}\\.\\d{1,3}" +
    "|10\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}|172\\.(?:1[6-9]|2\\d|3[01])\\.\\d{1,3}\\.\\d{1,3})(?::[^/\\s'\\\"]*)?$",
  "i",
);

/**
 * このコマンドの中身が、この機械の外に残りうるか。残らないなら指紋照合をしない。
 * 外に出る形を名指しする (漏れた形はローカル扱いになるが、形が確定しているパターンの経路は無条件で残る)。
 * 限界: ヒアドキュメントで書くファイルの中身に外部 URL があると、宛先と区別できずに外扱いになる
 */
function leavesHost(cmd: string): boolean {
  if (REMOTE_CMD.test(cmd)) return true;
  for (const m of cmd.matchAll(URL)) {
    const g = m[1]!;
    const host = g.slice(g.lastIndexOf("@") + 1);
    if (!LOCAL_HOST.test(host)) return true;
  }
  return false;
}

/** dict の値と list の要素をたどって、文字列を出てくる順に全部 */
function stringsIn(v: PyVal): string[] {
  const out: string[] = [];
  // 再帰にしない: payload は 9998 段まで読むので、辿れる深さを JS の stack に依らせない (Bun 1.5.0 のバイナリでは再帰でも
  // 9998 段を辿れたが、余裕は測っていない)
  const todo: PyVal[] = [v];
  while (todo.length > 0) {
    const x = todo.pop()!;
    if (typeof x === "string") out.push(x);
    else if (isDict(x) || Array.isArray(x)) {
      const kids = [...x.values()];
      for (let i = kids.length - 1; i >= 0; i--) todo.push(kids[i]!);
    }
  }
  return out;
}

/** Python の sorted(set(...)) (code point の順) */
function pySortedUnique(xs: string[]): string[] {
  const cmp = (a: string, b: string): number => {
    const x = Array.from(a, (c) => c.codePointAt(0)!);
    const y = Array.from(b, (c) => c.codePointAt(0)!);
    for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
    return x.length - y.length;
  };
  return [...new Set(xs)].sort(cmp);
}

export const redactPreToolUse: Handler = async (ctx) => {
  const payload = await readPyPayload(ctx);
  if (payload === undefined) {
    // 止めない (復旧の手段まで奪う) が、照合していないことは残す。Python 版はここで黙る
    ctx.err("redact-pre-tool-use: cannot read the payload; not checked\n");
    return 0;
  }
  if (!isDict(payload)) return pyCrash(ctx, noGet(payload));
  const toolInput = payload.get("tool_input");
  if (toolInput === undefined || !pyTruthy(toolInput)) return 0;

  let r: Redactor;
  try {
    r = new Redactor(ctx.env, redactMapPath(payload, ctx.env));
  } catch (e) {
    // home が決まらない RuntimeError は Python 版でも try の外
    if (e instanceof PyError && e.name === "RuntimeError") return pyCrash(ctx, e);
    ctx.err(`redact-pre-tool-use: ${pyExcStr(e)}\n`);
    return 0;
  }

  try {
    const tv = payload.get("tool_name");
    const tool: PyVal = tv !== undefined && pyTruthy(tv) ? tv : "";
    // `tool not in _LOCAL_TOOLS` は set の照合なので、list / dict は hash できず TypeError
    if (Array.isArray(tool) || isDict(tool)) {
      throw new PyError("TypeError", `unhashable type: '${Array.isArray(tool) ? "list" : "dict"}'`);
    }
    let matchFingerprints = !(typeof tool === "string" && LOCAL_TOOLS.has(tool));
    if (tool === "Bash" || tool === "BashOutput") matchFingerprints = stringsIn(toolInput).some(leavesHost);

    const hits: string[] = [];
    for (const text of stringsIn(toolInput)) {
      if (matchFingerprints) {
        for (const tok of candidates(text)) {
          const ph = r.isKnown(tok);
          if (ph !== undefined && pyTruthy(ph)) hits.push(`${pyStr(ph)} (この会話で既に伏せた値)`);
        }
      }
      for (const [, category, ruleId] of r.findInputBlocking(text)) hits.push(`${ruleId} (${category})`);
    }
    if (hits.length === 0) return 0;

    const reason =
      "秘密がコマンドラインに乗っています: " +
      pySortedUnique(hits).join(", ") +
      "。実行するとコマンド全体が実行先に残ります (SSM session 履歴、" +
      "リモートの shell 履歴、サーバ側のログ)。一度出ると取り消せません。" +
      "値を伏せて実行しても意味が無いので、この呼び出しは止めます。" +
      "inf-run で環境変数として渡し、コマンドには変数名だけを書いてください。";
    ctx.out(
      `{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": ${pyJsonString(reason, true)}}}\n`,
    );
    return 0;
  } catch (e) {
    if (e instanceof PyError) return pyCrash(ctx, e);
    throw e;
  }
};
