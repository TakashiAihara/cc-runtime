// block-destructive-rm: 守る場所 (/ とシステムの dir、$HOME とその直下、~/.claude、live clone) への rm -f / -r を exit 2 で止める。
// claude-config の tests/block-destructive-rm.sh を移したもの。
//
// live clone は「~/.claude/hook-scripts の向け先の親」。tests/block-destructive-rm.sh は hook を一時の偽 live clone
// (<T>/x/live2/hook-scripts) に写して流していた。ここでは箱の ~/.claude/hook-scripts をその偽 live clone に張り、
// Python 版 (realpath(__file__) の 2 つ上) と Bun 版 (realpath(~/.claude/hook-scripts) の親) が同じ live clone を見るようにする。
// HOME は <T>/home (箱の HOME)、既定の cwd は <T> (tests/*.sh と同じ置き方。<T> は箱の root)。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO } from "../../lib/repo.ts";
import { run } from "../../lib/run.ts";
import { Sandbox } from "../../lib/sandbox.ts";
import { bunOnly, hookCommand, IMPL, shellOnly } from "../../lib/targets.ts";

let sb: Sandbox;
let T: string;
let LIVE: string;
let FAKE_HOME: string;

/** 偽 live clone の hook-scripts/ を作り、~/.claude/hook-scripts をそこへ張る。shell 版は写した hook を叩く */
function linkHookScripts(dir: string, files: string[]): void {
  mkdirSync(dir, { recursive: true });
  if (IMPL === "shell") for (const f of files) copyFileSync(join(REPO, "hook-scripts", f), join(dir, f));
  const link = join(FAKE_HOME, ".claude", "hook-scripts");
  rmSync(link, { force: true });
  symlinkSync(dir, link);
}

beforeEach(() => {
  sb = new Sandbox({ linkClaude: false });
  T = sb.root;
  LIVE = join(T, "x", "live2");
  FAKE_HOME = sb.home;
  mkdirSync(join(FAKE_HOME, ".claude"), { recursive: true });
  mkdirSync(join(FAKE_HOME, "notes"), { recursive: true });
  linkHookScripts(join(LIVE, "hook-scripts"), ["block-destructive-rm.py", "_shell_c.py"]);
});
afterEach(() => sb.dispose());

const sub = (s: string) => s.replaceAll("@T@", T);
const hook = (stdin: string | object, env: Record<string, string | undefined> = {}, timeoutMs?: number) =>
  run(sb, hookCommand(sb, "block-destructive-rm"), { stdin, env, cwd: T, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
const rm = (command: string, cwd: string = T) => hook({ cwd, tool_input: { command } });

const DENIAL = (hits: string) => `BLOCKED: 守る場所への rm -f / -r です: ${hits}

これらは消すと戻せません (2026-11-02 に \`rm -rf /dev/null\` で /dev/null が通常ファイルになった)。

本当に消すなら、ユーザーが自分で \`! <command>\` として打つか、このセッションが先にユーザーへ確認します。
`;

/**
 * tests/block-destructive-rm.sh の expect の全件 (期待の exit code, ラベル, コマンド, cwd)。
 * @T@ は <T> (箱の root) に置き換える。LIVE は @T@/x/live2、FAKE_HOME は @T@/home。cwd を書いていないものは <T>
 */
const CASES: Array<[number, string, string, string?]> = [
  [2, "block: rm -rf /dev/null (実例)", "rm -rf /dev/null"],
  [2, "block: rm -f /etc/hosts", "rm -f /etc/hosts"],
  [2, "block: rm -rf /", "rm -rf /"],
  [2, "block: rm -rf /*", "rm -rf /*"],
  [2, "block: rm -rf /e* (根の glob)", "rm -rf /e*"],
  [2, "block: sudo rm /usr", "sudo rm -rf /usr/lib/x"],
  [2, "block: command rm /proc", "command rm -f /proc/1/x"],
  [2, "block: \\rm /sys", "\\rm -rf /sys/x"],
  [2, "block: /bin/rm /boot", "/bin/rm -rf /boot/x"],
  [2, "block: 長いオプション", "rm --recursive --force /usr/x"],
  [2, "block: -r だけ", "rm -r /etc/x"],
  [2, "block: -fr", "rm -fr /etc/x"],
  [2, "block: -- の後ろ", "rm -f -- /etc/x"],
  [2, "block: .. で正規化", "rm -rf /tmp/../etc"],
  [2, "block: 後ろのセグメント", "echo ok && rm -rf /etc/x"],
  [2, "block: 改行の後ろ", "echo ok\nrm -rf /etc/x"],
  [2, "block: $( ) の中", "X=$(rm -rf /etc/x)"],
  [2, "block: bash -c の中", "bash -c 'rm -rf /etc/x'"],
  [2, "block: timeout 越し", "timeout 5 rm -rf /etc/x"],
  [2, "block: 代入の後ろ", "FOO=1 rm -f /etc/x"],
  [2, "block: ~/.ssh", "rm -fr ~/.ssh"],
  [2, "block: \"$HOME/notes\"", "rm -rf \"$HOME/notes\""],
  [2, "block: ${HOME}", "rm -rf ${HOME}"],
  [2, "block: ~", "rm -rf ~"],
  [2, "block: ~/*", "rm -rf ~/*"],
  [2, "block: HOME の絶対パス直下", "rm -rf @T@/home/notes"],
  [2, "block: ~/.claude の奥", "rm -f ~/.claude/projects/x/y.jsonl"],
  [2, "block: live clone 配下", "rm -rf @T@/x/live2/bin"],
  [2, "block: 相対パス (cwd=HOME)", "rm -rf .ssh", "@T@/home"],
  [2, "block: 相対パス (cwd=live clone)", "rm -f memory/x.md", "@T@/x/live2"],
  [2, "block: システムパスの奥の glob", "rm -rf /etc/cron.d/*"],
  [2, "block: ~/.claude の奥の glob", "rm -f ~/.claude/projects/*"],
  [2, "block: live clone の glob", "rm -rf @T@/x/live2/*"],
  [2, "block: バッククォートの中", "X=`rm -rf /etc/x`"],
  [2, "block: 空白を挟んだリダイレクトの先は対象外でも本体は見る", "rm -f /etc/x > /tmp/log"],
  [2, "block: -- の後ろの - で始まる名前", "rm -rf -- -x", "@T@/home"],
  [2, "block: --force だけ", "rm --force /etc/x"],
  [2, "block: --recursive だけ", "rm --recursive /etc/x"],
  [2, "block: sh -c (docker exec 越し)", "docker exec c sh -c 'rm -rf /etc/x'"],
  [2, "block: 先頭の //", "rm -rf //dev/null"],
  [2, "block: // だけ", "rm -rf //"],
  [2, "block: 文字列の << の後ろ", "echo \"<<EOF\"; rm -rf /etc/x"],
  [2, "block: 算術の << の後ろ", "echo $((1<<2)); rm -rf /etc/x"],
  [2, "block: heredoc の opener 行の続き", "cat <<EOF >/dev/null; rm -rf /etc/x\nbody\nEOF"],
  [2, "block: sudo -u", "sudo -u root rm -rf /etc/x"],
  [2, "block: env -u", "env -u PATH rm -rf /etc/x"],
  [2, "block: timeout -k", "timeout -k 1 5 rm -rf /etc/x"],
  [2, "block: exec -a", "exec -a n /bin/rm -rf /etc/x"],
  [2, "block: nice -n", "nice -n 5 rm -rf /etc/x"],
  [2, "block: xargs -I", "xargs -I {} rm -rf /etc/x"],
  [2, "block: HOME と live clone の親の glob", "rm -rf @T@/*"],
  [2, "block: HOME と live clone の親", "rm -rf @T@"],
  [2, "block: glob の後ろの ..", "rm -rf /var/*/../../dev/null"],
  [2, "block: /sbin", "rm -rf /sbin/x"],
  [2, "block: /lib", "rm -rf /lib/x"],
  [2, "block: live clone の奥の glob", "rm -rf @T@/x/live2/bin/*"],
  [2, "block: live clone の親の glob", "rm -rf @T@/x/*"],
  [2, "block: here-string は heredoc でない", "cat <<<EOF\nrm -rf /etc/x\nEOF"],
  [2, "block: 最終行の << (本文なし)", "echo x\nEOF\nrm -rf /etc/x; cat <<EOF"],
  [0, "pass: 終端の無い << (rm 無し)", "echo $((1<<2))\necho ok"],
  [0, "pass: 引数なしの cd から 2 段下", "cd && rm -rf notes/x"],
  [0, "pass: cd - の後の相対パスは見ない", "cd - && rm -rf ../../y", "@T@/home/notes"],
  [2, "block: ~+", "rm -rf ~+/x", "@T@/home"],
  [2, "block: $'...'", "rm -rf $'/etc/x'"],
  [2, "block: 長いオプションの接頭辞", "rm --for --rec /etc/x"],
  [2, "block: 空文字の引数", "rm -rf \"\" ~/.ssh"],
  [2, "block: コメントの後ろの行", "echo ok # note\nrm -rf /etc/x"],
  [2, "block: 先頭のリダイレクト", "> /tmp/log rm -rf /etc/x"],
  [2, "block: cd の後ろの相対パス", "cd ~ && rm -rf .ssh"],
  [2, "block: ssh host rm", "ssh host rm -rf /etc/x"],
  [2, "block: docker exec rm", "docker exec c rm -rf /etc/x"],
  [2, "block: eval rm", "eval rm -rf /etc/x"],
  [2, "block: busybox rm", "busybox rm -rf /etc/x"],
  [2, "block: /bin/", "rm -rf /bin/"],
  [2, "block: /lib64", "rm -rf /lib64"],
  [2, "block: 閉じない引用符 + 空白つきリダイレクトの前の対象", "rm -rf /etc/x > /dev/null \"unterm"],
  [2, "block: cd の前の cwd も見る (変数の cd)", "cd \"$d\" && rm -rf .ssh", "@T@/home"],
  [0, "pass: cd の変数は相対パスを見ない", "cd \"$d\" && rm -rf .ssh"],
  [0, "pass: 閉じない引用符 + 空白つきリダイレクト", "rm -f /tmp/x > /dev/null \"unterm"],
  [0, "pass: 空白を挟んだリダイレクト先", "rm -f /tmp/x > /dev/null"],
  [0, "pass: 変数のパス (cwd=HOME)", "rm -rf \"$x\"", "@T@/home"],
  [0, "pass: 閉じない引用符 + フラグ無し", "rm /etc/x \"unterminated"],
  [0, "pass: 閉じない引用符 + リダイレクト", "rm -f /tmp/x >/dev/null \"unterminated"],
  [0, "pass: 閉じない引用符 + 別コマンド", "rm -f /tmp/x; ls /etc \"unterminated"],
  [0, "pass: /tmp の片付け", "rm -rf /tmp/claude-0/x"],
  [0, "pass: 変数のパス (穴として通す)", "rm -rf \"$SP/x\" \"$tmp\""],
  [0, "pass: HOME の 2 段下", "rm -rf ~/notes/foo"],
  [0, "pass: HOME の 2 段下の glob", "rm -rf ~/notes/*"],
  [0, "pass: -f も -r も無い", "rm /etc/x"],
  [0, "pass: リダイレクトは対象でない", "rm -f /tmp/x >/dev/null 2>&1; ls /etc 2>/dev/null"],
  [0, "pass: 別 clone (live clone でない)", "rm -rf @T@/other/bin"],
  [0, "pass: 引用符の中の説明", "echo \"rm -rf /etc\""],
  [0, "pass: heredoc の説明", "cat > f <<'EOF'\nrm -rf /etc\nEOF"],
  [2, "block: 引数なしの cd は HOME", "cd && rm -rf .ssh"],
  [2, "block: 二重引用符内の \\\" の後ろの <<", "echo \"x\\\" <<EOF\"\nrm -rf /etc/x\nEOF"],
  [0, "pass: 閉じた引用符の後の heredoc", "echo \"a\"; cat > f <<EOF\nrm -rf /etc\nEOF"],
  [0, "pass: \\\" の後の heredoc", "echo \\\"; cat > f <<EOF\nrm -rf /etc\nEOF"],
  [2, "block: --split-string の値", "env --split-string 'rm -rf /etc/x'"],
  [2, "block: --split-string= の値", "env --split-string='rm -rf /etc/x'"],
  [2, "block: cd の空白付きリダイレクト先は移動先でない", "cd > /tmp/log && rm -rf .ssh"],
  [2, "block: &> の後ろの対象", "rm -rf &> /dev/null /etc/x"],
  [2, "block: &>> の後ろの対象", "rm -rf &>>/tmp/log /etc/x"],
  [2, "block: >& の後ろの対象", "rm -rf >& /tmp/log /etc/x"],
  [0, "pass: &> の先は対象でない", "rm -f /tmp/x &>/dev/null"],
  [2, "block: env -S 直結", "env -S'rm -rf /etc/x'"],
  [2, "block: 閉じない引用符 + 相対パス", "rm -rf .ssh \"unterminated", "@T@/home"],
  [2, "block: 閉じない引用符 + glob", "rm -rf * \"unterminated", "@T@/home"],
  [2, "block: 閉じない引用符 + 引用符つきの対象", "rm -rf \"/etc/x\" \"unterminated"],
  [2, "block: 閉じない引用符 + sudo -u", "sudo -u root rm -rf /etc/x \"unterminated"],
  [2, "block: 終端の無い heredoc は検査する", "cat <<EOF\nrm -rf /etc/x"],
  [0, "pass: docker rm はコンテナの削除", "docker rm -f notes", "@T@/home"],
  [2, "block: docker run の中の rm", "docker run --rm img rm -rf /etc/x"],
  [0, "pass: 同じ行の前の bash は heredoc の受け手でない", "bash x.sh; cat > f <<'EOF'\nrm -rf /etc/x\nEOF"],
  [2, "block: rm に直接付いたリダイレクト", "rm>/tmp/log -rf /etc/x"],
  [2, "block: += の代入の後ろ", "FOO+=1 rm -rf /etc/x"],
  [2, "block: 配列要素の代入の後ろ", "A[0]=1 rm -rf /etc/x"],
  [2, "block: sudo -T の値", "sudo -T 30 rm -rf /etc/x"],
  [2, "block: pushd も cd と同じ", "pushd ~ && rm -rf .ssh"],
  [2, "block: \\\\\\\\ + 改行は行継続でない", "echo \\\\\nrm -rf /etc/x"],
  [0, "pass: cd - 先は追わない", "cd - && rm -rf ../../.ssh", "@T@/home/notes"],
  [0, "pass: 記号を含む区切り語の heredoc は本文", "cat > f <<'EOF-X'\nrm -rf /etc\nEOF-X"],
  [2, "block: ssh に流す heredoc は本文も見る", "ssh h <<'EOF'\nrm -rf /etc/x\nEOF"],
  [2, "block: パイプで shell に流す heredoc", "cat <<'EOF' | bash\nrm -rf /etc/x\nEOF"],
  // 相対の cd は候補ごとに行き先を足すので、cd a から cd e の 5 回で 32 個になり、上限の 16 を超える
  [2, "block: 候補の上限を超えても最新の cd 先は見る", "cd a; cd b; cd c; cd d; cd e; cd ~; rm -rf .ssh"],
  [2, "block: su に流す heredoc", "su - root <<'EOF'\nrm -rf /etc/x\nEOF"],
  [2, "block: パスの末尾の数字は fd 番号でない", "rm -rf @T@/x/live2>&1"],
  [2, "block: timeout の .5s", "timeout .5s rm -rf /etc/x"],
  [0, "pass: 本文中の字下げした終端語は本文", "cat > f <<'PY'\ns = \"\"\"\n  PY\nrm -f ~/.claude.json\n\"\"\"\nPY"],
  [0, "pass: git rm", "git rm -rf --cached /etc/x"],
  [0, "pass: grep のパターン", "grep -r \"rm -rf /\" ."],
  [0, "pass: 閉じない引用符 (rm 無し)", "echo \"unterminated"],
  [0, "pass: /dev/shm の片付け", "command rm -f /dev/shm/q.*"],
  [0, "pass: 崩れた bash -c と別の rm", "ssh h 'sudo bash -c \"docker ps --format \\\"{{.Names}}\\\" >/dev/null\"'; rm -f /tmp/x; ls / /dev 2>/dev/null"],
  [2, "block: ssh の引数の中の rm", "ssh h 'sudo bash -c \"docker ps --format \\\"{{.Names}}\\\"; rm -rf /etc/x >/dev/null\"'"],
  [2, "block: 行継続", "rm \\\n  -rf /etc/x"],
  [2, "block: 引用符の中の << は heredoc でない", "echo \"<<EOF\"\nrm -f /etc/x\ncat <<EOF\ntext\nEOF"],
  [2, "block: fd 複製の後ろの rm", "2>&1 rm -rf /etc/x"],
  [2, "block: リダイレクトだけの cd は HOME", "cd >/dev/null && rm -rf .ssh"],
  [2, "block: 失敗しうる cd (;)", "cd /nonexistent-x; rm -rf .ssh", "@T@/home"],
  [2, "block: サブシェルの cd", "(cd /tmp); rm -rf .ssh", "@T@/home"],
  [2, "block: env -S", "env -S 'rm -rf /etc/x'"],
  [2, "block: sudo --user", "sudo --user root rm -rf /etc/x"],
  [2, "block: timeout --signal", "timeout --signal KILL 5 rm -rf /etc/x"],
  [2, "block: env --unset", "env --unset PATH rm -rf /etc/x"],
  [2, "block: cd が失敗しうるので元の cwd も見る", "cd ~/notes && rm -rf x", "@T@/home"],
  [0, "pass: cd 先も元の cwd も守る場所でない", "cd ~/notes && rm -rf y"],
  [2, "block: サブシェルの cd は外に漏れない", "(cd /tmp && true); rm -rf .ssh", "@T@/home"],
  [2, "block: && の後の ; では cd 失敗側が残る", "cd /nonexistent-x && true; rm -rf .ssh", "@T@/home"],
  [2, "block: bash の別オプションの後の -c", "bash -x -c 'rm -rf /etc/x'"],
  [0, "pass: bash -c の位置引数はデータ", "bash -c 'printf \"%s\\n\" \"$1\"' _ 'rm -rf /etc/x'"],
  [2, "block: 単語の途中の行継続", "r\\\nm -rf /etc/x"],
  [2, "block: 区切り語の全体で終端を探す", "cat <<'EOF-JSON'\n{}\nEOF-JSON\nrm -rf ~/.claude\ncat <<'EOF'\ntext\nEOF"],
  [2, "block: 対象に付いたリダイレクト", "rm -rf ~/.claude>/tmp/rm.log"],
  [2, "block: bash <<EOF は code", "bash <<'EOF'\nrm -rf ~/.claude\nEOF"],
  [2, "block: ssh h bash -s <<EOF は code", "ssh h bash -s <<'EOF'\nrm -rf ~/.claude\nEOF"],
  [2, "block: sudo sh <<EOF は code", "sudo sh <<EOF\nrm -rf ~/.claude\nEOF"],
  [2, "block: time -f の値", "/usr/bin/time -f '%E' rm -rf ~/.claude"],
  [2, "fail-closed: 閉じない引用符 + rm", "rm -rf /etc/x \"unterminated"],
];

describe("block-destructive-rm: tests/block-destructive-rm.sh の expect", () => {
  CASES.forEach(([want, label, command, cwd], n) => {
    test(`${String(n + 1).padStart(3, "0")} ${label}`, async () => {
      const r = await rm(sub(command), cwd === undefined ? T : sub(cwd));
      expect(r.exitCode).toBe(want);
      expect(r.stdout).toBe("");
      if (want === 0) expect(r.stderr).toBe("");
      else expect(r.stderr.startsWith("BLOCKED: 守る場所への rm -f / -r です: ")).toBe(true);
    });
  });
});

describe("block-destructive-rm: tests/block-destructive-rm.sh の expect の外のもの", () => {
  test("fail-closed: HOME 無し", async () => {
    const r = await hook({ cwd: "/", tool_input: { command: "ls" } }, { HOME: undefined });
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toBe("BLOCKED: rm check failed (KeyError); refusing to guess.\n");
  });

  test("fail-closed: 空の HOME", async () => {
    const r = await hook({ tool_input: { command: "rm -rf /tmp/x" } }, { HOME: "" });
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toBe("BLOCKED: rm check failed (ValueError); refusing to guess.\n");
  });

  test("fail-closed: 壊れた JSON", async () => {
    const r = await hook("not json");
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toBe("BLOCKED: hook input could not be parsed; refusing to guess.\n");
  });

  test("pass: 25 個の subshell cd は 10 秒以内", async () => {
    let subshells = "";
    for (let n = 1; n <= 25; n++) subshells += `(cd p${String(n).padStart(2, "0")}); `;
    const r = await hook({ cwd: join(FAKE_HOME, "notes"), tool_input: { command: `${subshells}rm -rf x` } }, {}, 10_000);
    expect(r.exitCode).toBe(0);
    expect(r.durationMs).toBeLessThan(10_000);
  });

  // tests/block-destructive-rm.sh は hook だけを別の dir に写して _shell_c.py の無い import を見ていた。
  // Bun 版は 1 本のバイナリで、写し忘れる部品が無い。Python の import の失敗に結びついたテストなので shell 版でだけ流す
  shellOnly("fail-closed: _shell_c が無い", async () => {
    linkHookScripts(join(T, "noshell"), ["block-destructive-rm.py"]);
    const r = await hook({ tool_input: { command: "rm -rf /tmp/x" } });
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toBe("BLOCKED: rm check failed (ModuleNotFoundError); refusing to guess.\n");
  });
});

describe("block-destructive-rm: 文面と live clone", () => {
  test("当たった対象を , で並べて出す (展開前の字のまま)", async () => {
    const r = await rm("rm -rf /etc/x ~/.ssh /tmp/y $HOME/.claude");
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toBe(DENIAL("/etc/x, ~/.ssh, $HOME/.claude"));
  });

  test("bash -c の中で当たったものは 2 度出る (引数の再帰と surface の足した分の両方で見る。Python 版のまま)", async () => {
    const r = await rm("rm -rf /etc/a; bash -c 'rm -rf /etc/b'");
    expect(r.stderr).toBe(DENIAL("/etc/a, /etc/b, /etc/b"));
  });

  test("live clone は ~/.claude/hook-scripts の向け先の親で決まる (向け先を変えると守る場所も変わる)", async () => {
    const other = join(T, "y", "clone");
    expect((await rm(`rm -rf ${other}/bin`)).exitCode).toBe(0);
    linkHookScripts(join(other, "hook-scripts"), ["block-destructive-rm.py", "_shell_c.py"]);
    expect((await rm(`rm -rf ${other}/bin`)).exitCode).toBe(2);
    expect((await rm(`rm -rf ${LIVE}/bin`)).exitCode).toBe(0);
  });

  // Python 版の live clone は hook の .py の置き場所で決まり、~/.claude/hook-scripts が無い形は Python 版には無い (hook が走らない)。
  // Bun 版は 1 本のバイナリなので、hook-scripts が張られていない機械では ~/.claude/CLAUDE.md の向け先の dir を live clone とし、
  // どちらも無ければ live clone の規則を掛けない
  bunOnly("~/.claude/hook-scripts が無ければ ~/.claude/CLAUDE.md の向け先の dir を live clone とし、それも無ければ掛けない", async () => {
    rmSync(join(FAKE_HOME, ".claude", "hook-scripts"));
    expect((await rm(`rm -rf ${LIVE}/bin`)).exitCode).toBe(0);
    const clone = join(T, "z", "clone");
    mkdirSync(clone, { recursive: true });
    writeFileSync(join(clone, "CLAUDE.global.md"), "");
    symlinkSync(join(clone, "CLAUDE.global.md"), join(FAKE_HOME, ".claude", "CLAUDE.md"));
    expect((await rm(`rm -rf ${clone}/bin`)).exitCode).toBe(2);
    expect((await rm(`rm -rf ${T}/z/*`)).exitCode).toBe(2);
    // ~/.claude 配下と HOME の直下は live clone が無くても守る
    expect((await rm("rm -rf ~/.claude/x ~/x")).stderr).toBe(DENIAL("~/.claude/x, ~/x"));
  });

  test("壊れた UTF-8 の対象は \\udcff の字で書く (C.UTF-8 の surrogateescape と stderr の backslashreplace)", () => {
    const bytes = Buffer.concat([Buffer.from('{"tool_input":{"command":"rm -rf /etc/x'), Buffer.from([0xff]), Buffer.from('"}}')]);
    const r = Bun.spawnSync(hookCommand(sb, "block-destructive-rm"), { cwd: T, env: sb.env, stdin: bytes, stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode).toBe(2);
    expect(r.stderr.toString()).toBe(DENIAL("/etc/x\\udcff"));
  });

  test("非 ASCII のパスもそのまま出す", async () => {
    const r = await rm("rm -rf ~/日本語");
    expect(r.stderr).toBe(DENIAL("~/日本語"));
    expect((await rm("rm -rf ~/日本語/下")).exitCode).toBe(0);
  });
});

describe("block-destructive-rm: 読めない入力", () => {
  test("空・BOM 付き・壊れた JSON は読めないとして止める", async () => {
    for (const s of ["", "\ufeff{}", "{", "{\"a\": 1}{"]) {
      const r = await hook(s);
      expect([s, r.exitCode, r.stderr]).toEqual([s, 2, "BLOCKED: hook input could not be parsed; refusing to guess.\n"]);
    }
  });

  test("command が無い・偽の値なら通す", async () => {
    for (const p of [{}, { tool_input: {} }, { tool_input: { command: "" } }, { tool_input: { command: 0 } }, { tool_input: { command: [] } }, { tool_input: { command: null } }]) {
      const r = await hook(p);
      expect([JSON.stringify(p), r.exitCode, r.stderr]).toEqual([JSON.stringify(p), 0, ""]);
    }
  });

  test("dict でない payload / tool_input と、文字列でない command は例外の型を出して止める", async () => {
    const cases: Array<[string, string]> = [
      ["[]", "AttributeError"],
      ['"rm -rf /"', "AttributeError"],
      ['{"tool_input": "rm -rf /"}', "AttributeError"],
      ['{"tool_input": null}', "AttributeError"],
      ['{"tool_input": {"command": 1}}', "TypeError"],
      ['{"tool_input": {"command": ["rm", "-rf", "/"]}}', "TypeError"],
      ['{"tool_input": {"command": NaN}}', "TypeError"],
    ];
    for (const [s, name] of cases) {
      const r = await hook(s);
      expect([s, r.exitCode, r.stderr]).toEqual([s, 2, `BLOCKED: rm check failed (${name}); refusing to guess.\n`]);
    }
  });

  test("文字列でない cwd は相対パスを解くときに TypeError (cwd を使わない対象は通常どおり)", async () => {
    let r = await hook({ cwd: 5, tool_input: { command: "rm -rf .ssh" } });
    expect([r.exitCode, r.stderr]).toEqual([2, "BLOCKED: rm check failed (TypeError); refusing to guess.\n"]);
    r = await hook({ cwd: 5, tool_input: { command: "rm -rf /etc/x" } });
    expect(r.stderr).toBe(DENIAL("/etc/x"));
    r = await hook({ cwd: ["a"], tool_input: { command: "cd /tmp; ls" } });
    expect([r.exitCode, r.stderr]).toEqual([2, "BLOCKED: rm check failed (TypeError); refusing to guess.\n"]);
    r = await hook({ cwd: 5, tool_input: { command: "ls" } });
    expect(r.exitCode).toBe(0);
  });
});

// Python 版の live clone は script の置き場所から引くので、HOME には依らない
bunOnly("HOME が相対パスなら live clone を引けないので、rm の無い Bash も全部止める", async () => {
  const work = sb.path("work");
  mkdirSync(work, { recursive: true });
  const at = (HOME: string, command = "rm -rf x") => run(sb, hookCommand(sb, "block-destructive-rm"), { stdin: { cwd: work, tool_input: { command } }, cwd: work, env: { HOME } });
  for (const command of ["rm -rf x", "ls"]) {
    const relative = await at("rel", command);
    expect([command, relative.exitCode, relative.stderr]).toEqual([command, 2, "BLOCKED: rm check failed (ValueError); refusing to guess.\n"]);
  }
  expect((await at(join(work, "abs"))).exitCode, "対照: 絶対パスなら通る").toBe(0);
});

describe("block-destructive-rm: -R と cwd の候補の上限", () => {
  test("大文字の -R も対象にする (まとめた短いオプションの先頭でなくても)", async () => {
    for (const c of ["rm -R /etc/x", "rm -vR /etc/x"]) {
      const r = await rm(c);
      expect([c, r.exitCode, r.stdout, r.stderr]).toEqual([c, 2, "", DENIAL("/etc/x")]);
    }
  });

  // 候補は元の cwd と cd 先で 16 個まで。超えた分は古い cd 先から外し、元の cwd は残す
  const cds = (n: number) => Array.from({ length: n }, (_, i) => `cd /tmp/c${i + 1}; `).join("");

  test("候補が 16 個なら最初の cd 先も見て、17 個になると外れる", async () => {
    const at16 = await rm(`cd ~; ${cds(14)}rm -rf .ssh`);
    expect([at16.exitCode, at16.stdout, at16.stderr]).toEqual([2, "", DENIAL(".ssh")]);
    const at17 = await rm(`cd ~; ${cds(15)}rm -rf .ssh`);
    expect([at17.exitCode, at17.stdout, at17.stderr]).toEqual([0, "", ""]);
  });

  test("候補が 16 個を超えても元の cwd は見る", async () => {
    const r = await rm(`${cds(20)}rm -rf .ssh`, FAKE_HOME);
    expect([r.exitCode, r.stdout, r.stderr]).toEqual([2, "", DENIAL(".ssh")]);
  });
});

// 末尾の ` を `+$ で落とすと、` の並びの後ろに別の字がある引数で 2 乗の時間になる
test("rm の対象に ` が 20 万個並んでも 5 秒未満で、末尾の ` だけを落として判定する", async () => {
  const ticks = "`".repeat(200_000);
  const other = await rm(`rm -rf '${ticks}x'`);
  expect([other.exitCode, other.durationMs < 5000]).toEqual([0, true]);
  const hit = await rm(`rm -rf '/etc/x${ticks}'`);
  expect([hit.exitCode, hit.stderr.startsWith("BLOCKED: 守る場所への rm -f / -r です: /etc/x")]).toEqual([2, true]);
}, 60_000);
