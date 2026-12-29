// herdr の pane / workspace に送る report。source ごとの役割 (詳しくは hooks/herdr.ts の頭):
//   ta:devin-sync         表示 (display-agent / title / state-labels) と token。全量 (paneMetadata) と PostToolUse の軽い版
//   ta:devin-last-active  last_active と、claude 由来の ctx / cache の掃除
//   ta:devin-rail         row_* と旧 rows の mid / last。先に rail_* を消す report を送る
//   ta:devin-label        label と row_label (label.ts)
//   workspace             repo / did / id と、workspace の名前 (rename)
import { mkdirSync, readFileSync, chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { activityOf, BLANK_SLOT, RAIL_FIXED, RAIL_STALE_TOKENS, ROW_LABEL_PREFIX, ROW_PREFIXES, roleMark, rowValue, scopeOf } from "../../../core/herdr.ts";
import { clearArgs, reportHead, seqArgs, tokenArgs } from "../../../core/herdr-report.ts";
import { homeOf } from "../../../core/proc.ts";
import { cleanText, collapseWs, pyHead, pyStrip } from "../../../core/text.ts";
import { dbPermanentlyAbsent, type SessionInfo } from "./db.ts";
import { asPr, cached, cacheKey, cachePeek, fetchCiState, fetchPrMeta, prStateIcon, type PrMeta } from "./gh.ts";
import { Hk, REPORT_RESERVE } from "./hk.ts";
import { AGENT, LABEL_SOURCE } from "./label.ts";
import { gitBranch, gitDefaultBranch, githubSlug, kaneoTask, navTitle, prTitleToken, projectDir, repoDid, repoToken } from "./project.ts";
import { posttoolMark, sessionDone, sessionStopped, STOP_REASONS } from "./state.ts";

export const SOURCE = "ta:devin-sync";
const LAST_ACTIVE_SOURCE = "ta:devin-last-active";
const RAIL_SOURCE = "ta:devin-rail";

/**
 * agents の rows の状態の枠は 7 枠 × 2 桁を 1 token ($flags) に連結したもの ([活動][スコープ][ccxdown][pin][retro][prstate][rc]。
 * statusline-command.sh の sidebar の flags の組み立てと hook-scripts/herdr-stopped-token.sh が正本)。devin が値を持つのは先頭の
 * 活動とスコープと prstate だけで、それ以外は全枠空き。送らないと pane を claude と共用したとき古い flags が残る
 */
export const FLAGS_EMPTY = BLANK_SLOT.repeat(7);

const STATE_LABELS: ReadonlyArray<readonly [string, string]> = [
  ["working", "⚙作業中"],
  ["idle", "✔済"],
  ["blocked", "🔴要対応"],
];

function stateLabelArgs(): string[] {
  return STATE_LABELS.flatMap(([st, label]) => ["--state-label", `${st}=${label}`]);
}

/**
 * (活動の印, スコープの印, 並べ替え用の st)。表は core/herdr.ts の activityOf (herdr-stopped-token.sh の表)。
 * 活動は UserPromptSubmit なら 🏃、それ以外は Stop が残した理由 (stopped)、無ければ ❔ (知らない値・working も ❔。
 * 🏃 は UserPromptSubmit だけが決める)。スコープは done なら 🏁 (活動には影響しない。claude と同じ)。
 * st は活動の数字で、done かつ活動が reported / external / ❔ のときだけ 7
 */
function sessionState(event: string, done: boolean, stopped: string): { icon: string; scope: string; st: string } {
  const act = activityOf(event === "UserPromptSubmit" ? "working" : STOP_REASONS.includes(stopped) ? stopped : "");
  const { scope, st } = scopeOf(act, done);
  return { icon: act.icon, scope, st: String(st) };
}

/** $flags: 先頭の 2 枠 (活動・スコープ) + 空き 3 枠 + prstate (6 枠目) + 空き 1 枠。絵文字は幅 2 */
function flagsValue(prstate: string, icon: string, scope: string): string {
  return icon + scope + BLANK_SLOT.repeat(3) + prstate + BLANK_SLOT;
}

/** set する token と clear する token。clean してから空かを見る ("\x1b" のような値は空でないが、clean の後は空で clear にしたい) */
class Tokens {
  readonly set = new Map<string, string>();
  readonly clears: string[] = [];

  put(name: string, value: string | undefined): void {
    const v = value ? cleanText(value) : "";
    if (v !== "") this.set.set(name, v);
    else this.clears.push(name);
  }

  get(name: string): string {
    return this.set.get(name) ?? "";
  }

  args(): string[] {
    return [...[...this.set].flatMap(([k, v]) => tokenArgs(k, v)), ...this.clears.flatMap(clearArgs)];
  }
}

/** 表示系 (display-agent / navigator title / state-labels) の引数。info が null のときの扱いは paneMetadata の説明 */
function displayArgs(hk: Hk, info: SessionInfo | null, title: string, name: string, task: ReturnType<typeof kaneoTask>, pr: PrMeta, role: string): string[] {
  const argv: string[] = [];
  if (info === null) {
    if (dbPermanentlyAbsent(hk)) {
      const nav = navTitle("", task, pr);
      argv.push(...(nav !== "" ? ["--title", nav] : ["--clear-title"]), "--clear-display-agent");
    }
  } else {
    const nav = navTitle(name, task, pr, role);
    argv.push(...(title !== "" ? ["--display-agent", `${AGENT}: ${title}`] : ["--clear-display-agent"]));
    argv.push(...(nav !== "" ? ["--title", nav] : ["--clear-title"]));
  }
  return [...argv, ...stateLabelArgs()];
}

/** 1 分未満は "0m" ではなく空 (turns は 💬N だけ出る) */
function fmtElapsed(seconds: number): string {
  if (!seconds || seconds < 60) return "";
  let m = Math.floor(Math.trunc(seconds) / 60);
  let h = Math.floor(m / 60);
  m %= 60;
  if (h >= 24) {
    const d = Math.floor(h / 24);
    h %= 24;
    return `${d}d${h}h${m}m`;
  }
  return h ? `${h}h${m}m` : `${m}m`;
}

function fmtTurns(info: SessionInfo): string {
  const n = info.prompts ?? 0;
  if (n <= 0) return "";
  const out = `💬${n}`;
  const created = info.createdAt ?? 0;
  const elapsed = created ? fmtElapsed(Date.now() / 1000 - created) : "";
  return elapsed !== "" ? `${out} ⏱${elapsed}` : out;
}

/** title (空白を潰し、制御文字を除き、200 文字で切る。herdr は title を 80 文字に切るので余裕を持たせつつ E2BIG を避ける) と sname の値 */
function titleAndName(info: SessionInfo, role: string): { title: string; name: string } {
  const title = pyHead(cleanText(collapseWs(info.title ?? "")), 200);
  const name = [roleMark(role), title].filter((p) => p !== "").join(" ");
  return { title, name };
}

/**
 * row_* と mid / last を送る。values は送る値 (clean 済み)。name は sname と同じ値で、undefined のときは row_name を送らない
 * (db の障害で sname を前回の値のままにしているとき、それと食い違う row_name を送らないため)。prtitle が undefined のときは row_pr を
 * 送らない。row_agent の値は devin 固定。row_label はここでは送らず、label と一緒に publishLabel が送る (label の書き手を 1 つにするのと
 * 同じ理由)。mid / last はどの session でも同じ pane で次に動く session が使うので、SessionEnd では送らず消さない。
 * row_git は repo の部分だけで、repo が空なら絵文字だけ。
 * 先に旧 rows の rail_* を消す report を送り、続けて row_* の report を送る (新しい key を足す report が、必ず消した後になる)。
 * seq が undefined の report は --seq を付けない (herdr は seq 無しを常に受理し、source ごとの基準値も進めないので、並行する
 * 別の report を古い seq で捨てさせない)
 */
async function reportRail(
  hk: Hk,
  pane: string,
  seq: bigint | undefined,
  v: { repo: string; board: string; task: string; suuid: string; prtitle: string | undefined },
  name: string | undefined,
): Promise<void> {
  const values: Readonly<Record<string, string | undefined>> = {
    row_agent: AGENT,
    row_git: v.repo,
    row_board: v.board,
    row_task: v.task,
    row_name: name,
    row_label: undefined,
    row_uuid: v.suuid,
    row_pr: v.prtitle,
  };
  const clear = await hk.run([...reportHead("pane", pane, RAIL_SOURCE, AGENT), ...seqArgs(seq), ...RAIL_STALE_TOKENS.flatMap(clearArgs)]);
  if (clear === undefined || clear.code !== 0) {
    // 消せていないまま足すと、rail_* が残る pane では 32 個の上限を超えて report ごと拒否される。次の hook で送り直す
    hk.log(`rail clear failed, row report skipped: ${Hk.why(clear)}`);
    return;
  }
  const argv = [...reportHead("pane", pane, RAIL_SOURCE, AGENT), ...seqArgs(seq === undefined ? undefined : seq + 1n)];
  for (const [k, prefix] of ROW_PREFIXES) {
    const val = values[k];
    if (val !== undefined) argv.push(...tokenArgs(k, rowValue(prefix, val)));
  }
  for (const [k, val] of RAIL_FIXED) argv.push(...tokenArgs(k, val));
  const r = await hk.run(argv);
  if (r === undefined || r.code !== 0) hk.log(`rail report failed: ${Hk.why(r)}`);
}

/** db の値が無いときの row_name: 一時障害なら送らず前回の名前を残し、ずっと無いなら絵文字だけ (送らないと名前の行に絵文字も出ない) */
function railName(hk: Hk, info: SessionInfo | null, tokens: Tokens): string | undefined {
  if (info !== null) return tokens.get("sname");
  return dbPermanentlyAbsent(hk) ? "" : undefined;
}

/**
 * 表示系 (display-agent / title / state-labels) と token を 1 report で送る。role (ccx の declared) は info がある回の sname token と
 * navigator title に絵文字で載せる (display-agent には載せない)。
 * info=null は db のインフラ失敗: db 由来の値 (title / sname / turns) は clear も set もせず前回の表示を残し、db の要らない値
 * (repo / branch / suuid / task / board / pr / prtitle / ci / flags) と state-labels、workspace の token は更新し、UserPromptSubmit では
 * prompt_at も更新する (全部止めると files backend などの恒久的な db の不在で repo / branch すら出なくなる)。ただし db が永続的に
 * 無いとき (dbPermanentlyAbsent) は db 由来の表示を今の db の状態に合わせる: navigator title は task / pr 由来で更新し、display-agent は
 * clear する (でないと title が永遠に出ず、detach の後も古い task / PR 入りの title が残る)。
 * seq=undefined の report は --seq を付けない (SessionTitle が使う。並行する活動の event の report を古い seq で捨てさせない)
 */
export async function paneMetadata(
  hk: Hk,
  pane: string,
  sid: string,
  info: SessionInfo | null,
  seq: bigint | undefined,
  event: string,
  role: string,
): Promise<void> {
  const cwd = projectDir(hk);
  const { title, name } = info !== null ? titleAndName(info, role) : { title: "", name: "" };
  // repo / did / branch は cwd (DEVIN_PROJECT_DIR) と git 由来。ディレクトリ名に ESC などが合法的に入りうるので、pane の token と
  // workspace の token の両方に使う前にここで一度だけ clean する
  const repo = repoToken(cwd);
  const did = cleanText(repoDid(cwd));
  const branch = cleanText(await gitBranch(hk, cwd));

  // PR / CI / kaneo task は sessions.db と独立した情報源なので、info=null (db の障害) でも最新を反映する
  const slug = branch !== "" ? await githubSlug(hk, cwd) : "";
  // 🔨 を出すかを決める既定ブランチは gh の結果と関係なく決まるので、gh の前で 1 回だけ呼ぶ (GitHub 以外の remote でも同じ経路)。
  // gh の後だと gh が窓を使い切った回に取れず 🔨 が戻る
  const onDefaultBranch = branch !== "" && branch === (await gitDefaultBranch(hk, cwd));
  let pr: PrMeta = {};
  let ciState = "";
  if (slug !== "") {
    const key = cacheKey(`${slug}@${branch}`);
    // gh の query の列 (open → all → checks) が持ち時間を食い潰して後続の herdr の report まで飢えさせないよう、gh の区間だけ
    // deadline を窓で区切る。REPORT_RESERVE は後続の herdr 呼び出しのうち最も重要な pane の report (timeout 2 秒) を必ず通すための
    // 取り分 + 0.5 秒の余白。gh が窓を使い切ると workspace の report / rename には残りが足りず落ちうるが、次の hook で追いつく。
    // cache が新しいときは道具が走らず関係ない
    const ghDeadline = hk.deadline;
    hk.deadline = ghDeadline - REPORT_RESERVE;
    try {
      pr = asPr(await cached(hk, `pr-${key}.json`, 300, () => fetchPrMeta(hk, slug, branch))) ?? {};
      const num = pr.number;
      if (num !== undefined && Object.keys(pr).length > 0) {
        const ci = await cached(hk, `ci-${key}-${num}.json`, 60, () => fetchCiState(hk, slug, num));
        ciState = typeof ci === "string" ? ci : "";
      }
    } finally {
      hk.deadline = ghDeadline;
    }
  }
  const task = kaneoTask(hk, sid);

  const tokens = new Tokens();
  tokens.put("repo", repo);
  tokens.put("branch", branch);
  if (info !== null) tokens.put("sname", name);
  tokens.put("suuid", sid);
  if (info !== null) tokens.put("turns", fmtTurns(info));
  tokens.put("task", task.task ?? "");
  tokens.put("pr", pr.number ? `🔀#${pr.number}` : "");
  tokens.put("prtitle", prTitleToken(pr));
  tokens.put("ci", ciState === "FAILURE" ? "❌" : "");
  tokens.put("board", task.board ?? "");

  if (event !== "SessionTitle") {
    // SessionTitle は題が出来ただけで活動の情報を持たない。flags / st を送ると turn の中は 🏃 → ❔、turn の後は止まった理由 → ❔ に
    // 巻き戻るので送らず、最後の報告の値を残す
    const s = sessionState(event, sessionDone(hk, sid), sessionStopped(hk, sid));
    tokens.set.set("flags", flagsValue(prStateIcon(pr, onDefaultBranch), s.icon, s.scope));
    // 並べ替え用の st は flags の先頭の 2 枠と同じ表の数字。常に set するので clear は無い
    tokens.set.set("st", s.st);
  }
  if (event === "UserPromptSubmit" && seq !== undefined) {
    // seq は hook の入口の時刻 (ns)。agent-sort が token を文字列で比べるので、Claude と同じ 10 桁の epoch 秒にそろえる
    tokens.set.set("prompt_at", String(seq / 1_000_000_000n));
  }
  // herdr は 1 report あたり token の set + clear を合わせて 16 個まで。put の 10 個 (set か clear のどちらか 1 個) + flags / st の
  // 2 個で 12 個、UserPromptSubmit は prompt_at が足されて 13 個。claude 由来の残り (ctx / cache) の掃除は reportLastActive が、
  // label と row_label は publishLabel が、それ以外の行ごとの絵文字 + 値 (row_*) は reportRail が持つ

  const argv = [
    ...reportHead("pane", pane, SOURCE, AGENT),
    ...seqArgs(seq),
    ...displayArgs(hk, info, title, name, task, pr, role),
    ...tokens.args(),
  ];
  const r = await hk.run(argv);
  if (r === undefined || r.code !== 0) hk.log(`pane report-metadata failed: ${Hk.why(r)}`);
  // workspace の report / rename より先に送る。git / gh が持ち時間の大半を使った回に、後ろに置くと残り時間のガードで落ちる
  await reportRail(
    hk,
    pane,
    seq,
    { repo: tokens.get("repo"), board: tokens.get("board"), task: tokens.get("task"), suuid: tokens.get("suuid"), prtitle: tokens.get("prtitle") },
    railName(hk, info, tokens),
  );
  // 全量の report を送ったので PostToolUse の間引きの時計を進める (この直後の tool の呼び出しでは軽い報告を送らない)
  posttoolMark(hk, sid);

  const ws = hk.env.HERDR_WORKSPACE_ID;
  if (!ws) return;
  const wargv = [
    ...reportHead("workspace", ws, SOURCE),
    ...seqArgs(seq === undefined ? undefined : seq + 1n),
    ...(repo !== "" ? tokenArgs("repo", repo) : clearArgs("repo")),
    ...(did !== "" ? tokenArgs("did", did) : clearArgs("did")),
    ...tokenArgs("id", cleanText(ws)),
  ];
  const wr = await hk.run(wargv);
  if (wr === undefined || wr.code !== 0) hk.log(`workspace report-metadata failed: ${Hk.why(wr)}`);
  if (title !== "") await renameWorkspace(hk, ws, title);
}

/**
 * workspace の名前を session の title にする (navigator の検索で引ける)。claude の herdr-workspace-sid-label と同じ last-wins で、
 * この hook が最後に rename して成功した title と違うときだけ叩く。SessionEnd では戻さない (claude 側も end で rename しない)。
 * 外で workspace の名前が変わっていても title が cache と一致すれば rename しないが、title が変わるたびに追うので実害は小さい。
 * cache は /tmp ではなく per-user の dir に置く (/tmp は誰でも同名の symlink を先に置ける。CWE-59)。cache の dir が作れない環境では
 * 毎回 rename を試す (rename 自体は冪等)。cache の file は workspace ごとに 1 つ残る (小さいので掃除はしない)
 */
async function renameWorkspace(hk: Hk, ws: string, title: string): Promise<void> {
  let base = hk.env.XDG_RUNTIME_DIR || join(homeOf(hk.env), ".cache");
  try {
    mkdirSync(base, { recursive: true });
  } catch {
    base = "";
  }
  let last = "";
  let cache = "";
  if (base !== "") {
    cache = join(base, `devin-herdr-wsname-${ws.replace(/[^0-9A-Za-z_.-]/g, "_")}`);
    try {
      last = pyStrip(readFileSync(cache, "utf8"));
    } catch {
      last = "";
    }
  }
  if (last === title) return;
  const r = await hk.run(["herdr", "workspace", "rename", ws, title]);
  if (r !== undefined && r.code === 0) {
    if (cache !== "") {
      try {
        writeFileSync(cache, title);
        chmodSync(cache, 0o600);
      } catch {
        // 書けなくても次の hook がもう 1 回 rename するだけ
      }
    }
  } else hk.log(`workspace rename failed: ${Hk.why(r)}`);
}

/**
 * PostToolUse の間引いた報告 (paneMetadata の軽い版)。題・repo / branch・kaneo の task / board・PR 系 (cache のみ) を送り、
 * turn の中の変化を Stop を待たずに agents pane へ反映する。gh は叩かない。
 * flags / st / prompt_at は活動を決める event (UserPromptSubmit / Stop) の管轄なので送らない (PostToolUse は活動の新しい情報を
 * 持たず、送ると 🏃 → ❔ などに巻き戻る)。
 * PR 系の token (pr / prtitle / ci / row_pr / --title の PR 部) は gh の結果の cache (cachePeek) だけを使う。cache miss は「不明」なので
 * その token を送らず前回の値を残し、hit の {} は「PR 無し」の正常な結果なので clear の経路に乗せる。
 * info=null (db の一時障害) の約束は paneMetadata と同じ。seq を付けずに送る (flags を持たない部分の snapshot なので、seq を付けると
 * 並行する Stop / UserPromptSubmit の report を古い seq で捨てさせる)
 */
export async function posttoolMetadata(hk: Hk, pane: string, sid: string, info: SessionInfo | null, role: string): Promise<void> {
  const cwd = projectDir(hk);
  const { title, name } = info !== null ? titleAndName(info, role) : { title: "", name: "" };
  const repo = repoToken(cwd);
  const branch = cleanText(await gitBranch(hk, cwd));
  const task = kaneoTask(hk, sid);

  // PR / CI は gh を叩かず cache の file だけ読む。branch が無い・GitHub 以外の remote では cache の key が作れないので、
  // prKnown=false のまま (PR 系は送らない)
  let pr: PrMeta = {};
  let prKnown = false;
  let ciState: string | undefined;
  const slug = branch !== "" ? await githubSlug(hk, cwd) : "";
  if (slug !== "") {
    const key = cacheKey(`${slug}@${branch}`);
    const c = cachePeek(hk, `pr-${key}.json`);
    if (c !== undefined) {
      prKnown = true;
      pr = asPr(c) ?? {};
    }
    if (pr.number) {
      const civ = cachePeek(hk, `ci-${key}-${pr.number}.json`);
      ciState = typeof civ === "string" ? civ : undefined;
    }
  }

  const tokens = new Tokens();
  tokens.put("repo", repo);
  tokens.put("branch", branch);
  if (info !== null) tokens.put("sname", name);
  tokens.put("suuid", sid);
  if (info !== null) tokens.put("turns", fmtTurns(info));
  tokens.put("task", task.task ?? "");
  tokens.put("board", task.board ?? "");
  if (prKnown) {
    tokens.put("pr", pr.number ? `🔀#${pr.number}` : "");
    tokens.put("prtitle", prTitleToken(pr));
  }
  if (ciState !== undefined) tokens.put("ci", ciState === "FAILURE" ? "❌" : "");
  // token の数: put は最大 10 個 (repo / branch / sname / suuid / turns / task / board / pr / prtitle / ci)。16 個の上限に収まる

  const argv = [...reportHead("pane", pane, SOURCE, AGENT), ...displayArgs(hk, info, title, name, task, pr, role), ...tokens.args()];
  const r = await hk.run(argv);
  if (r === undefined || r.code !== 0) hk.log(`posttool pane report-metadata failed: ${Hk.why(r)}`);
  // row_* は paneMetadata と同じく ta:devin-rail の別の report。prtitle は cache miss のとき送らない (前回の全量の report の値を残す)
  await reportRail(
    hk,
    pane,
    undefined,
    {
      repo,
      board: task.board ?? "",
      task: task.task ?? "",
      suuid: cleanText(sid),
      prtitle: prKnown ? cleanText(prTitleToken(pr)) : undefined,
    },
    railName(hk, info, tokens),
  );
}

/**
 * last_active の引数 (state.ts の lastActiveArgs) を herdr に送る。UserPromptSubmit 以外では ctx / cache も clear する (devin が持たない
 * claude 由来の値の掃除で、pane を claude と共用したときに残る。UserPromptSubmit では毎回送る必要が無いので省く)。
 * paneMetadata の report に載せないのは、SessionStart / Stop で 12 個ある report にこの 3 個を足すと 15 個になり、上限の 16 個まで
 * 1 つしか余らないため。main の報告の後に送るのは、止まった理由の判定や paneMetadata の持ち時間を食わないため
 */
export async function reportLastActive(hk: Hk, pane: string, seq: bigint, tokenArgv: readonly string[], event: string): Promise<void> {
  const extra = event !== "UserPromptSubmit" ? [...clearArgs("ctx"), ...clearArgs("cache")] : [];
  const r = await hk.run([...reportHead("pane", pane, LAST_ACTIVE_SOURCE, AGENT), ...seqArgs(seq), ...tokenArgv, ...extra]);
  if (r === undefined || r.code !== 0) hk.log(`last_active report failed: ${Hk.why(r)}`);
}

/**
 * SessionEnd: title / display / state-labels に加えて session 固有の token も掃除する (sname / suuid / turns は session の値、
 * task / board / pr / prtitle / ci はその session の作業対象と PR の状態)。prompt_at は claude 側と同じく pane に残す (同じ pane で
 * resume した session を最後に prompt を投げた時刻で並べることを、同じ pane の新しい session に前の値が残る不都合より優先する)。
 * repo / branch と row_git / mid / last は pane の cwd と位置の情報なので残す。flags は空に戻す (状態の枠は session の状態なので、
 * 終わった session の 🏁 を pane に残さない。flag file 自体は resume を跨いで残り、SessionStart の report で送り直される)。st も clear する
 */
export async function clearPresentation(hk: Hk, pane: string, seq: bigint): Promise<void> {
  const r = await hk.run([
    ...reportHead("pane", pane, SOURCE, AGENT),
    "--clear-title",
    "--clear-display-agent",
    "--clear-state-labels",
    ...["sname", "suuid", "turns", "task", "board", "pr", "prtitle", "ci"].flatMap(clearArgs),
    ...tokenArgs("flags", FLAGS_EMPTY),
    ...clearArgs("st"),
    ...seqArgs(seq),
  ]);
  if (r === undefined || r.code !== 0) hk.log(`SessionEnd clear failed: ${Hk.why(r)}`);
  // row_* は session の値と agent の名前を含むので、終わった session の値が残らないよう絵文字だけに戻す (agent が終わったので
  // row_agent も。次にこの pane で動く agent が自分の名前を報告する)。row_label は label と一緒に下の label の report で戻す。
  // row_git (repo) は残す。ta:devin-rail の前の report の seq はこの hook より前の呼び出しが送った seq + 1 で、seq は hook の入口の
  // 時刻なので、この呼び出しの seq はそれより大きい。rail_* の clear も添える (row_* を足す report が、rail_* が残る pane に届いても
  // 32 個の上限を超えないよう、同じ report で消す。6 + 8 で 14 個)
  const rail = [...reportHead("pane", pane, RAIL_SOURCE, AGENT), ...seqArgs(seq)];
  for (const [k, prefix] of ROW_PREFIXES) if (k !== "row_git" && k !== "row_label") rail.push(...tokenArgs(k, prefix));
  rail.push(...RAIL_STALE_TOKENS.flatMap(clearArgs));
  const rr = await hk.run(rail);
  if (rr === undefined || rr.code !== 0) hk.log(`SessionEnd rail reset failed: ${Hk.why(rr)}`);
  // rail_* を消す上の report の後に送る (row_label を足す report が、rail_* の残る pane で上限を超えないため)。label は別の source が
  // 書く token なので、そちらの report で消す。seq は SessionEnd の入口で取った値にする: 新しく取ると、この後に始まる同じ sid の
  // SessionStart (resume) の公開より大きくなり、再開した label を消してしまう。入口より前に読み始めた公開 (終了の確認を通ったもの) の
  // seq は入口の値より小さいので、これで消える
  const lr = await hk.run([
    ...reportHead("pane", pane, LABEL_SOURCE, AGENT),
    ...seqArgs(seq),
    ...clearArgs("label"),
    ...tokenArgs("row_label", ROW_LABEL_PREFIX),
  ]);
  if (lr === undefined || lr.code !== 0) hk.log(`SessionEnd label clear failed: ${Hk.why(lr)}`);
}
