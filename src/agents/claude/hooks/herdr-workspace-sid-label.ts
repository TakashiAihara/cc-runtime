// herdr の workspace 名を Claude Code のセッション名 (transcript の custom-title / ai-title) にし、sidebar が並べる識別子の
// token を送る。session label (claude-auto-label が書く「今の作業」) は workspace 名に使わない。
//
//   spaces 行 -> state_icon · $repo · branch · $id · $did      (workspace metadata の repo / did / id)
//   agents 行 -> $repo / row_git                               (pane metadata。label は statusline が送る)
// 識別子を workspace 名に詰めず token に分けるのは、herdr が token の間に入れる " · " と名前の "/" ":" が混ざり、
// 区切りの階層が読めなくなるため (2026-08-12)。
//
// settings.json からの配線: SessionStart -> start / UserPromptSubmit -> update / SessionEnd -> end
// 同じ workspace に複数の session が居れば、後から start した方が持ち主 (last-wins)。持ち主でない update / end は何もしない。
// 人が付けた名前も上書きする (2026-08-04 のユーザー判断)。repo の名前は start の cwd から決め、session の間は持ち続ける。
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { humanId } from "../human-id-cache.ts";
import { isFile, readText } from "../../../core/fsx.ts";
import type { Handler } from "../../../core/io.ts";
import { parseJson } from "../../../core/payload.ts";
import { abbreviate } from "../../../core/herdr.ts";
import { homeOf, runTimed, which } from "../../../core/proc.ts";
import { readSessionTitle } from "../session-title.ts";
import { isUuid } from "../../../core/session-id.ts";

type Env = Parameters<Handler>[0]["env"];

/** shell の $PWD。env の PWD が今の dir を指していればそれ (symlink 越しの名前を保つ)、でなければ実体 */
function logicalCwd(env: Env): string {
  const real = process.cwd();
  const pwd = env.PWD;
  if (pwd?.startsWith("/")) {
    try {
      const a = statSync(pwd);
      const b = statSync(real);
      if (a.dev === b.dev && a.ino === b.ino) return pwd;
    } catch {
      // PWD が古い
    }
  }
  return real;
}

/**
 * ccx の repodir は <root>/<host>/<owner>/<repo>/<did> で、did は中身の無い区別のための名前。
 * .git/ccx.json (ccx が作った repodir だけが持つ) があれば一つ上を repo、自分を did にする。普通の clone は自分の名前
 */
function repoNames(cwd: string): { repo: string; did: string } {
  const ccx = isFile(`${cwd}/.git/ccx.json`);
  return ccx ? { repo: basename(dirname(cwd)), did: basename(cwd) } : { repo: basename(cwd), did: "" };
}

/** state file の key=value の最初の 1 つ (sed -n 's/^key=//p' | head -1) */
function stateValue(text: string, key: string): string {
  for (const line of text.split("\n")) if (line.startsWith(`${key}=`)) return line.slice(key.length + 1);
  return "";
}

/** 失敗しても止めない herdr の呼び出し (出力は捨てる) */
async function herdr(env: Env, args: string[]): Promise<void> {
  await runTimed(["herdr", ...args], { env });
}

/**
 * sidebar が参照する識別子 token を送る。どれもセッション中に変わらないが、metadata は永続化されず herdr server の
 * 再起動で消えるので、update でも押し直して次のプロンプトで戻す。
 * 送り先が 2 つあるのは section ごとに名前空間が違うから (spaces -> workspace、agents -> pane)
 */
async function pushMetadata(env: Env, ws: string, repo: string, did: string): Promise<void> {
  const wargs = ["workspace", "report-metadata", ws, "--source", "herdr-label"];
  wargs.push(...(repo !== "" ? ["--token", `repo=${repo}`] : ["--clear-token", "repo"]));
  wargs.push(...(did !== "" ? ["--token", `did=${did}`] : ["--clear-token", "did"]));
  wargs.push("--token", `id=${ws}`);
  await herdr(env, wargs);

  const pane = env.HERDR_PANE_ID ?? "";
  if (pane === "") return;
  // row_git は git 行の repo の部分 (statusline も同じ値を送る)。herdr は 1 つの pane に token を 32 個までしか持たせないので、
  // 旧 rows の rail_* 8 個を同じ report で消す (同じ report の clear は上限の判定より先に効く)。この report は 11 個。
  // TODO: statusline の rail_* の clear と一緒に外す
  await herdr(env, [
    "pane", "report-metadata", pane, "--source", "herdr-label",
    "--token", `repo=${repo}`, "--token", `row_git=├🐙 ${repo}`,
    "--clear-token", "rail_agent", "--clear-token", "rail_git", "--clear-token", "rail_board", "--clear-token", "rail_task",
    "--clear-token", "rail_name", "--clear-token", "rail_label", "--clear-token", "rail_uuid", "--clear-token", "rail_pr",
    "--clear-token", "sid",
  ]);
}

/**
 * workspace 名にはセッション名だけを持たせる。取れなければ rename しない: 名前は最初のプロンプトの後に transcript へ書かれるので、
 * repo 名などで埋めると spawn-task などが付けた最初の workspace 名を潰す
 */
async function renameToTitle(env: Env, ws: string, title: string | undefined): Promise<void> {
  if (title === undefined || title === "") return;
  await herdr(env, ["workspace", "rename", ws, title]);
}

/** python の `v.replace("\n", " ") if isinstance(v, str) else ""` */
function field(input: ReturnType<typeof parseJson>, key: string): string {
  if (input === undefined || input === null || typeof input !== "object" || Array.isArray(input)) return "";
  const v = input[key];
  return typeof v === "string" ? v.replaceAll("\n", " ") : "";
}

export const herdrWorkspaceSidLabel: Handler = async (ctx) => {
  const action = ctx.argv[0] ?? "";
  if (action !== "start" && action !== "update" && action !== "end") return 0;
  const env = ctx.env;
  if (env.HERDR_ENV !== "1") return 0;
  const ws = env.HERDR_WORKSPACE_ID ?? "";
  if (ws === "") return 0;
  if (which("herdr", env) === undefined) return 0;

  const input = parseJson(await ctx.stdin());
  const sessionId = field(input, "session_id");
  const transcriptPath = field(input, "transcript_path");
  if (sessionId === "") return 0;
  // Devin のセッションでは送らない。token と rename は devin-herdr が持ち、送ると last-wins で取り合う
  if (!isUuid(sessionId)) return 0;

  const sid = humanId(sessionId);
  if (sid === "") return 0;

  const stateDir = `${homeOf(env)}/.claude/herdr-ws-state`;
  try {
    mkdirSync(stateDir, { recursive: true });
  } catch {
    // 書けなければ state を持てないだけ
  }
  const stateFile = `${stateDir}/${ws}`;
  const readState = (): string | undefined => {
    return isFile(stateFile) ? readText(stateFile) : undefined;
  };

  switch (action) {
    case "start": {
      const { repo, did } = repoNames(logicalCwd(env));
      const base = abbreviate(repo);
      if (base === "") return 0;
      const title = readSessionTitle(transcriptPath);
      try {
        writeFileSync(stateFile, `base=${base}\nsid=${sid}\ndid=${did}\n`);
      } catch {
        // 控えられなくても token は送る
      }
      await renameToTitle(env, ws, title);
      await pushMetadata(env, ws, base, did);
      return 0;
    }
    case "update": {
      const state = readState();
      if (state === undefined) return 0;
      const base = stateValue(state, "base");
      if (base === "") return 0;
      if (stateValue(state, "sid") !== sid) return 0;
      await renameToTitle(env, ws, readSessionTitle(transcriptPath));
      await pushMetadata(env, ws, base, stateValue(state, "did"));
      return 0;
    }
    case "end": {
      const state = readState();
      if (state === undefined) return 0;
      // rename しない: agent が消えた workspace は agents セクションに並ばず、spaces 行は workspace 名を使わないので見えない
      if (stateValue(state, "sid") === sid && existsSync(stateFile)) rmSync(stateFile, { force: true });
      return 0;
    }
  }
};
