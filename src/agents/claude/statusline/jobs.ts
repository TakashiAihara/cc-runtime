// 裏で走る取得と送信。描画 (親) が積んだ仕事を `cc-runtime statusline __bg <json>` の 1 本の子が並べて走らせる。
// 子は描画が終わった後も走り続けることがある (Claude Code は遅い描画を打ち切るので、描画からは待たない)。
// そのため描画中の状態は読まず、要る値 (pid など) は親が取って仕事に入れて渡す。
import { mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { fetchChannels, fetchPss } from "./channels.ts";
import { CI_JQ, PR_META_JQ } from "./git.ts";
import { rcCacheFile, rcSlot, stoppedTokenArgv } from "./herdr.ts";
import { jqAlt, jqPath, jqToString, type J } from "./input.ts";
import { isDir } from "../../../core/fsx.ts";
import { isRefreshArgv, owned, readFile, releaseLock, touch, type CachedJob, type Fetch, type Job, type RailJob, type SettleJob } from "./cache.ts";
import { refreshDocker } from "./metrics.ts";
import { capture, type Env } from "./proc.ts";
import { stripNl } from "./sh.ts";

/** $( cmd 2>/dev/null ) の値 */
async function cmdOut(argv: string[], env: Env, opts: { cwd?: string; timeoutMs?: number } = {}): Promise<string> {
  return stripNl((await capture(argv, env, opts)).stdout);
}

/** JSON の値の並び (jq は入力の JSON をいくつでも読む)。読めない所で止まり、読めた分だけ返す */
function jsonStream(text: string): J[] {
  const out: J[] = [];
  const t = text.trim();
  if (t === "") return out;
  try {
    out.push(JSON.parse(t) as J);
    return out;
  } catch {
    // 1 行 1 つの形を試す
  }
  for (const l of t.split("\n")) {
    if (l.trim() === "") continue;
    try {
      out.push(JSON.parse(l) as J);
    } catch {
      break;
    }
  }
  return out;
}

/** cr usage --agent の答えを 1 語にする (shell 版の jq)。"<残り>/<上限> <満タンに戻る epoch>" / login / - / ? */
function crWord(v: J, nowSec: number): string | undefined {
  const type = jqPath(v, "type");
  if (type === "action_required" && jqPath(v, "action") === "authenticate") return "login";
  if (type !== "status") return undefined;
  const ir = jqPath(v, "includedReviews");
  if (jqPath(ir, "state") === "available") {
    const fc = jqPath(ir, "fullCapacityInMs");
    const full = fc !== null && fc !== false ? Math.floor(nowSec + Number(fc) / 1000) : 0;
    return `${jqToString(jqPath(ir, "remaining"))}/${jqToString(jqPath(ir, "limit"))} ${full}`;
  }
  if (jqPath(ir, "reason") === "not_git_repository") return "-";
  return "?";
}

/** 取得の実体 */
async function runFetch(f: Fetch, env: Env): Promise<string> {
  switch (f.f) {
    case "cmd":
      // JSON から来た argv なので、描画が積む refresh の道具でなければ走らせない (cache.ts の REFRESH_COMMANDS)
      if (!isRefreshArgv(f.argv)) return "";
      return await cmdOut(f.argv, env);
    case "auth-email": {
      const out = await cmdOut(["claude", "auth", "status", "--json"], env);
      const lines: string[] = [];
      try {
        for (const v of jsonStream(out)) {
          const e = jqPath(v, "email");
          if (e !== null && e !== false) lines.push(jqToString(e));
        }
      } catch {
        // 形が違えば空
      }
      return stripNl(lines.join("\n"));
    }
    case "plan-name": {
      // ~/.claude.json は大きいので描画ではなくここで読む。無ければ "-" (bg_cached は空を書き戻さない)
      const text = readFile(`${f.cfg}/.claude.json`);
      if (text === undefined) return "";
      try {
        const v = JSON.parse(text) as J;
        return jqToString(jqAlt(jqPath(v, "oauthAccount", "planDisplayName"), "-"));
      } catch {
        return "";
      }
    }
    case "pr-meta":
      return await cmdOut(
        ["gh", "pr", "list", "--repo", f.slug, "--head", f.branch, "--state", "all", "--limit", "10", "--json", "milestone,baseRefName,number,isDraft,state,latestReviews,title", "--jq", PR_META_JQ],
        env,
      );
    case "ci-state":
      return await cmdOut(["gh", "pr", "checks", f.pr, "--repo", f.slug, "--json", "bucket", "--jq", CI_JQ], env);
    case "channels":
      return fetchChannels(env, f.dir, f.sid, f.pid);
    case "cr-usage": {
      // cwd に入れなければ取れない (?)。cr は 15 秒で打ち切る
      const ok = isDir(f.dir);
      let out = "";
      if (ok) {
        const raw = await cmdOut(["cr", "usage", "--agent"], env, { cwd: f.dir, timeoutMs: 15000 });
        const words: string[] = [];
        try {
          for (const v of jsonStream(raw)) {
            const w = crWord(v, Date.now() / 1000);
            if (w !== undefined) words.push(w);
          }
        } catch {
          // jq が落ちる形。読めた分だけ
        }
        out = words.join("\n");
      }
      return out === "" ? "?" : out;
    }
    case "rc-state":
      return await cmdOut(["rc-status", "--session", f.sid, "--format", "symbol"], env);
    case "pss":
      return fetchPss(f.pid);
    case "cc-status": {
      // status.claude.com の Claude Code component。取れなければ unknown (空だと前回の 🔴 が居座る)
      const r = await capture(["curl", "-fsS", "--max-time", "8", "https://status.claude.com/api/v2/components.json"], env);
      try {
        const v = JSON.parse(r.stdout) as { components?: { name?: unknown; status?: unknown }[] };
        const c = (v.components ?? []).find((x) => x.name === "Claude Code");
        if (c === undefined) return "unknown";
        return c.status === null || c.status === undefined ? "None" : String(c.status);
      } catch {
        return "unknown";
      }
    }
  }
}

/** 30 日書かれていない PR・CI の写しを消す (ブランチごとに増え続ける。消えても次の取得で戻る) */
function sweepKeep(dir: string): void {
  const limit = Date.now() - 31 * 86400 * 1000;
  const walk = (d: string) => {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const n of names) {
      const p = `${d}/${n}`;
      try {
        const st = statSync(p);
        if (st.isDirectory()) walk(p);
        else if (st.isFile() && (n.startsWith("claude-pr-") || n.startsWith("claude-ci-")) && st.mtimeMs <= limit) rmSync(p, { force: true });
      } catch {
        // 消えた
      }
    }
  };
  walk(dir);
}

async function runCached(job: CachedJob, env: Env): Promise<void> {
  let out = "";
  try {
    out = await runFetch(job.fetch, env);
  } catch {
    out = "";
  }
  // 奪われていたら何もしない (新しい取得の結果を古い結果で上書きしない。新しい所有者のロックも開けない)
  if (!owned(job.lock, job.token)) return;
  if (out !== "") {
    // メールや private repo の PR の題が入るので、キャッシュも写しも本人だけが読める権限で置く
    try {
      rmSync(`${job.cache}.tmp`, { force: true });
      writeFileSync(`${job.cache}.tmp`, out, { mode: 0o600 });
      renameSync(`${job.cache}.tmp`, job.cache);
    } catch {
      // 書けなければ次の取得で
    }
    if (job.keep !== undefined) {
      const prev = readFile(job.keep);
      if (prev === undefined || out !== stripNl(prev)) {
        const dir = dirname(job.keep);
        sweepKeep(dir);
        try {
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          rmSync(`${job.keep}.tmp`, { force: true });
          writeFileSync(`${job.keep}.tmp`, out, { mode: 0o600 });
          renameSync(`${job.keep}.tmp`, job.keep);
        } catch {
          // 写しが書けなくてもキャッシュはある
        }
      }
    }
  } else {
    // 空は書き戻さない (古い値の方が判断材料になる)。mtime だけ動かし、失敗が続く間に毎描画で取り直さない
    touch(job.cache);
  }
  releaseLock(job.lock);
}

/** rail の argv が herdr.ts の積む形 (`<herdr> pane report-metadata ...`) か。JSON から来るので、herdr 以外は走らせない */
function isHerdrReport(argv: unknown): argv is string[] {
  if (!Array.isArray(argv) || !argv.every((a) => typeof a === "string")) return false;
  const [bin = "", sub, verb] = argv as string[];
  return basename(bin) === "herdr" && sub === "pane" && verb === "report-metadata";
}

async function runRail(job: RailJob, env: Env): Promise<void> {
  if (!isHerdrReport(job.clear) || !isHerdrReport(job.rows)) return;
  const a = await capture(job.clear, env);
  const ok = a.code === 0 && (await capture(job.rows, env)).code === 0;
  // 届かなかったら差分キャッシュを消す (送る前に書くので、残すと値が変わるまで送り直さない)
  if (!ok) rmSync(job.metaCache, { force: true });
}

async function runSettle(job: SettleJob, env: Env): Promise<void> {
  let v = "";
  for (let i = 0; i < job.tries; ) {
    const got = await cmdOut(["rc-status", "--session", job.sid, "--format", "symbol", "--ttl", "10"], env);
    if (got !== "") v = got;
    if (v === "🔗") break;
    i++;
    if (i < job.tries) await Bun.sleep(job.sleepSec * 1000);
  }
  if (v === "") return;
  const rc = rcCacheFile(job.sid);
  try {
    writeFileSync(`${rc}.settle.${process.pid}`, v);
    renameSync(`${rc}.settle.${process.pid}`, rc);
  } catch {
    return;
  }
  // 今の枠のファイルの末尾 (rc の枠) だけを差し替える。末尾が 🔗 か rc の枠の形でなければ触らない
  const cur = stripNl(readFile(job.flagsFile) ?? "");
  let next = "";
  for (const r of ["", "-", "off"]) {
    const s = rcSlot(r);
    if (cur.endsWith(s)) {
      next = cur.slice(0, cur.length - s.length) + rcSlot(v);
      break;
    }
  }
  if (next === "") return;
  try {
    writeFileSync(`${job.flagsFile}.settle.${process.pid}`, next);
    renameSync(`${job.flagsFile}.settle.${process.pid}`, job.flagsFile);
  } catch {
    return;
  }
  await capture(stoppedTokenArgv(job.sid), env);
}

/** 子の入口。仕事はどれも並べて走らせる (1 つが遅くても他の書き戻しを待たせない) */
export async function runJobs(json: string, env: Env): Promise<void> {
  let jobs: Job[];
  try {
    jobs = JSON.parse(json) as Job[];
  } catch {
    return;
  }
  await Promise.all(
    jobs.map(async (j) => {
      try {
        if (j.kind === "cached") await runCached(j, env);
        else if (j.kind === "docker") await refreshDocker(j.cache, env);
        else if (j.kind === "rail") await runRail(j, env);
        else await runSettle(j, env);
      } catch {
        // 1 つの失敗で他を止めない
      }
    }),
  );
}
