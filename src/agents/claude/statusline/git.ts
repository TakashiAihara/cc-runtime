// git の行 (🌿 branch [状態] → base 🎯 milestone CI) と、進行中の操作 (⚠️) / stash (📦) / PR の進行状態。
// git は shell 版と同じ argv で呼ぶ。互いに依らない呼び出しは並べて走らせ、同じ呼び出し (rev-parse --git-dir) は 1 回にまとめる。
// PR と CI は gh 越し (ネットワーク) なので必ず裏で取る (cache.ts)。
import { existsSync } from "node:fs";
import { isDir, isFile } from "../../../core/fsx.ts";
import { bgCached, readFile, type CacheCtx } from "./cache.ts";
import { C_CYAN, C_GREEN, C_MAGENTA, C_RED, C_RED_B, C_RESET, C_YELLOW } from "./colors.ts";
import { capture, type Env } from "./proc.ts";
import { readFields, stripNl, testInt } from "./sh.ts";

/** gh pr list の --jq。偽の gh (spec) は本物の jq で適用するので、shell 版と同じ式を渡す */
export const PR_META_JQ = `
                          (([.[] | select(.state == "OPEN")] | first) // (sort_by(.number) | last)) as $p
                          | (($p.latestReviews // [])
                             | map(select((((.author.login // "") | ascii_downcase) as $l
                                           | (($l | test("\\\\[bot\\\\]$"))
                                              or ($l | test("^(coderabbitai|devin|copilot|dependabot)")))) | not))
                            ) as $hr
                          | [ ($p.milestone.title // ""),
                              ($p.baseRefName // ""),
                              (($p.number // "") | tostring),
                              (if $p.isDraft then "1" else "0" end),
                              ($p.state // ""),
                              (if (($hr | map(select(.state == "APPROVED")) | length) > 0) then "1" else "0" end),
                              (($hr | map(.submittedAt) | sort | last) as $t
                               | if $t == null then "" else ($t | fromdateiso8601 | tostring) end),
                              ($p.title // "")
                            ] | join("\\u001f")`;

/** gh pr checks の --jq */
export const CI_JQ = `[.[].bucket] as $b
                                  | if ($b | length) == 0 then ""
                                  elif ($b | any(. == "fail" or . == "cancel")) then "FAILURE"
                                  elif ($b | any(. == "pending")) then "PENDING"
                                  else "SUCCESS" end`;

export type GitInfo = {
  inRepo: boolean;
  branch: string;
  /** 🌿 の後ろ (" | branch ..." の形。shell 版の git_info) */
  info: string;
  /** ⚠️ MERGE など */
  statePart: string;
  stashPart: string;
  repoSlug: string;
  prNumber: string;
  prIsDraft: string;
  prState: string;
  prApproved: string;
  prHumanReviewEpoch: string;
  prTitle: string;
  ciState: string;
};

/** git を呼ぶ。-C <dir> は shell 版と同じく先頭に置く */
async function git(dir: string, env: Env, ...args: string[]): Promise<{ ok: boolean; out: string }> {
  const r = await capture(["git", "-C", dir, ...args], env);
  return { ok: r.code === 0, out: r.stdout };
}

/** tr の 1 バイトずつの置き換え (repo / branch の名前をキャッシュのファイル名にする) */
function trBytes(s: string, keep: (b: number) => boolean, repl: number | undefined): string {
  const out: number[] = [];
  for (const b of Buffer.from(s, "utf8")) {
    if (keep(b)) out.push(b);
    else if (repl !== undefined) out.push(repl);
  }
  return Buffer.from(out).toString("latin1");
}
const isNameByte = (b: number) => (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) || b === 0x5f || b === 0x2e || b === 0x2d;

export async function gitInfo(ctx: CacheCtx, currentDir: string): Promise<GitInfo> {
  const env = ctx.env;
  const g: GitInfo = {
    inRepo: false,
    branch: "",
    info: "",
    statePart: "",
    stashPart: "",
    repoSlug: "",
    prNumber: "",
    prIsDraft: "",
    prState: "",
    prApproved: "",
    prHumanReviewEpoch: "",
    prTitle: "",
    ciState: "",
  };
  // 無い dir に git -C は必ず失敗するので、起こさずに repo の外とみなす
  if (currentDir === "" || !existsSync(currentDir)) return g;
  const rp = await git(currentDir, env, "rev-parse", "--git-dir");
  if (!rp.ok) return g;
  g.inRepo = true;
  const gitDir = stripNl(rp.out);
  const [br, stash] = await Promise.all([
    git(currentDir, env, "--no-optional-locks", "branch", "--show-current"),
    git(currentDir, env, "stash", "list"),
  ]);
  g.branch = stripNl(br.out);

  // 進行中の操作。git_dir は repo の根では相対 (.git) で、描画の cwd から見る (shell 版のまま。spec の todo)
  let gstate = "";
  if (isFile(`${gitDir}/MERGE_HEAD`)) gstate = "MERGE";
  else if (isDir(`${gitDir}/rebase-merge`) || isDir(`${gitDir}/rebase-apply`)) gstate = "REBASE";
  else if (isFile(`${gitDir}/CHERRY_PICK_HEAD`)) gstate = "CHERRY-PICK";
  else if (isFile(`${gitDir}/REVERT_HEAD`)) gstate = "REVERT";
  else if (isFile(`${gitDir}/BISECT_LOG`)) gstate = "BISECT";
  if (gstate !== "") g.statePart = `⚠️ ${C_RED_B}${gstate}${C_RESET}`;
  // wc -l は改行を数える
  const stashN = stash.out.split("\n").length - 1;
  if (stashN > 0) g.stashPart = `📦 ${stashN}`;

  if (g.branch === "") return g;
  let info = ` | ${g.branch}`;
  if (gitDir.includes("/worktrees/")) {
    const name = gitDir.replace(/\/+$/, "").split("/").pop() ?? "";
    info += ` [wt:${name}]`;
  }
  const [st, remote] = await Promise.all([
    git(currentDir, env, "--no-optional-locks", "status", "--porcelain", "--branch"),
    git(currentDir, env, "--no-optional-locks", "remote", "get-url", "origin"),
  ]);
  const lines = stripNl(st.out).split("\n");
  const count = (re: RegExp) => lines.filter((l) => re.test(l)).length;
  const staged = count(/^[MADRC]/);
  const modified = count(/^ [MD]/);
  const untracked = count(/^\?\?/);
  const head = lines[0] ?? "";
  const ab = /\[(.*)\]/.exec(head)?.[1] ?? "";
  const ahead = Number(/ahead ([0-9]+)/.exec(ab)?.[1] ?? 0);
  const behind = Number(/behind ([0-9]+)/.exec(ab)?.[1] ?? 0);
  let ind = "";
  if (staged > 0) ind += `${C_GREEN}+${staged}${C_RESET}`;
  if (modified > 0) ind += `${C_YELLOW}~${modified}${C_RESET}`;
  if (untracked > 0) ind += `${C_RED}?${untracked}${C_RESET}`;
  if (ahead > 0) ind += `${C_CYAN}↑${ahead}${C_RESET}`;
  if (behind > 0) ind += `${C_MAGENTA}↓${behind}${C_RESET}`;
  if (ind !== "") info += ` [${ind}]`;

  // PR の meta (milestone / base / 番号) は TTL 300 秒、CI は 60 秒で裏で取る
  const remoteUrl = stripNl(remote.out);
  const slug = remoteUrl.replace(/.*github\.com[:/]/, "").replace(/\.git$/, "");
  g.repoSlug = slug;
  if (slug !== "") {
    const branchSafe = trBytes(g.branch.replaceAll("/", "_"), isNameByte, undefined);
    const repoSafe = trBytes(slug.replaceAll("/", "__"), isNameByte, 0x5f);
    const prData = bgCached(ctx, `/tmp/claude-pr-${repoSafe}@${branchSafe}`, 300, { f: "pr-meta", slug, branch: g.branch }, true);
    // IFS=$'\x1f' read -r の 8 つの変数 (最後の変数は残り全部を受ける)
    const f = readFields(prData, "\x1f", 8);
    const at = (k: number) => f[k] ?? "";
    const milestone = at(0);
    const baseRef = at(1);
    g.prNumber = at(2);
    g.prIsDraft = at(3);
    g.prState = at(4);
    g.prApproved = at(5);
    g.prHumanReviewEpoch = at(6);
    g.prTitle = at(7);
    if (baseRef !== "") info += ` → ${baseRef}`;
    if (milestone !== "") info += ` 🎯 ${milestone}`;
    if (g.prNumber !== "") {
      g.ciState = bgCached(ctx, `/tmp/claude-ci-${repoSafe}@${branchSafe}`, 60, { f: "ci-state", pr: g.prNumber, slug }, true);
      if (g.ciState === "SUCCESS") info += " ✅";
      else if (g.ciState === "FAILURE") info += " ❌";
      else if (g.ciState === "PENDING") info += " 🟡";
    }
  }
  g.info = info;
  return g;
}

/**
 * PR の進行状態 (🔨 PR なし / ✅ merged か closed / 📝 draft / 🟢 approved / 👀 レビュー中 / ⏳ 依頼済みで返事待ち)。
 * L0 の末尾と herdr sidebar の prstate 枠が同じ値を使う
 */
export async function prState(g: GitInfo, currentDir: string, home: string, env: Env): Promise<string> {
  if (g.prNumber === "") {
    // 既定ブランチでは出さない。branch が空 (repo の外 / detached) なら既定ブランチと一致しえないので git を呼ばない
    if (g.branch === "") return "🔨";
    const r = await git(currentDir, env, "--no-optional-locks", "symbolic-ref", "refs/remotes/origin/HEAD");
    const def = stripNl(r.out).replace(/^refs\/remotes\/origin\//, "");
    return g.branch === (def === "" ? "main" : def) ? "" : "🔨";
  }
  if (g.prState === "MERGED" || g.prState === "CLOSED") return "✅";
  if (g.prIsDraft === "1") return "📝";
  if (g.prApproved === "1") return "🟢";
  // ball marker = レビュー依頼を出した時刻。依頼後に人のレビューが来た / 自分が push したなら 👀 に戻す
  let ball = "";
  if (g.repoSlug !== "") {
    const text = readFile(`${home}/.claude/ball/${g.repoSlug.replaceAll("/", "__")}__${g.prNumber}`);
    if (text !== undefined) {
      for (const l of text.split("\n")) {
        const m = /^requested_at_epoch: *(.*)$/.exec(l);
        if (m) {
          ball = m[1] ?? "";
          break;
        }
      }
    }
    if (!/^[0-9]+$/.test(ball)) ball = "";
  }
  if (ball === "") return "👀";
  const r = await git(currentDir, env, "--no-optional-locks", "log", "-1", "--format=%ct");
  let last = stripNl(r.out);
  if (!/^[0-9]+$/.test(last)) last = "0";
  const ballN = Number(ball);
  const review = testInt(g.prHumanReviewEpoch);
  const reviewed = g.prHumanReviewEpoch !== "" && review !== undefined && review > ballN;
  const pushed = Number(last) > ballN;
  return !reviewed && !pushed ? "⏳" : "👀";
}
