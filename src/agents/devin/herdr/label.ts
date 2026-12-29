// label の公開 (source=ta:devin-label) と、bin/claude-auto-label の入口の問い (この Devin の pane か)。
//
// herdr の token は pane ごとに名前で持たれ、別の source の clear でも消える。古い report を捨てる seq の比較は source ごとにしか
// 効かない (どちらも herdr 0.9.5 の隔離 server で実測、2026-12-07)。そこで label を書くのは publishLabel だけにする
// (UserPromptSubmit / SessionStart / Stop / SessionTitle / PostToolUse の各 hook の最後、rejudge の子、bin/claude-auto-label が
// label を書いた後に呼ぶ `_label <sid>`、SessionEnd の clear)。
// seq は ccx-agent を読む前に取るので、読み始めが後の書き手ほど seq が大きく、herdr が同じ source の古い seq を捨てて後の書き手が
// 勝つ。seq を取ってから ccx-agent が実際に読むまでの間に label が変わると順が入れ替わりうるが、auto-label は ccx に書いた後に必ず
// `_label` を呼ぶので、その後の公開が最後に勝つ。
// label と role は ccx-agent (`ccx-agent status --session <sid> --json`) の declared から引く。聞けなければ label は触らず、role の印は
// 付けない (claude の statusline が何も出さないのと同じ)。label と一緒に row_label (├👉 + 半角空白 + label。label が無ければ ├👉 だけ) も送る。
import { ROW_LABEL_PREFIX, rowValue } from "../../../core/herdr.ts";
import { clearArgs, epochNs, paneAgentSession, reportHead, seqArgs, tokenArgs } from "../../../core/herdr-report.ts";
import { which } from "../../../core/proc.ts";
import { cleanText, collapseWs, pyStrip } from "../../../core/text.ts";
import { Hk } from "./hk.ts";
import { sessionEnded } from "./state.ts";

export const AGENT = "devin";
export const LABEL_SOURCE = "ta:devin-label";

/**
 * ccx-agent が答える session の (label, role)。聞けなければ undefined (空と区別する: 空は「無い」で label を消すが、聞けなかった
 * ときに消すと、良い label が一時の失敗で消える)。宣言の無い項目 (文字列でない) は "" で、もう一方には響かない。
 * ファイルを直に読むフォールバックは持たない
 */
export async function ccxDeclared(hk: Hk, sid: string): Promise<{ label: string; role: string } | undefined> {
  if (sid === "") return undefined;
  const r = await hk.run(["ccx-agent", "status", "--session", sid, "--json", "--timeout", "500ms"], 1);
  if (r === undefined || r.code !== 0) return undefined;
  let root: unknown;
  try {
    root = JSON.parse(r.stdout);
  } catch {
    return undefined;
  }
  if (root === null || typeof root !== "object" || Array.isArray(root)) return undefined;
  const declared = (root as Record<string, unknown>).declared;
  if (declared === null || typeof declared !== "object" || Array.isArray(declared)) return undefined;
  const { label, role } = declared as Record<string, unknown>;
  // label は改行・タブを空白 1 つに畳む (token の値は 1 行)。制御文字を除いた後にも畳み直すので、制御文字と空白だけの label は
  // 空になり、二重の空白も残らない。role は statusline と同じく前後の空白を落として表と照らす
  return {
    label: typeof label === "string" ? collapseWs(cleanText(collapseWs(label))) : "",
    role: typeof role === "string" ? pyStrip(cleanText(role)) : "",
  };
}

/** sname と navigator title に載せる role (聞けなければ空) */
export async function declaredRole(hk: Hk, sid: string): Promise<string> {
  return (await ccxDeclared(hk, sid))?.role ?? "";
}

/**
 * label の token を pane に送る (label の書き手はここだけ)。SessionEnd の後は送らない (遅れて来た auto-label が消した表示を戻さない
 * ため)。聞けなければ触らない。
 * 戻り値: true 送った / false 送りに失敗 / undefined 送る必要が無かった (終了済み・聞けない)。
 * seq は終了の確認と ccx-agent の読みより前に取る: 読み始めが後の書き手ほど seq が大きいので、古い label が新しい label を
 * 上書きしない。SessionEnd の clear の seq はその hook の入口の値なので、入口より前に読み始めた公開は負け、後に始まった公開は
 * (終了印が入口の直後に書かれるので) 印を見て送らない。入口で seq を取ってから終了印を書くまでの間 (µs) に始まった公開だけは
 * clear に勝ちうる (受け入れた差)
 */
export async function publishLabel(hk: Hk, pane: string, sid: string): Promise<boolean | undefined> {
  const seq = epochNs();
  if (sid === "" || sessionEnded(hk, sid)) return undefined;
  const declared = await ccxDeclared(hk, sid);
  if (declared === undefined) return undefined;
  const label = declared.label;
  const r = await hk.run([
    ...reportHead("pane", pane, LABEL_SOURCE, AGENT),
    ...seqArgs(seq),
    ...(label !== "" ? tokenArgs("label", label) : clearArgs("label")),
    ...tokenArgs("row_label", rowValue(ROW_LABEL_PREFIX, label)),
  ]);
  if (r === undefined || r.code !== 0) {
    hk.log(`label report failed: ${Hk.why(r)}`);
    return false;
  }
  return true;
}

/**
 * この sid が HERDR_PANE_ID の pane の agent session なら pane id、そうでなければ undefined。herdr / pane の確認は hook の入口と同じ。
 * `devin -p` の子は呼び出し元の HERDR_PANE_ID を継ぐので、pane の agent session で持ち主を確かめる (呼び出し元の pane に label を
 * 送らないため)
 */
export async function ownedPane(hk: Hk, sid: string): Promise<string | undefined> {
  const pane = hk.env.HERDR_PANE_ID || "";
  if (sid === "" || pane === "" || hk.env.HERDR_ENV !== "1" || which("herdr", hk.env) === undefined) return undefined;
  const r = await hk.run(["herdr", "pane", "get", pane]);
  if (r === undefined || r.code !== 0) return undefined;
  return paneAgentSession(r.stdout) === sid ? pane : undefined;
}
