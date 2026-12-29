// hook herdr の PR / CI の情報源 (gh)。statusline-command.sh と同じ `gh pr list` / `gh pr checks` を cwd の origin remote から引くが、
// open と終了済みは別の query に分け (all + limit だと open が limit の外に出る)、fork 越しの PR は自分の fork 発のもの
// (headRepositoryOwner == `gh api user`) だけ残す。Claude Code の statusline の query とは違うので core には上げない
// (statusline の bg_cached と共有するものは無い)。
//
// cache: ${XDG_RUNTIME_DIR:-~/.cache}/devin-herdr (dir 0700 / file 0600)。PR 300 秒 / CI 60 秒 / gh-user 300 秒
// (key は slug の sha1 の先頭 16 桁)。/tmp ではなく per-user の dir に置く (/tmp は誰でも同名の symlink を先に置ける。CWE-59)。
// PR title 等の非公開の値を置くので dir は 0700 に絞る。作れない環境では cache 無しで動く。
// python 版の cache ({"at": 秒, "value": 値}) と同じ形で読み書きするので、移す途中で python 版と Bun 版が同じ cache を使える
import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { Json } from "../../../core/payload.ts";
import { homeOf, which } from "../../../core/proc.ts";
import { pyDumpsAscii } from "../../../core/py-json.ts";
import { pyFloat, pyStrip, pyTruthy } from "../../../core/text.ts";
import type { Hk } from "./hk.ts";

/** sidebar に出す PR の最小限。PR が無いときは {} */
export type PrMeta = { number?: number; is_draft?: unknown; state?: unknown; title?: unknown; approved?: unknown };

/** sha1 の先頭 16 桁 (cache の名前) */
export function cacheKey(s: string): string {
  return createHash("sha1").update(s, "utf8").digest("hex").slice(0, 16);
}

function cacheDir(hk: Hk): string {
  const base = hk.env.XDG_RUNTIME_DIR || join(homeOf(hk.env), ".cache");
  const d = join(base, "devin-herdr");
  try {
    // mode を付けた recursive の mkdir は作る親 (~/.cache) まで 0700 にするので、親は別に作る (Python の makedirs は葉だけ)
    mkdirSync(base, { recursive: true });
    mkdirSync(d, { recursive: true, mode: 0o700 });
    chmodSync(d, 0o700);
  } catch {
    return "";
  }
  return d;
}

function cacheWrite(path: string, value: Json): void {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    // open の時点から 0600 で作る (umask 既定の 0644 で一瞬でも他のユーザーに読ませない)。tmp の名前は pid 入りで、
    // 同時に生きている process とは衝突しない。残骸は catch で消す
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      writeSync(fd, pyDumpsAscii({ at: Date.now() / 1000, value }));
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch {
    // 残骸を残すと pid の再利用の後の同名の open が失敗し続けるので消す (dir は 0700 の per-user なので他人の file は消さない)
    try {
      unlinkSync(tmp);
    } catch {
      // 無い
    }
  }
}

type CacheFile = { value: unknown; at: number | undefined };

function cacheRead(path: string): CacheFile | undefined {
  let d: unknown;
  try {
    d = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
  if (d === null || typeof d !== "object" || Array.isArray(d)) return { value: undefined, at: undefined };
  const o = d as Record<string, unknown>;
  const value = o.value === null ? undefined : o.value;
  // python の float(d.get("at") or 0)。読めない値は「古い」と同じ
  const raw = o.at;
  let at: number | undefined;
  if (!pyTruthy(raw)) at = 0;
  else if (typeof raw === "number") at = raw;
  else if (raw === true) at = 1;
  else if (typeof raw === "string") at = pyFloat(raw);
  return { value, at };
}

/**
 * fetch() は JSON にできる値、失敗は undefined。ttl 秒以内の cache があればそれを返し、無い・古ければ fetch し直す。
 * fetch が失敗したときは古い cache を返す (gh が一時的に引けなくても表示を消さない) が、at は今にして TTL 分の backoff にする
 * (更新しないと、障害の間は hook のたびに fetch が走る)。「値が無い」(PR 0 件など) も fetch の正常な結果として cache する
 */
export async function cached(hk: Hk, name: string, ttl: number, fetch: () => Promise<Json | undefined>): Promise<unknown> {
  const dir = cacheDir(hk);
  const path = dir !== "" ? join(dir, name) : "";
  let value: unknown;
  let fresh = false;
  if (path !== "") {
    const c = cacheRead(path);
    if (c !== undefined) {
      value = c.value;
      fresh = c.at !== undefined && Date.now() / 1000 - c.at < ttl;
    }
  }
  if (fresh) return value;
  const got = await fetch();
  if (got !== undefined) {
    value = got;
    if (path !== "") cacheWrite(path, got);
  } else if (value !== undefined && path !== "") {
    cacheWrite(path, value as Json);
  }
  return value;
}

/**
 * cached が使う cache の file を fetch せずに読む。TTL も見ない (PostToolUse の軽い報告は gh を叩かないので、最後に全量の report が
 * 書いた値をそのまま使う)。file が無い・JSON として読めないときは undefined (「不明」と「PR 無し」(value={}) を区別する)
 */
export function cachePeek(hk: Hk, name: string): unknown {
  const dir = cacheDir(hk);
  if (dir === "") return undefined;
  return cacheRead(join(dir, name))?.value;
}

function ghEnv(hk: Hk): Hk["env"] {
  return { ...hk.env, GH_PROMPT_DISABLED: "1" };
}

/** gh の number は JSON の整数。bool / 小数 / 文字列は 0 扱い (壊れた cache を読んでも落ちない) */
export function prNumber(p: unknown): number {
  if (p === null || typeof p !== "object" || Array.isArray(p)) return 0;
  const n = (p as Record<string, unknown>).number;
  return typeof n === "number" && Number.isInteger(n) ? n : 0;
}

/** latestReviews から bot を除く (statusline-command.sh の jq と同じ): login (小文字) が [bot] で終わるか、coderabbitai / devin / copilot / dependabot で始まる */
function isBot(login: string): boolean {
  const l = login.toLowerCase();
  return l.endsWith("[bot]") || ["coderabbitai", "devin", "copilot", "dependabot"].some((p) => l.startsWith(p));
}

const PR_FIELDS = "number,isDraft,state,title,latestReviews,isCrossRepository,headRepositoryOwner";

type Obj = Record<string, unknown>;

/**
 * gh pr list を state で絞って引く。gh の失敗は undefined、0 件は []。fork 越しの PR の選別は ownPrs が行う。
 * 他人の fork の同名 branch の PR が limit を超えて先に返ると自分の PR を取りこぼすので、gh の既定と同じ 30 件まで取る
 */
async function ghPrList(hk: Hk, slug: string, branch: string, state: string): Promise<Obj[] | undefined> {
  if (which("gh", hk.env) === undefined) return undefined;
  const r = await hk.run(["gh", "pr", "list", "--repo", slug, "--head", branch, "--state", state, "--limit", "30", "--json", PR_FIELDS], 5, ghEnv(hk));
  if (r === undefined || r.code !== 0) return undefined;
  let prs: unknown;
  try {
    prs = JSON.parse(r.stdout);
  } catch {
    return undefined;
  }
  if (!Array.isArray(prs)) return undefined;
  return prs.filter((p): p is Obj => p !== null && typeof p === "object" && !Array.isArray(p));
}

async function fetchUserLogin(hk: Hk): Promise<Json | undefined> {
  if (which("gh", hk.env) === undefined) return undefined;
  const r = await hk.run(["gh", "api", "user", "--jq", ".login"], 4, ghEnv(hk));
  if (r === undefined || r.code !== 0) return undefined;
  const login = pyStrip(r.stdout);
  return login !== "" ? login : undefined;
}

/**
 * --head は branch の名前でしか絞れないので、同名の branch を持つ別の fork の PR が混ざる。same-repo の PR はそのまま、自分の fork
 * からの PR (headRepositoryOwner == `gh api user` の login) も残し、それ以外の fork の PR は落とす。cross-repo が 1 件も無ければ
 * login を引きに行かない。login が取れないときは undefined ([] を返すと「PR 無し」として 300 秒 cache され、直前の正しい表示を
 * 一時の障害で消してしまう)。login の cache は repo ごとに分ける (GHES や token の切り替えで repo ごとに認証 user が違いうる)
 */
async function ownPrs(hk: Hk, prs: Obj[], slug: string): Promise<Obj[] | undefined> {
  if (!prs.some((p) => pyTruthy(p.isCrossRepository))) return prs;
  const me = await cached(hk, `gh-user-${cacheKey(slug)}.json`, 300, () => fetchUserLogin(hk));
  if (!pyTruthy(me)) return undefined;
  return prs.filter((p) => {
    if (!pyTruthy(p.isCrossRepository)) return true;
    const owner = p.headRepositoryOwner;
    return owner !== null && typeof owner === "object" && !Array.isArray(owner) && (owner as Obj).login === me;
  });
}

/**
 * gh pr list の結果から sidebar に出す最小限を返す。statusline-command.sh の fetch_pr_meta と同じ選び方: open を優先、無ければ
 * 番号が最大のもの (merge 済みも残る)。PR が無ければ {} (「無し」は正常な結果として cache する)。gh 自体の失敗は undefined
 * (呼び手が古い cache に落ちる)。open と終了済みは別の query に分ける (--state all だと同名の head に closed が積み上がったとき
 * open が limit の外に出て、終了済みの PR を「今の PR」として出してしまう)
 */
export async function fetchPrMeta(hk: Hk, slug: string, branch: string): Promise<Json | undefined> {
  let prs = await ghPrList(hk, slug, branch, "open");
  if (prs === undefined) return undefined;
  prs = await ownPrs(hk, prs, slug);
  if (prs === undefined) return undefined;
  let pick: Obj | undefined;
  if (prs.length > 0) pick = prs[0];
  else {
    prs = await ghPrList(hk, slug, branch, "all");
    if (prs === undefined) return undefined;
    prs = await ownPrs(hk, prs, slug);
    if (prs === undefined) return undefined;
    // python の max(key=...) と同じく、同じ値なら先のもの
    for (const p of prs) if (pick === undefined || prNumber(p) > prNumber(pick)) pick = p;
  }
  if (pick === undefined || prNumber(pick) === 0) return {};
  let approved = false;
  const reviews = pick.latestReviews;
  if (Array.isArray(reviews)) {
    for (const rv of reviews) {
      if (rv === null || typeof rv !== "object" || Array.isArray(rv) || (rv as Obj).state !== "APPROVED") continue;
      const author = (rv as Obj).author;
      const login = author !== null && typeof author === "object" && !Array.isArray(author) ? (author as Obj).login : "";
      // author=null (削除済みの user / 一部の app の review) は人間の承認と見なさない
      if (typeof login !== "string" || login === "" || isBot(login)) continue;
      approved = true;
      break;
    }
  }
  const title = pick.title;
  const state = pick.state;
  return {
    number: prNumber(pick),
    is_draft: pyTruthy(pick.isDraft),
    state: typeof state === "string" ? state : "",
    title: typeof title === "string" ? title : "",
    approved,
  };
}

/**
 * gh pr checks の bucket の集計。statusline-command.sh の fetch_ci_state と同じ: fail / cancel があれば FAILURE、pending があれば
 * PENDING、それ以外は SUCCESS、check 0 件は ""。gh pr checks は失敗した check があると非 0 で終わるので exit code は見ず、
 * stdout の JSON を読む
 */
export async function fetchCiState(hk: Hk, slug: string, num: number): Promise<Json | undefined> {
  if (which("gh", hk.env) === undefined) return undefined;
  const r = await hk.run(["gh", "pr", "checks", String(num), "--repo", slug, "--json", "bucket"], 4, ghEnv(hk));
  if (r === undefined) return undefined;
  if (pyStrip(r.stdout) === "") {
    // check 0 件の PR では gh は rc=1・stdout 空・stderr に "no checks reported" を返す (gh 2.101.0 で実測)。文言が一致するときだけ
    // 0 件の正常な結果 "" を返して cache する。認証・network・API の障害でも stdout は空になりうるので、それらは undefined にして
    // 古い cache (直前の ❌ など) を残す
    return r.stderr.includes("no checks reported") ? "" : undefined;
  }
  let checks: unknown;
  try {
    checks = JSON.parse(r.stdout);
  } catch {
    return undefined;
  }
  if (!Array.isArray(checks)) return undefined;
  const buckets = checks
    .filter((c): c is Obj => c !== null && typeof c === "object" && !Array.isArray(c))
    .map((c) => c.bucket)
    .filter((b): b is string => typeof b === "string");
  if (buckets.length === 0) return "";
  if (buckets.some((b) => b === "fail" || b === "cancel")) return "FAILURE";
  if (buckets.includes("pending")) return "PENDING";
  return "SUCCESS";
}

/** cache の値を PR として採るか (number が整数の dict だけ。壊れた・手で編集した値で hook を落とさない) */
export function asPr(v: unknown): PrMeta | undefined {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return undefined;
  const n = (v as Obj).number;
  return typeof n === "number" && Number.isInteger(n) ? (v as PrMeta) : undefined;
}

/**
 * $flags の prstate 枠。statusline-command.sh の prstate_val と同じ優先順 (🔨 → ✅ → 📝 → 🟢 → 👀)。devin は ball
 * (レビュー依頼の時刻) を追わないので ⏳ は出ず、open で未 approve は常に 👀。PR が無くても既定ブランチでは 🔨 を出さず空き
 * (作業を終えて main に戻った後も 🔨 が残ると実態と合わない)
 */
export function prStateIcon(pr: PrMeta, onDefaultBranch: boolean): string {
  if (!pr.number) return onDefaultBranch ? "\u2800\u2800" : "🔨";
  if (pr.state === "MERGED" || pr.state === "CLOSED") return "✅";
  if (pyTruthy(pr.is_draft)) return "📝";
  if (pyTruthy(pr.approved)) return "🟢";
  return "👀";
}
