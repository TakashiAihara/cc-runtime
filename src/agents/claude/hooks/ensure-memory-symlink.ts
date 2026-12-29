// SessionStart: このセッションの memory dir (~/.claude/projects/<encoded-cwd>/memory) を memory clone の memory/<repo> に向ける。
//
// Claude Code は cwd ごとに memory dir を作る。memory clone の memory/<repo> への symlink でないと、そこに書いたものは
// 同じ repo の他のセッションから見えず、git にも載らない。
//
// memory は live clone ではなく memory clone に書く (live clone に書くのは pull だけ)。向け先は cc-path --memory で解決し、
// ~/.ghq を直書きしない。live clone の memory を指したままの symlink は、memory clone があれば張り替える。
//
// ここで張っても、このセッション自身には間に合わない (memory の注入はこの hook より先に組み立てられる)。次のセッションから効く。
// 中身のある実体 dir は触らずに伝える (マージは判断が要るので)。
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDir, isFile } from "../../../core/fsx.ts";
import type { Handler } from "../../../core/io.ts";
import { liveCloneDir, readlinkF } from "../../../core/live-clone.ts";
import { runCmd } from "../../../core/run-cmd.ts";
import { chompAll, shellPwd } from "../../../core/shell-env.ts";

const isExecutable = (p: string): boolean => {
  try {
    accessSync(p, constants.X_OK);
    return statSync(p).isFile();
  } catch {
    return false;
  }
};
const isSymlink = (p: string): boolean => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

export const ensureMemorySymlink: Handler = async (ctx) => {
  // stdin は使わないが、Claude Code が書き終えるまで読んでおく (読まずに抜けると書き手が SIGPIPE を受けうる)
  await ctx.stdin();
  const env = ctx.env;
  // homeOf にしない: HOME が無いときに passwd の home の link を張り替えないため
  const home = env.HOME ?? "";
  const live = liveCloneDir(home);
  if (live === undefined) return 0;
  const ccPath = join(live, "bin", "cc-path");
  if (!isExecutable(ccPath)) return 0;
  const cwd = env.CLAUDE_PROJECT_DIR || shellPwd(env);
  if (!isDir(cwd)) return 0;

  // repo ごとのローカル規約 (local-rules/<repo>.md) を .claude/CLAUDE.md に張る。CLAUDE.md の読み込みはこの hook より先なので、
  // 新しく張ったセッションと張れなかったセッションには入っていない。local-rules-link はその 2 つのときだけパスを返すので、
  // 本文を stdout に出す (SessionStart の stdout は context に入る)。memory 専用の早抜けより前に置く
  const lrl = join(live, "bin", "local-rules-link");
  if (isExecutable(lrl)) {
    // stderr は shell と同じく hook の stderr にそのまま流す
    const r = await runCmd([lrl, cwd], { env, stdout: "capture", stderr: "inherit" });
    const lr = chompAll(r.stdout);
    if (lr !== "" && isFile(lr)) {
      ctx.out(`# ローカル規約 (${lr}。このセッションの起動時には .claude/CLAUDE.md から読まれていないので、ここに本文を出す)\n\n`);
      try {
        ctx.out(await Bun.file(lr).text());
      } catch {
        // 読めなければ見出しだけ (cat の失敗と同じ)
      }
    }
  }

  const cp = await runCmd([ccPath, "--memory", "memory"], { env, stdout: "capture", stderr: "ignore" });
  if (cp.code !== 0) return 0;
  const canonRoot = chompAll(cp.stdout);
  if (!isDir(canonRoot)) return 0;

  // repo 名は path ではなく git remote から取る。ghq の clone でも ccx の repodir でも同じに効き、repo でない dir は飛ばせる
  const rm = await runCmd(["git", "-C", cwd, "remote", "get-url", "origin"], { env, stdout: "capture", stderr: "ignore" });
  const remote = rm.code === 0 ? chompAll(rm.stdout) : "";
  let repo: string;
  if (remote !== "") {
    repo = basename(remote).replace(/\.git$/, "");
    if (repo === "" || repo === "." || repo === ".." || repo.includes("/")) return 0;
  } else {
    // remote の無い cwd は repo を持たないので、memory は共有の home バケットに置く (global CLAUDE.md の規約)
    repo = "home";
  }

  const encoded = cwd.replace(/[/._]/g, "-");
  const link = join(home, ".claude", "projects", encoded, "memory");
  const canon = join(canonRoot, repo);

  if (isSymlink(link) && existsSync(link)) {
    const target = readlinkF(link) ?? "";
    // 今の canonical なら何もしない。live clone の memory と、memory clone 内の別バケット (rename 前の名前など) は張り替える。
    // それ以外を指す link は意図的な向け先として触らない
    if (target === (readlinkF(canon) ?? "")) return 0;
    const rootReal = readlinkF(canonRoot) ?? "";
    if (!(target.startsWith(`${live}/memory/`) || target.startsWith(`${rootReal}/`))) return 0;
  }

  if (isDir(link) && !isSymlink(link)) {
    let entries: string[] = [];
    try {
      entries = readdirSync(link);
    } catch {
      // ls -A が読めないときは空として扱う (shell と同じ)
    }
    if (entries.length > 0) {
      ctx.err(`memory: ${link} has content and is not a symlink; merge into ${canon} manually\n`);
      return 0;
    }
  }

  if (!isDir(canon)) {
    try {
      mkdirSync(canon, { recursive: true });
    } catch {
      return 0;
    }
    // 同時に起動した別セッションが先に書いていたら上書きしない (O_EXCL で確認と作成を 1 操作にする)
    try {
      writeFileSync(join(canon, "MEMORY.md"), `- (まだ memory はありません。${repo} の作業で得た知見をここに追加します)\n`, { flag: "wx" });
    } catch {
      // 先に書かれていた
    }
  }

  if (isDir(link) && !isSymlink(link)) {
    try {
      rmdirSync(link);
    } catch {
      // 中身が入った (下の ln は shell と同じく dir の中に張る)
    }
  }
  try {
    mkdirSync(dirname(link), { recursive: true });
  } catch {
    return 0;
  }
  if (lnSfn(canon, link)) ctx.err(`memory: linked ${link} -> ${canon}\n`);
  return 0;
};

/** `ln -sfn target link`。実体 dir があれば (ln と同じく) その中に張る。既存の link / file は置き換える */
function lnSfn(target: string, link: string): boolean {
  let dest = link;
  try {
    const st = lstatSync(link);
    if (st.isDirectory()) dest = join(link, basename(target));
  } catch {
    // 無い
  }
  try {
    // 置き換えは隣に作ってから rename する (一瞬でも link が無い時間を作らない)
    const tmp = `${dest}.tmp.${process.pid}`;
    try {
      unlinkSync(tmp);
    } catch {
      // 無い
    }
    symlinkSync(target, tmp);
    try {
      renameSync(tmp, dest);
    } catch (e) {
      unlinkSync(tmp);
      throw e;
    }
    return true;
  } catch {
    return false;
  }
}
