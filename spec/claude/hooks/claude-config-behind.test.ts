// SessionStart: live clone を origin/main に追いつかせ、ここで直せないもの (dirty / main 以外 / 別履歴 / memory clone 無し /
// MEMORY.md の余白) を stdout (= セッションの context) で伝える。直せないまま黙ると、そのホストのセッションは古い規約を読み続ける。
// live clone は ~/.claude/CLAUDE.md の向け先で決まる。ここでは箱の中の bare remote と clone に向け、本物の clone には触らない。
// cc-pull / cc-memory-sync / setup-mcp-user.sh は外の道具として偽物を置き、呼ばれ方を見る
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cloneMemory, git, gitInit, type LiveClone, makeLiveClone, plantBins, put } from "../../lib/repo-helpers.ts";
import { run } from "../../lib/run.ts";
import { Sandbox, shq, sysbin } from "../../lib/sandbox.ts";
import { bunOnly, hookCommand, shellOnly } from "../../lib/targets.ts";

let sb: Sandbox;
let lc: LiveClone;
let live: string;
let mc: string;
let work: string;

beforeEach(() => {
  sb = new Sandbox();
  lc = makeLiveClone(sb);
  live = lc.live;
  mc = cloneMemory(sb, lc.remote);
  work = gitInit(sb, sb.path("work"), { origin: "https://github.com/x/vault.git" });
  sb.stub("cc-pull");
  sb.stub("cc-memory-sync");
});
afterEach(() => sb.dispose());

const hook = (env: Record<string, string | undefined> = {}) =>
  run(sb, hookCommand(sb, "claude-config-behind"), {
    stdin: { session_id: "x", hook_event_name: "SessionStart", source: "startup" },
    env: { CC_MEMORY_CLONE: mc, CLAUDE_PROJECT_DIR: work, ...env },
  });
const pulls = () => sb.calls("cc-pull").filter((c) => c.argv.length === 0);
const relinks = () => sb.calls("cc-pull").filter((c) => c.argv.join(" ") === "--relink");
const head = (dir: string) => git(sb, ["-C", dir, "rev-parse", "HEAD"]);
const fetchHead = (dir: string) => join(dir, ".git", "FETCH_HEAD");
// 次の run を 30 分以内に fetch した扱いにする / 古くする
const freshFetch = (dir: string) => writeFileSync(fetchHead(dir), "");

// clone と fetch だけを偽物にする git。他は本物に流す
function stubGit(): void {
  sb.stub("git", {
    captureStdin: false,
    body: [
      'case " $* " in *" fetch "*)',
      '  [ "${FAKE_FETCH_RC:-0}" = 0 ] && exit 0',
      '  [ "$FAKE_FETCH_RC" = 124 ] && exit 124',
      `  printf '%s\\n' "$FAKE_FETCH_ERR" >&2; exit 128 ;;`,
      "esac",
      `if [ "$1" = clone ] && [ -n "\${FAKE_CLONE_ERR+x}" ]; then printf '%s\\n' "$FAKE_CLONE_ERR" >&2; exit 128; fi`,
      `exec ${shq(join(sysbin(), "git"))} "$@"`,
    ].join("\n"),
  });
}

describe("claude-config-behind: pull", () => {
  test("遅れていなければ pull しない。入口の張り直し (cc-pull --relink) と memory clone の追従は呼ぶ", async () => {
    const r = await hook();
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(pulls()).toEqual([]);
    expect(relinks()).toHaveLength(1);
    expect(sb.calls("cc-memory-sync").map((c) => c.argv)).toEqual([["--pull-only", "--quiet"]]);
  });

  test("clean で origin/main より遅れていれば cc-pull で pull する", async () => {
    lc.advance("v2");
    const r = await hook();
    expect(r.exitCode).toBe(0);
    expect(pulls()).toHaveLength(1);
    expect(r.stdout).toBe("");
  });

  test("張り直しの出力は claude-config: を付けて伝え、資格情報は伏せる", async () => {
    sb.stub("cc-pull", { body: '[ "$1" = --relink ] && echo "relinked /a -> https://u:SECRET@h/r.git"; exit 0' });
    const r = await hook();
    expect(r.stdout).toBe("claude-config: relinked /a -> https://h/r.git\n");
  });

  test("pull に失敗したら出力を資格情報抜きで伝える", async () => {
    sb.stub("cc-pull", { body: '[ "$1" = --relink ] && exit 0; echo "pullfail https://u:SECRET@h/r.git"; exit 1' });
    lc.advance("v2");
    const r = await hook();
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("claude-config: live clone の pull に失敗しました: pullfail https://h/r.git\n");
    expect(r.stdout).not.toContain("SECRET");
  });

  // timeout(1) が無い PATH での代わりの経路は今の shell の作り
  shellOnly("timeout コマンドの無いホスト (macOS) でも pull する", async () => {
    const shim = sb.path("shim");
    mkdirSync(shim);
    for (const n of readdirSync(sysbin())) if (n !== "timeout") symlinkSync(join(sysbin(), n), join(shim, n));
    lc.advance("v2");
    const r = await hook({ PATH: `${sb.bin}:${shim}` });
    expect(r.exitCode).toBe(0);
    expect(pulls()).toHaveLength(1);
    expect(r.stdout + r.stderr).not.toContain("command not found");
  });
});

describe("claude-config-behind: pull しないとき", () => {
  test("tracked の変更があれば pull せず、誰かが直接触っていると伝える", async () => {
    lc.advance("v2");
    writeFileSync(join(live, "CLAUDE.global.md"), "local edit\n");
    const r = await hook();
    expect(r.exitCode).toBe(0);
    expect(pulls()).toEqual([]);
    expect(r.stdout).toContain(
      "claude-config: live clone が dirty です。live clone は pull 以外で書かない規約なので、誰かが直接触っています。pull していません (origin/main より 1 commit 遅れ)\n   M CLAUDE.global.md\n",
    );
  });

  test("untracked だけなら伝えたうえで pull する (人の操作と取り違えない)", async () => {
    lc.advance("v2");
    writeFileSync(join(live, "stray.txt"), "x\n");
    const r = await hook();
    expect(pulls()).toHaveLength(1);
    expect(r.stdout).toContain("claude-config: live clone に untracked のファイルがあります (pull は進めます。");
    expect(r.stdout).toContain("  ?? stray.txt\n");
    expect(r.stdout).not.toContain("誰かが直接触っています");
  });

  test("memory/ に untracked が増えただけなら memory の書き込みだと伝え、pull は進める", async () => {
    lc.advance("v2");
    put(join(live, "memory", "vault", "new.md"), "x\n");
    const r = await hook();
    expect(r.stdout).toContain("claude-config: live clone の memory/ だけが dirty です。");
    expect(r.stdout).toContain("(origin/main より 1 commit 遅れ、untracked だけなので pull は進めます)");
    expect(r.stdout).not.toContain("誰かが直接触っています");
    expect(pulls()).toHaveLength(1);
  });

  test("memory/ の tracked が変わっていれば memory の書き込みと伝え、pull はしない", async () => {
    lc.advance("v2");
    writeFileSync(join(live, "memory", "vault", "MEMORY.md"), "- idx\n- more\n");
    const r = await hook();
    expect(r.stdout).toContain("memory/ だけが dirty です");
    expect(r.stdout).toContain("(origin/main より 1 commit 遅れ、pull しません)");
    expect(pulls()).toEqual([]);
  });

  test("main 以外の branch にいれば pull せず、branch 名と遅れを伝える", async () => {
    lc.advance("v2");
    git(sb, ["-C", live, "switch", "-q", "-c", "feature"]);
    const r = await hook();
    expect(pulls()).toEqual([]);
    expect(r.stdout).toContain(
      "claude-config: live clone が main ではなく 'feature' の上です。live clone は pull 以外で書かない規約なので、誰かが直接触っています。pull していません (origin/main より 1 commit 遅れ)\n",
    );
  });

  test("HEAD が解決できない live clone は別履歴と言わず、別の理由を言って pull しない", async () => {
    const unborn = gitInit(sb, sb.path("unborn"), { origin: lc.remote });
    git(sb, ["-C", unborn, "fetch", "-q", "origin", "main"]);
    writeFileSync(join(unborn, "CLAUDE.global.md"), "");
    Bun.spawnSync(["ln", "-sfn", join(unborn, "CLAUDE.global.md"), join(sb.home, ".claude", "CLAUDE.md")]);
    const r = await hook();
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain(`claude-config: live clone の HEAD が解決できません (空の repo か壊れた clone。別履歴かどうかは判定できません)。git -C ${unborn} status を確認してください`);
    expect(r.stdout).not.toContain("共通の履歴がありません");
    expect(pulls()).toEqual([]);
  });

  test("~/.claude/CLAUDE.md が無い / live clone が git でなければ何もせず exit 0", async () => {
    Bun.spawnSync(["rm", join(sb.home, ".claude", "CLAUDE.md")]);
    const r1 = await hook();
    expect(r1.exitCode).toBe(0);
    expect(r1.stdout).toBe("");
    const notgit = sb.path("notgit");
    put(join(notgit, "CLAUDE.global.md"), "");
    symlinkSync(join(notgit, "CLAUDE.global.md"), join(sb.home, ".claude", "CLAUDE.md"));
    const r2 = await hook();
    expect(r2.exitCode).toBe(0);
    expect(r2.stdout).toBe("");
    expect(sb.calls("cc-pull")).toEqual([]);
  });
});

describe("claude-config-behind: 別履歴 (repo が作り直された)", () => {
  let old: string;
  let oldHead: string;
  beforeEach(() => {
    old = sb.path("old");
    git(sb, ["clone", "-q", lc.remote, old]);
    git(sb, ["-C", old, "checkout", "-q", "--orphan", "oldhist"]);
    git(sb, ["-C", old, "rm", "-rfq", "."]);
    writeFileSync(join(old, "CLAUDE.global.md"), "old\n");
    git(sb, ["-C", old, "add", "CLAUDE.global.md"]);
    git(sb, ["-C", old, "commit", "-q", "-m", "old"]);
    git(sb, ["-C", old, "branch", "-q", "-M", "main"]);
    git(sb, ["-C", old, "fetch", "-q", "origin", "main"]);
    freshFetch(old);
    Bun.spawnSync(["ln", "-sfn", join(old, "CLAUDE.global.md"), join(sb.home, ".claude", "CLAUDE.md")]);
    oldHead = head(old);
  });

  test("共通の履歴が無ければ pull を止め、新しい clone を先に作って入れ替える手順を実際の URL で出す", async () => {
    const r = await hook();
    expect(r.exitCode).toBe(0);
    expect(pulls()).toEqual([]);
    expect(head(old)).toBe(oldHead);
    expect(r.stdout).toContain("claude-config: live clone は origin/main と共通の履歴がありません (repo が作り直された別履歴)。pull を止めています。");
    expect(r.stdout).toContain(
      `test ! -e '${old}.old' && test ! -e '${old}.new' && git clone '${lc.remote}' '${old}.new' && mv '${old}' '${old}.old' && mv '${old}.new' '${old}' && cc-pull --relink`,
    );
    expect(r.stdout).toContain(`入れ替えた後、'${old}.old' から、live clone に書かれていた memory・未 push の作業を取り出す`);
  });

  test.each([
    ["https の userinfo は丸ごと外す", "https://u:SECRET@h/r.git", "https://h/r.git"],
    ["ssh:// の user 名は残し、パスワードだけ外す", "ssh://git:SECRET@h/r.git", "ssh://git@h/r.git"],
    ["ssh:// の user 名だけならそのまま", "ssh://git@h/r.git", "ssh://git@h/r.git"],
  ])("手順の URL: %s", async (_l, url, want) => {
    git(sb, ["-C", old, "remote", "set-url", "origin", url]);
    const r = await hook();
    expect(r.stdout).toContain(`git clone '${want}' '${old}.new'`);
    expect(r.stdout).not.toContain("SECRET");
  });

  test("origin の URL が空なら空の git clone を出さず、確認先を伝える", async () => {
    git(sb, ["-C", old, "config", "remote.origin.url", ""]);
    const r = await hook();
    expect(r.stdout).toContain(`origin の URL を読めないので clone の手順を出せません。'git -C ${old} remote -v' を確認してください`);
    expect(r.stdout).not.toContain("git clone ''");
  });

  test("shallow clone は別履歴と判定せず (pull を止めない)、shallow のことも毎回は言わない", async () => {
    writeFileSync(join(old, ".git", "shallow"), `${oldHead}\n`);
    const r = await hook();
    expect(r.exitCode).toBe(0);
    expect(r.stdout).not.toContain("共通の履歴がありません");
    expect(r.stdout.toLowerCase()).not.toContain("shallow");
    // 別履歴なら pull を止める (上のテスト)。shallow は止めずに cc-pull に任せる
    expect(pulls()).toHaveLength(1);
    expect(relinks()).toHaveLength(1);
  });

  test("origin/main が無ければ別履歴の判定をせず exit 0", async () => {
    git(sb, ["-C", old, "update-ref", "-d", "refs/remotes/origin/main"]);
    const r = await hook();
    expect(r.exitCode).toBe(0);
    expect(r.stdout).not.toContain("共通の履歴がありません");
    // 判定で止まらず最後まで回る
    expect(relinks()).toHaveLength(1);
  });
});

describe("claude-config-behind: memory clone", () => {
  test("memory clone が無ければ origin から作り、live clone を指す memory の symlink だけ向け替える", async () => {
    const newmc = sb.path("newmc");
    const projects = join(sb.home, ".claude", "projects");
    mkdirSync(join(projects, "p1"), { recursive: true });
    mkdirSync(join(projects, "p2"), { recursive: true });
    mkdirSync(sb.path("other", "memory", "x"), { recursive: true });
    symlinkSync(join(live, "memory", "vault"), join(projects, "p1", "memory"));
    symlinkSync(sb.path("other", "memory", "x"), join(projects, "p2", "memory"));
    const r = await hook({ CC_MEMORY_CLONE: newmc });
    expect(r.exitCode).toBe(0);
    expect(existsSync(join(newmc, ".git"))).toBe(true);
    expect(existsSync(join(newmc, "memory", "vault", "MEMORY.md"))).toBe(true);
    expect(Bun.spawnSync(["readlink", join(projects, "p1", "memory")]).stdout.toString().trim()).toBe(join(newmc, "memory", "vault"));
    expect(Bun.spawnSync(["readlink", join(projects, "p2", "memory")]).stdout.toString().trim()).toBe(sb.path("other", "memory", "x"));
    expect(readdirSync(sb.root).filter((n) => n.startsWith("newmc.tmp."))).toEqual([]);
    expect(r.stdout).toContain(`claude-config: memory clone が無かったので作りました (${newmc})\n`);
    expect(r.stdout).toContain("claude-config: live clone を指していた memory の symlink 1 本を memory clone に向け替えました\n");
    expect(r.stdout).not.toContain("作れませんでした");
  });

  test("CC_MEMORY_CLONE が無ければ ~/.claude-memory/claude-config に作る", async () => {
    const r = await hook({ CC_MEMORY_CLONE: undefined });
    const def = join(sb.home, ".claude-memory", "claude-config");
    expect(existsSync(join(def, ".git"))).toBe(true);
    expect(r.stdout).toContain(`memory clone が無かったので作りました (${def})`);
  });

  test("作れなければ作れなかったと伝え、中途半端な clone を残さない", async () => {
    git(sb, ["-C", live, "remote", "set-url", "origin", sb.path("nope.git")]);
    freshFetch(live);
    const failmc = sb.path("failmc");
    const r = await hook({ CC_MEMORY_CLONE: failmc });
    expect(r.exitCode).toBe(0);
    expect(existsSync(failmc)).toBe(false);
    expect(readdirSync(sb.root).filter((n) => n.startsWith("failmc.tmp."))).toEqual([]);
    expect(r.stdout).toMatch(/^claude-config: memory clone を作れませんでした \(.*failmc\)。理由: .+。memory は live clone に書かれ、pull を止めます$/m);
  });

  test("origin が無ければ URL を取れないと伝える", async () => {
    git(sb, ["-C", live, "remote", "remove", "origin"]);
    const r = await hook({ CC_MEMORY_CLONE: sb.path("failmc") });
    expect(r.stdout).toContain("理由: origin の URL を取れません。");
  });

  test.each([
    ["401 は認証失敗", "fatal: unable to access 'https://x/r.git/': The requested URL returned error: 401",
      "認証失敗 (token の失効など): fatal: unable to access 'https://x/r.git/': The requested URL returned error: 401"],
    ["名前解決はネットワーク", "fatal: Could not resolve host: github.com", "ネットワーク: fatal: Could not resolve host: github.com"],
    ["Connection refused はネットワーク", "fatal: unable to connect: Connection refused", "ネットワーク: fatal: unable to connect: Connection refused"],
    ["Repository not found は見つからない", "remote: Repository not found.", "リポジトリが見つからない (URL か権限): remote: Repository not found."],
    ["HTTP 404 は見つからない", "fatal: unable to access 'https://x/r.git/': The requested URL returned error: 404",
      "リポジトリが見つからない (URL か権限): fatal: unable to access 'https://x/r.git/': The requested URL returned error: 404"],
    ["unable to access だけではネットワークと決めない", "fatal: unable to access 'https://x/r.git/': SSL certificate problem",
      "fatal: unable to access 'https://x/r.git/': SSL certificate problem"],
    ["その他は git の 1 行目", "fatal: something odd\nsecond line", "fatal: something odd"],
    ["出力が空なら出力なし", "", "git の出力なし (timeout の可能性)"],
    ["URL の資格情報は伏せる", "fatal: unable to access 'https://u:SECRET@h/r.git/': The requested URL returned error: 401",
      "認証失敗 (token の失効など): fatal: unable to access 'https://h/r.git/': The requested URL returned error: 401"],
  ])("clone に失敗した理由: %s", async (_l, err, reason) => {
    stubGit();
    freshFetch(live);
    const r = await hook({ CC_MEMORY_CLONE: sb.path("failmc"), FAKE_CLONE_ERR: err });
    const line = r.stdout.split("\n").find((l) => l.includes("memory clone を作れませんでした"));
    expect(line).toBe(`claude-config: memory clone を作れませんでした (${sb.path("failmc")})。理由: ${reason}。memory は live clone に書かれ、pull を止めます`);
  });

  test("memory clone が 30 分以内に fetch 済みなら cc-memory-sync を呼ばない。古ければ呼ぶ", async () => {
    freshFetch(mc);
    const r = await hook();
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(relinks()).toHaveLength(1);
    expect(sb.calls("cc-memory-sync")).toEqual([]);
    const t = new Date(Date.now() - 31 * 60 * 1000);
    utimesSync(fetchHead(mc), t, t);
    const r2 = await hook();
    expect(r2.exitCode).toBe(0);
    expect(sb.calls("cc-memory-sync").map((c) => c.argv)).toEqual([["--pull-only", "--quiet"]]);
  });

  test("memory clone の追従に失敗したら出力を資格情報抜きで伝える", async () => {
    sb.stub("cc-memory-sync", { body: 'echo "syncfail https://u:SECRET@h/r.git"; exit 1' });
    const r = await hook();
    expect(r.stdout).toContain("claude-config: memory clone を main に追いつかせられませんでした: syncfail https://h/r.git\n");
    expect(r.stdout).not.toContain("SECRET");
  });

  test("memory clone を作れず cc-path が live clone を返すホストでは、追従も向け替えもしない", async () => {
    const projects = join(sb.home, ".claude", "projects");
    mkdirSync(join(projects, "p1"), { recursive: true });
    symlinkSync(join(live, "memory", "vault"), join(projects, "p1", "memory"));
    git(sb, ["-C", live, "remote", "set-url", "origin", sb.path("nope.git")]);
    freshFetch(live);
    const r = await hook({ CC_MEMORY_CLONE: sb.path("none") });
    expect(r.exitCode).toBe(0);
    expect(sb.calls("cc-memory-sync")).toEqual([]);
    expect(Bun.spawnSync(["readlink", join(projects, "p1", "memory")]).stdout.toString().trim()).toBe(join(live, "memory", "vault"));
    expect(r.stdout).not.toContain("向け替えました");
  });
});

describe("claude-config-behind: setup-mcp-user.sh", () => {
  test("live clone にあれば --quiet で呼び、出力は資格情報抜きで伝える", async () => {
    sb.stub("setup-mcp-user.sh", { body: 'echo "registered https://u:SECRET@h/r.git"' });
    symlinkSync(join(sb.bin, "setup-mcp-user.sh"), join(live, "bin", "setup-mcp-user.sh"));
    writeFileSync(join(live, ".git", "info", "exclude"), "bin/setup-mcp-user.sh\n");
    const r = await hook();
    expect(sb.calls("setup-mcp-user.sh").map((c) => c.argv)).toEqual([["--quiet"]]);
    expect(r.stdout).toBe("registered https://h/r.git\n");
  });
});

describe("claude-config-behind: fetch", () => {
  const fetches = () => sb.calls("git").filter((c) => c.argv.includes("fetch"));
  const ERR401 = "fatal: unable to access 'https://u:SECRET@h/r.git/': The requested URL returned error: 401";

  test("git が報告した fetch の失敗は 1 回だけ理由付きで言い、hook が FETCH_HEAD を打つ", async () => {
    stubGit();
    freshFetch(mc);
    const r = await hook({ FAKE_FETCH_RC: "128", FAKE_FETCH_ERR: ERR401 });
    expect(fetches()).toHaveLength(1);
    const lines = r.stdout.split("\n").filter((l) => l.includes("live clone の git fetch に失敗"));
    expect(lines).toEqual([
      "claude-config: live clone の git fetch に失敗しました (origin/main が古いままなので、behind と別履歴の判定も古い情報です)。理由: 認証失敗 (token の失効など): fatal: unable to access 'https://h/r.git/': The requested URL returned error: 401",
    ]);
    expect(existsSync(fetchHead(live))).toBe(true);
    // 直後 (30 分以内) の次のセッションは fetch も通知もしない
    const r2 = await hook({ FAKE_FETCH_RC: "128", FAKE_FETCH_ERR: ERR401 });
    expect(fetches()).toHaveLength(1);
    expect(r2.stdout).not.toContain("git fetch に失敗");
  });

  test("timeout (124) は黙り、stamp も打たない (次のセッションで試し直す)", async () => {
    stubGit();
    const r = await hook({ FAKE_FETCH_RC: "124" });
    expect(fetches().length).toBeGreaterThan(0);
    expect(r.stdout).not.toContain("git fetch に失敗");
    expect(existsSync(fetchHead(live))).toBe(false);
  });

  test("fetch が通れば何も言わない", async () => {
    stubGit();
    const r = await hook({ FAKE_FETCH_RC: "0" });
    expect(r.exitCode).toBe(0);
    expect(fetches().map((c) => c.argv)).toEqual([["-C", live, "fetch", "-q", "origin", "main"]]);
    expect(r.stdout).not.toContain("git fetch に失敗");
    // 遅れも dirty も無い clone なので、ほかにも言うことは無い
    expect(r.stdout).toBe("");
    expect(relinks()).toHaveLength(1);
  });

  test("30 分以内の FETCH_HEAD があれば live clone を fetch しない。古ければ fetch する", async () => {
    stubGit();
    freshFetch(live);
    freshFetch(mc);
    await hook();
    expect(fetches()).toEqual([]);
    const t = new Date(Date.now() - 31 * 60 * 1000);
    utimesSync(fetchHead(live), t, t);
    await hook();
    expect(fetches().map((c) => c.argv)).toEqual([["-C", live, "fetch", "-q", "origin", "main"]]);
    expect(statSync(fetchHead(live)).mtimeMs).toBeLessThan(Date.now() - 30 * 60 * 1000);
  });
});

describe("claude-config-behind: MEMORY.md の余白", () => {
  const idx = () => join(mc, "memory", "vault", "MEMORY.md");
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `- e${i + 1}`).join("\n") + "\n";

  test("190 行未満かつ 24000 バイト未満なら何も言わない (190 行にすれば言う)", async () => {
    writeFileSync(idx(), lines(189));
    const r = await hook();
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    // 同じ index を見ていることの確かめ: 1 行足すと余白を伝える
    writeFileSync(idx(), lines(190));
    const r2 = await hook();
    expect(r2.exitCode).toBe(0);
    expect(r2.stdout).toContain("memory: memory/vault/MEMORY.md の余白が残りわずかです (190 行");
  });

  const warn = (n: number, bytes: number) =>
    `memory: memory/vault/MEMORY.md の余白が残りわずかです (${n} 行 / ${bytes} バイト、上限 200 行 / 25600 バイト)。整理はユーザーが始めるので、伝えるだけにする\n`;
  const over = (n: number, bytes: number) =>
    `memory: memory/vault/MEMORY.md が上限を超えています (${n} 行 / ${bytes} バイト、上限 200 行 / 25600 バイト)。超えた分は読み込まれていません。整理はユーザーが始めるので、伝えるだけにする\n`;

  test.each([
    ["190 行で余白", 190, warn],
    ["200 行ちょうどは余白", 200, warn],
    ["201 行で超過", 201, over],
  ])("%s", async (_l, n, msg) => {
    writeFileSync(idx(), lines(n));
    const r = await hook();
    expect(r.stdout).toContain(msg(n, Buffer.byteLength(lines(n))));
  });

  test("行が少なくてもバイトで判定する (24000 で余白、25601 で超過)", async () => {
    writeFileSync(idx(), `${"x".repeat(23999)}\n`);
    expect((await hook()).stdout).toContain("memory: memory/vault/MEMORY.md の余白が残りわずかです (1 行 / 24000 バイト、");
    writeFileSync(idx(), `${"x".repeat(25600)}\n`);
    expect((await hook()).stdout).toContain("memory: memory/vault/MEMORY.md が上限を超えています (1 行 / 25601 バイト、");
  });

  test("origin の無い HOME は memory/home を、それ以外の origin の無い cwd は何も見ない", async () => {
    put(join(mc, "memory", "home", "MEMORY.md"), lines(195));
    const r1 = await hook({ CLAUDE_PROJECT_DIR: sb.home });
    expect(r1.stdout).toContain("memory: memory/home/MEMORY.md の余白が残りわずかです (195 行");
    const plain = sb.path("plain");
    mkdirSync(plain);
    const r2 = await hook({ CLAUDE_PROJECT_DIR: plain });
    expect(r2.stdout).not.toContain("MEMORY.md");
  });
});

describe("claude-config-behind: live clone を引けないときは cwd の repo を使わない", () => {
  let dir: string;
  let ran: () => string[];
  beforeEach(() => {
    dir = gitInit(sb, sb.path("trap"), { origin: lc.remote });
    put(join(dir, "CLAUDE.global.md"), "");
    mkdirSync(join(dir, ".claude"));
    symlinkSync("../CLAUDE.global.md", join(dir, ".claude", "CLAUDE.md"));
    ran = plantBins(sb, dir, { "cc-path": "", "cc-pull": "", "cc-memory-sync": "", "setup-mcp-user.sh": "" });
  });
  const at = (env: Record<string, string> = {}) =>
    run(sb, hookCommand(sb, "claude-config-behind"), {
      stdin: { session_id: "x", hook_event_name: "SessionStart", source: "startup" },
      env: { CC_MEMORY_CLONE: mc, CLAUDE_PROJECT_DIR: work, ...env },
      cwd: dir,
    });

  bunOnly("~/.claude/CLAUDE.md が無い・辿れないときは何も走らせず、何も出さずに exit 0", async () => {
    const md = join(sb.home, ".claude", "CLAUDE.md");
    const quiet = async () => {
      const r = await at();
      expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", ""]);
      expect(ran()).toEqual([]);
      expect([sb.calls("cc-pull"), sb.calls("cc-memory-sync")]).toEqual([[], []]);
    };
    rmSync(md);
    await quiet();
    // 無いだけなら live clone は ~/.claude になる (readlink -f は末尾が無くても返す)。辿れなくするには、消えた dir を指す link にする
    symlinkSync(sb.path("gone", "CLAUDE.global.md"), md);
    await quiet();
    // 同じ repo を CLAUDE.md が指せば、置いた道具は走る
    rmSync(md);
    symlinkSync(join(dir, "CLAUDE.global.md"), md);
    await at();
    expect(ran()).toEqual(["cc-path", "cc-pull", "setup-mcp-user.sh", "cc-path"]);
  });

  bunOnly("HOME が相対なら、cwd から CLAUDE.md を辿れても何も走らせず exit 0", async () => {
    const r = await at({ HOME: "." });
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([0, "", ""]);
    expect(ran()).toEqual([]);
    expect([sb.calls("cc-pull"), sb.calls("cc-memory-sync")]).toEqual([[], []]);
    // 同じ dir を絶対パスの HOME にすれば、置いた道具は走る
    await at({ HOME: dir });
    expect(ran()).toEqual(["cc-path", "cc-pull", "setup-mcp-user.sh", "cc-path"]);
  });
});
