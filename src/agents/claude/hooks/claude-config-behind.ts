// SessionStart: live clone と memory clone を main に追いつかせ、ここでは直せないものを伝える。
//
// live clone に書くのは pull だけ (repodir 方式)。clean で main の上なら pull してよいので、ここで cc-pull まで進める。
// dirty か main 以外なら誰かが live clone を直接触っているので、pull せずに伝える。
// memory clone は cc-memory-sync --pull-only で追いつくだけで、hook からは出荷しない。
// このセッションの repo の MEMORY.md が余白を割っていたら伝える。整理はユーザーが始めるので止めはしない。
// memory clone が無ければここで作り、live clone を指したままの memory の symlink を向け替える。
//
// 出力は stdout (SessionStart の stdout はセッションの context に入る)。ネットワークは 30 分に 1 回まで。
// セッションを落とさないので全経路 exit 0。
//
// live clone は ~/.claude/CLAUDE.md の向け先 (readlink -f) の dir で決める。shell 版も hook-scripts/ の場所ではなく
// この symlink で決めていたので、Bun 版が live clone の外にいても同じ clone に辿り着く。
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDir, isFile } from "../../../core/fsx.ts";
import type { Handler } from "../../../core/io.ts";
import { liveCloneDir } from "../../../core/live-clone.ts";
import { type CmdResult, type Env, runCmd } from "../../../core/run-cmd.ts";
import { chompAll, shellPwd } from "../../../core/shell-env.ts";

/** http(s) の userinfo (token / パスワード) は全部外す。ssh:// の user 名 (git@) は接続に要るので残し、パスワードだけ外す */
export function scrub(s: string): string {
  // sed は行ごとに読むので、改行をまたいで消さないよう [^...] から改行も外す
  return s.replace(/(https?:\/\/)[^/ @\n]*@/g, "$1").replace(/(ssh:\/\/[^/ @:\n]*):[^/ @\n]*@/g, "$1@");
}

/** git clone / fetch の stderr を 1 行に要約する。認証失敗 (token 失効の 401 など) とネットワークを先に分ける */
export function cloneReason(url: string, err: string): string {
  const first = scrub(err.split("\n").find((l) => l !== "") ?? "");
  if (url === "") return "origin の URL を取れません";
  const has = (...xs: string[]) => xs.some((x) => err.includes(x));
  if (has("error: 401", "error: 403", "Authentication failed", "could not read Username", "Permission denied", "Invalid username")) {
    return `認証失敗 (token の失効など): ${first}`;
  }
  if (has("Repository not found", "error: 404")) return `リポジトリが見つからない (URL か権限): ${first}`;
  if (has("Could not resolve", "timed out", "Failed to connect", "Connection refused", "Connection reset", "Connection timed out")) {
    return `ネットワーク: ${first}`;
  }
  if (err === "") return "git の出力なし (timeout の可能性)";
  return first;
}

/** `cd dir && pwd -P` (cd できなければ空) */
function physical(dir: string): string {
  try {
    return isDir(dir) ? realpathSync(dir) : "";
  } catch {
    return "";
  }
}

/** `printf '%s\n' "$x" | head -5 | sed 's/^/  /'` */
const indent5 = (x: string): string =>
  `${x
    .split("\n")
    .slice(0, 5)
    .map((l) => `  ${l}`)
    .join("\n")}\n`;

export const claudeConfigBehind: Handler = async (ctx) => {
  await ctx.stdin();
  // homeOf にしない: HOME が無いときに passwd の home の clone を pull しないため
  const home = ctx.env.HOME ?? "";
  const LIVE = liveCloneDir(home);
  if (LIVE === undefined || !isDir(join(LIVE, ".git"))) return 0;
  const env: Env = { ...ctx.env, PATH: `${join(LIVE, "bin")}:${ctx.env.PATH ?? ""}` };
  const say = (s: string) => ctx.out(`${s}\n`);
  /** `$(cmd 2>/dev/null)` */
  const out = async (argv: string[]): Promise<CmdResult> => {
    const r = await runCmd(argv, { env, stdout: "capture", stderr: "ignore" });
    return { ...r, stdout: chompAll(r.stdout) };
  };
  /** `$(timeout N cmd 2>&1)` */
  const merged = async (sec: number, argv: string[]): Promise<CmdResult> => {
    const r = await runCmd(argv, { env, stdout: "capture", stderr: "merge", timeoutSec: sec });
    return { ...r, stdout: chompAll(r.stdout) };
  };
  const git = (...args: string[]) => out(["git", ...args]);

  /** FETCH_HEAD が無いか 30 分以上前なら true */
  const stale = (dir: string): boolean => {
    const f = join(dir, ".git", "FETCH_HEAD");
    if (!isFile(f)) return true;
    let mtime = 0;
    try {
      mtime = Math.floor(statSync(f).mtimeMs / 1000);
    } catch {
      // stat できなければ 0 (shell の `|| echo 0`)
    }
    return Math.floor(Date.now() / 1000) - mtime >= 1800;
  };

  // memory clone が無いと memory は live clone に書かれて dirty になり、この hook は pull を止める。
  // 直すコードも pull で届かなくなるので、伝えるだけでは閉じたループになる。既定の置き場所は bin/cc-path と揃える
  const MC_TARGET = ctx.env.CC_MEMORY_CLONE || join(home, ".claude-memory", "claude-config");
  if (!isDir(join(MC_TARGET, ".git"))) {
    const url = (await git("-C", LIVE, "remote", "get-url", "origin")).stdout;
    const tmp = `${MC_TARGET}.tmp.${process.pid}`;
    try {
      mkdirSync(dirname(MC_TARGET), { recursive: true });
    } catch {
      // 作れなければ clone が失敗して下で伝わる
    }
    // 同時に起動した別セッションも clone しうるので、一時 clone を rename で置く (置けなかった側は捨てる)
    let cloneErr = "";
    let ok = false;
    if (url !== "") {
      const r = await runCmd(["git", "clone", "-q", url, tmp], { env, stdout: "ignore", stderr: "capture", timeoutSec: 120 });
      cloneErr = chompAll(r.stderr);
      if (r.code === 0) {
        try {
          renameSync(tmp, MC_TARGET);
          ok = true;
        } catch {
          // 先に置かれた
        }
      }
    }
    if (ok) {
      say(`claude-config: memory clone が無かったので作りました (${MC_TARGET})`);
    } else {
      rmSync(tmp, { recursive: true, force: true });
      if (!isDir(join(MC_TARGET, ".git"))) {
        say(`claude-config: memory clone を作れませんでした (${MC_TARGET})。理由: ${cloneReason(url, cloneErr)}。memory は live clone に書かれ、pull を止めます`);
      }
    }
  }

  const MC = (await out(["cc-path", "--memory"])).stdout;
  const mcSeparate = MC !== "" && physical(MC) !== physical(LIVE);
  if (mcSeparate) {
    let relinked = 0;
    const projects = join(home, ".claude", "projects");
    let names: string[] = [];
    try {
      names = readdirSync(projects)
        .filter((n) => !n.startsWith("."))
        .sort();
    } catch {
      // projects が無い
    }
    for (const n of names) {
      const link = join(projects, n, "memory");
      let t: string;
      try {
        if (!lstatSync(link).isSymbolicLink()) continue;
        t = readlinkSync(link);
      } catch {
        continue;
      }
      if (!t.startsWith(`${LIVE}/memory/`)) continue;
      const rel = t.slice(LIVE.length + 1).replace(/\/$/, "");
      if (isDir(join(MC, rel)) && lnSfn(join(MC, rel), link)) relinked += 1;
    }
    if (relinked > 0) say(`claude-config: live clone を指していた memory の symlink ${relinked} 本を memory clone に向け替えました`);
  }

  // fetch が失敗すると origin/main は古い履歴のままで、behind も別履歴の判定も古い情報になる。
  // 失敗は timeout (124 / 137) 以外すべて言う。言う回数はこの hook が持つ stamp で抑える: 失敗した fetch の後に
  // FETCH_HEAD を自分で touch し、次の 30 分は stale() が偽になって fetch も通知も出ない。
  // timeout は遅いネットワークで次のセッションでまた試すので黙り、stamp も打たない
  if (stale(LIVE)) {
    const r = await runCmd(["git", "-C", LIVE, "fetch", "-q", "origin", "main"], { env, stdout: "ignore", stderr: "capture", timeoutSec: 5 });
    if (r.code !== 0 && r.code !== 124 && r.code !== 137) {
      touch(join(LIVE, ".git", "FETCH_HEAD"));
      const url = (await git("-C", LIVE, "config", "--get", "remote.origin.url")).stdout;
      say(`claude-config: live clone の git fetch に失敗しました (origin/main が古いままなので、behind と別履歴の判定も古い情報です)。理由: ${cloneReason(url, chompAll(r.stderr))}`);
    }
  }
  const branch = (await git("-C", LIVE, "branch", "--show-current")).stdout;
  const dirty = (await git("-C", LIVE, "status", "--porcelain")).stdout;
  // pull を止めるのは tracked の変更だけ。untracked は `git pull --ff-only` が触らない (cc-pull と同じ判定)
  const dirtyTracked = (await git("-C", LIVE, "status", "--porcelain", "--untracked-files=no")).stdout;
  const rl = await git("-C", LIVE, "rev-list", "--count", "HEAD..origin/main");
  const behind = rl.code === 0 ? rl.stdout : "0";
  const pullNote = dirtyTracked !== "" ? "pull しません" : "untracked だけなので pull は進めます";
  // repo が作り直されると古い clone は origin/main と共通祖先が無く、pull は ff できない
  let skipPull = false;
  if ((await git("-C", LIVE, "rev-parse", "-q", "--verify", "HEAD")).code !== 0) {
    // HEAD が無いと merge-base も空になるが、それは別履歴ではない。診断を混ぜない
    say(`claude-config: live clone の HEAD が解決できません (空の repo か壊れた clone。別履歴かどうかは判定できません)。git -C ${LIVE} status を確認してください`);
  } else if (
    (await git("-C", LIVE, "rev-parse", "-q", "--verify", "origin/main")).code === 0 &&
    (await git("-C", LIVE, "merge-base", "origin/main", "HEAD")).stdout === ""
  ) {
    // shallow clone は履歴を切っているだけで merge-base が空になりうるので、別履歴とは判定しない (判定を飛ばしたことは cc-pull が言う)
    if ((await git("-C", LIVE, "rev-parse", "--is-shallow-repository")).stdout !== "true") {
      skipPull = true;
      // `remote get-url` は URL が空だと remote の名前を返すことがある。設定値をそのまま読む
      const url = scrub((await git("-C", LIVE, "config", "--get", "remote.origin.url")).stdout);
      const hint =
        url !== ""
          ? `先に新しい clone を作ってから入れ替えてください ('${LIVE}.old' / '${LIVE}.new' が既にあると mv がその中に入れ子にするので、無いことを確かめてから): test ! -e '${LIVE}.old' && test ! -e '${LIVE}.new' && git clone '${url}' '${LIVE}.new' && mv '${LIVE}' '${LIVE}.old' && mv '${LIVE}.new' '${LIVE}' && cc-pull --relink (URL の http(s) の資格情報は伏せています。必要なら足す)。入れ替えた後、'${LIVE}.old' から、live clone に書かれていた memory・未 push の作業を取り出す`
          : `origin の URL を読めないので clone の手順を出せません。'git -C ${LIVE} remote -v' を確認してください`;
      say(`claude-config: live clone は origin/main と共通の履歴がありません (repo が作り直された別履歴)。pull を止めています。このホストのセッションは旧い規約を読み続けます。${hint}`);
    }
  }
  if (branch !== "main") {
    say(`claude-config: live clone が main ではなく '${branch}' の上です。live clone は pull 以外で書かない規約なので、誰かが直接触っています。pull していません (origin/main より ${behind} commit 遅れ)`);
    if (dirty !== "") ctx.out(indent5(dirty));
  } else if (dirty !== "" && dirty.split("\n").every((l) => l.includes(" memory/"))) {
    say(`claude-config: live clone の memory/ だけが dirty です。memory の symlink が memory clone に向く前に書かれた memory です。memory clone に写して cc-memory-sync で出荷し、live clone の memory/ を main に戻してください (origin/main より ${behind} commit 遅れ、${pullNote})`);
    ctx.out(indent5(dirty));
  } else if (dirtyTracked !== "") {
    say(`claude-config: live clone が dirty です。live clone は pull 以外で書かない規約なので、誰かが直接触っています。pull していません (origin/main より ${behind} commit 遅れ)`);
    ctx.out(indent5(dirty));
  } else if (dirty !== "") {
    say("claude-config: live clone に untracked のファイルがあります (pull は進めます。main に無いファイルの扱いは cc-clean が一覧にします)");
    ctx.out(indent5(dirty));
  }
  if (!skipPull && branch === "main" && dirtyTracked === "" && /^-?[0-9]+$/.test(behind.trim()) && Number(behind) > 0) {
    const r = await merged(30, ["cc-pull"]);
    if (r.code !== 0) say(`claude-config: live clone の pull に失敗しました: ${scrub(r.stdout)}`);
  }
  // 入口 symlink の追従は pull の有無に関わらず毎回。pull したセッションで走った cc-pull は pull 前の版なので、
  // そこで張り直せなくても次のセッションのここで追いつく
  const rel = await merged(10, ["cc-pull", "--relink"]);
  if (rel.code === 0 && rel.stdout !== "") say(`claude-config: ${scrub(rel.stdout)}`);

  if (mcSeparate && stale(MC)) {
    const r = await merged(60, ["cc-memory-sync", "--pull-only", "--quiet"]);
    if (r.code !== 0) say(`claude-config: memory clone を main に追いつかせられませんでした: ${scrub(r.stdout)}`);
  }

  // owner が user scope に置いた MCP server (bin/setup-mcp-user.sh)。pull の後に回し、新しく足されたものを次のセッションで拾う。
  // 登録したか人の手が要るときだけ言う
  const setupMcp = join(LIVE, "bin", "setup-mcp-user.sh");
  if (isExecutable(setupMcp)) {
    const r = await merged(30, [setupMcp, "--quiet"]);
    if (r.stdout !== "") ctx.out(`${scrub(r.stdout)}\n`);
  }

  const cwd = ctx.env.CLAUDE_PROJECT_DIR || shellPwd(ctx.env);
  const remote = (await git("-C", cwd, "remote", "get-url", "origin")).stdout;
  let repo = "";
  if (remote !== "") repo = basename(remote).replace(/\.git$/, "");
  else if (cwd === home) repo = "home";
  if (repo !== "") {
    const idx = (await out(["cc-path", "--memory", `memory/${repo}/MEMORY.md`])).stdout;
    if (idx !== "" && isFile(idx)) {
      let buf: Buffer;
      try {
        buf = readFileSync(idx);
      } catch {
        return 0;
      }
      const lines = buf.reduce((n, b) => (b === 0x0a ? n + 1 : n), 0);
      const bytes = buf.length;
      if (lines > 200 || bytes > 25600) {
        say(`memory: memory/${repo}/MEMORY.md が上限を超えています (${lines} 行 / ${bytes} バイト、上限 200 行 / 25600 バイト)。超えた分は読み込まれていません。整理はユーザーが始めるので、伝えるだけにする`);
      } else if (lines >= 190 || bytes >= 24000) {
        say(`memory: memory/${repo}/MEMORY.md の余白が残りわずかです (${lines} 行 / ${bytes} バイト、上限 200 行 / 25600 バイト)。整理はユーザーが始めるので、伝えるだけにする`);
      }
    }
  }
  return 0;
};

function isExecutable(p: string): boolean {
  try {
    const st = statSync(p);
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/** `touch f` (無ければ作る) */
function touch(f: string): void {
  try {
    const now = new Date();
    if (existsSync(f)) utimesSync(f, now, now);
    else closeSync(openSync(f, "a"));
  } catch {
    // 触れなくても次のセッションで fetch し直すだけ
  }
}

/** `ln -sfn target link` (link は symlink か無い前提。ここで向け替えるのは symlink だけ) */
function lnSfn(target: string, link: string): boolean {
  const tmp = `${link}.tmp.${process.pid}`;
  try {
    try {
      unlinkSync(tmp);
    } catch {
      // 無い
    }
    symlinkSync(target, tmp);
    renameSync(tmp, link);
    return true;
  } catch {
    try {
      unlinkSync(tmp);
    } catch {
      // 作れていない
    }
    return false;
  }
}
