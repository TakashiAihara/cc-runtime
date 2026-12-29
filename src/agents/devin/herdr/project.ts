// hook herdr が pane に出す「どこで・何を」の値: project の dir と repo / did / branch、origin の GitHub slug、kaneo の task、
// navigator の title の並び。
import { basename, dirname, join } from "node:path";
import { isFile } from "../../../core/fsx.ts";
import { abbreviate, isKnownRole } from "../../../core/herdr.ts";
import { readKaneoRecord } from "../../../core/kaneo-session.ts";
import { homeOf } from "../../../core/proc.ts";
import { normpath } from "../../../core/py-os.ts";
import { cleanText, collapseWs, pyHead, pyStrip } from "../../../core/text.ts";
import type { Hk } from "./hk.ts";
import type { PrMeta } from "./gh.ts";

/** project の dir (DEVIN_PROJECT_DIR、無ければ cwd)。末尾の / が残ると basename が空になり repo / did が clear されるので正規化する */
export function projectDir(hk: Hk): string {
  const d = hk.env.DEVIN_PROJECT_DIR;
  if (d) return normpath(d);
  try {
    return normpath(process.cwd());
  } catch {
    // repodir の削除などで cwd が消えている。報告は続ける
    return "";
  }
}

/** ccx の repodir だけが .git/ccx.json を持つ。basename が did */
export function repoDid(cwd: string): string {
  return isFile(join(cwd, ".git", "ccx.json")) ? basename(cwd) : "";
}

/** repo の名前 (ccx の repodir なら親の名前)。短縮はしない */
export function repoName(cwd: string): string {
  return repoDid(cwd) !== "" ? basename(dirname(cwd)) : basename(cwd);
}

/** pane / workspace の token に載せる repo の短縮名 (claude-config85 -> cfg85) */
export function repoToken(cwd: string): string {
  return cleanText(abbreviate(repoName(cwd)));
}

export async function gitBranch(hk: Hk, cwd: string): Promise<string> {
  const r = await hk.run(["git", "-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], 2);
  if (r === undefined || r.code !== 0) return "";
  const b = pyStrip(r.stdout);
  return b === "HEAD" ? "" : b;
}

/**
 * origin/HEAD が指すブランチ名。origin/HEAD が無い repo (clone ではなく init したもの) は main として扱う
 * (statusline-command.sh と同じ)。git が timeout / 起動できないときは "" (どのブランチとも一致せず 🔨 を出す側。main に倒すと
 * 既定が develop の repo の main で 🔨 が消える)。origin/HEAD が refs/remotes/origin/ の外を指すときは main とみなす
 */
export async function gitDefaultBranch(hk: Hk, cwd: string): Promise<string> {
  const r = await hk.run(["git", "-C", cwd, "symbolic-ref", "refs/remotes/origin/HEAD"], 2);
  if (r === undefined) return "";
  // --short は同名のローカル ref があると remotes/origin/<b> を返すので、完全名から剥がす
  const b = r.code === 0 ? pyStrip(r.stdout) : "";
  const prefix = "refs/remotes/origin/";
  return b.startsWith(prefix) ? b.slice(prefix.length) : "main";
}

const GITHUB_REMOTE = /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/)?(?:[^/@\s]+@)?(?:www\.)?github\.com(?::\d+)?[:/]([^/\s]+\/[^/\s]+)/;

/**
 * origin remote の GitHub slug (owner/repo)。github.com が URL の host であることを要求する (文字列のどこかに "github.com" が
 * あれば良いとすると、gitlab.example/github.com/o/r.git のような別 host を誤認して無関係な GitHub repo の PR を出しうる)。
 * port 付き (github.com:443) や www. 付きも host として認める。GitHub 以外の remote / remote 無しでは ""
 */
export async function githubSlug(hk: Hk, cwd: string): Promise<string> {
  const r = await hk.run(["git", "-C", cwd, "remote", "get-url", "origin"], 2);
  if (r === undefined || r.code !== 0) return "";
  const m = GITHUB_REMOTE.exec(pyStrip(r.stdout));
  return m ? (m[1] ?? "").replace(/\.git$/, "") : "";
}

/** kaneo の task の表示 (どれも行頭の絵文字は付けない。row_* が出す) */
export type KaneoTask = {
  /** navigator title 用: "📋 <board> #<num> <title>" (検索用に調整済みの並びなので変えない) */
  display?: string;
  /** task token: "#<num> <title>" */
  task?: string;
  /** board token: "<workspaceName>/<projectName>" (無ければ空) */
  board?: string;
  /** navigator title の kaneo 参照: "<projectSlug>#<num>" */
  ref?: string;
};

/**
 * `kaneo session attach` が書くローカル記録から task token と navigator title 用の参照を作る。置き場は kaneo session 本体と
 * 同じ解決: XDG_CONFIG_HOME が非空ならそれ、空・未設定なら ~/.config の下の kaneo/sessions/<sid>.json (旧名の kn/sessions も
 * fallback で読む)。devin で attach するには bin/kaneo-session (herdr pane の agent_session から id を引く wrapper) を使う。
 * statusline-command.sh は ~/.config 決め打ちのままなので、XDG_CONFIG_HOME を設定した環境では claude と devin で task の表示が
 * ずれうる。こちらは書き込み側 (kaneo session) の解決に合わせる。
 * attach していない / store が無い / 形式が違うときは {}
 */
export function kaneoTask(hk: Hk, sid: string): KaneoTask {
  if (!/^[A-Za-z0-9_-]+$/.test(sid)) return {};
  const base = hk.env.XDG_CONFIG_HOME || join(homeOf(hk.env), ".config");
  const rec = readKaneoRecord(base, sid);
  if (rec.status !== "ok") return {};
  const d = rec.data;
  if (d === null || typeof d !== "object" || Array.isArray(d)) return {};
  const o = d as Record<string, unknown>;
  const num = o.number;
  // NaN / inf は Python の int() で落ちる。壊れた store で hook を止めない
  if (typeof num !== "number" || !Number.isFinite(num)) return {};
  const n = Math.trunc(num);
  const title = o.title;
  if (typeof title !== "string" || pyStrip(title) === "") return {};
  const s = (k: string): string => {
    const v = o[k];
    return typeof v === "string" ? v : "";
  };
  const board = [s("workspaceName"), s("projectName")].filter((x) => x !== "").join("/");
  const display = `📋 ${board !== "" ? `${board} ` : ""}#${n} ${title}`;
  return {
    display: cleanText(collapseWs(display)),
    task: cleanText(collapseWs(`#${n} ${title}`)),
    board: board !== "" ? cleanText(collapseWs(board)) : "",
    ref: s("projectSlug") !== "" ? cleanText(`${s("projectSlug")}#${n}`) : "",
  };
}

/** prtitle token: "#<num> <title>" (title の改行は空白に畳む。_clean_text は除くだけで空白にしないので語が癒着する) */
export function prTitleToken(pr: PrMeta): string {
  const num = pr.number;
  if (!num) return "";
  const t = typeof pr.title === "string" ? collapseWs(pr.title) : "";
  return t !== "" ? `#${num} ${t}` : `#${num}`;
}

/**
 * navigator / pane の title。statusline-command.sh の herdr_title と同じ並び: session title (role の絵文字つき) → role の語 →
 * kaneo 参照 (slug#N) → 🔀#N → 📋 board task → PR title。label / repo / branch / sid は入れない (workspace 名と cwd で
 * 引けるので重複)。herdr は title を 80 文字で切るので、長い語を後ろに置くこの並びをそのまま使う
 */
export function navTitle(title: string, task: KaneoTask, pr: PrMeta, role = ""): string {
  const parts: string[] = [];
  if (title !== "") parts.push(title);
  if (role !== "" && isKnownRole(role)) parts.push(role);
  if (task.ref) parts.push(task.ref);
  if (pr.number) parts.push(`🔀#${pr.number}`);
  if (task.display) parts.push(task.display);
  const pt = typeof pr.title === "string" ? pr.title : "";
  if (pt !== "") parts.push(cleanText(collapseWs(pt)));
  return pyHead(cleanText(collapseWs(parts.join(" "))), 200);
}
