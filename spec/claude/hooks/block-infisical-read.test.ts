// block-infisical-read: ~/.config/infisical/ (machine identity の credential) に触る呼び出しを止める。
// Read / Edit / Write / NotebookEdit / Grep / Glob は道具が受け取ったパス (path の無い Grep / Glob は cwd) を symlink を解く前と後で見、
// Bash は命令の文字列に .config/infisical (と $XDG_CONFIG_HOME/infisical の綴り) を含むかを見る。大文字小文字は畳む (casefold)。
// 読めない入力・判定の途中の例外はどれも exit 2 (exit 1 なら Claude Code は呼び出しを通す)。
// claude-config の tests/block-infisical-read.sh を移したもの。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gate, gateBytes, PARSE_DENIAL } from "../../lib/py-gate.ts";
import { REPO } from "../../lib/repo.ts";
import type { RunOptions, RunResult } from "../../lib/run.ts";
import { run } from "../../lib/run.ts";
import { Sandbox, shq } from "../../lib/sandbox.ts";
import { hookCommand, IMPL, runtimeCommand } from "../../lib/targets.ts";

const NAME = "block-infisical-read";
const DENIAL = `BLOCKED: ~/.config/infisical/ は読み書きしません (machine identity の credential)。

secret は inf-run --only <KEY> -- <cmd> で使ってください。
このパスを文章として含む本文 (commit message / PR 本文) は、ファイルに書いて -F / --body-file で渡してください。
credential の有無と権限は bin/check-setup.sh の Infisical の節が見ます。
詳細は global CLAUDE.md の「Secret 受け渡し (Infisical channel)」節を参照。
`;
const judge = (type: string) => `BLOCKED: hook could not judge this call (${type}); refusing to guess.\n`;

let sb: Sandbox;
let H: string;
beforeEach(() => {
  sb = new Sandbox();
  H = sb.home;
  for (const d of [".config/infisical", "work", ".config/other", ".config/infisical-backup"]) mkdirSync(join(H, d), { recursive: true });
  writeFileSync(join(H, ".config/infisical/identity.env"), "");
  symlinkSync(join(H, ".config/infisical"), join(H, "work/link-to-inf"));
  // 中の file が外への symlink
  writeFileSync(join(H, "work/outside.env"), "");
  symlinkSync(join(H, "work/outside.env"), join(H, ".config/infisical/linked.env"));
});
afterEach(() => sb.dispose());

const hook = (stdin: string | object, opts: RunOptions = {}) => gate(sb, NAME, stdin, opts);
/** j <tool> <key> <path> [cwd] (cwd の既定は ~/work) */
const j = (tool: string, key: string, path: string, cwd = join(H, "work")) => ({ tool_name: tool, cwd, tool_input: { [key]: path } });
/** jg <tool> <cwd> [key value]... */
const jg = (tool: string, cwd: string, input: Record<string, string> = {}) => ({ tool_name: tool, cwd, tool_input: input });

function expectDenied(r: RunResult, stderr = DENIAL): void {
  expect({ exit: r.exitCode, stdout: r.stdout, stderr: r.stderr }).toEqual({ exit: 2, stdout: "", stderr });
}
function expectPassed(r: RunResult): void {
  expect({ exit: r.exitCode, stdout: r.stdout, stderr: r.stderr }).toEqual({ exit: 0, stdout: "", stderr: "" });
}

describe("block-infisical-read: 塞ぐべきもの (道具のパス)", () => {
  test("Read の絶対パス (文面は全文で見る: -F / --body-file と check-setup の案内を含む)", async () => {
    const r = await hook(j("Read", "file_path", `${H}/.config/infisical/identity.env`));
    expectDenied(r);
    expect(r.stderr).toContain("--body-file");
    expect(r.stderr).toContain("bin/check-setup.sh");
  });
  for (const [label, mk] of [
    ["Read の ~ 表記", () => j("Read", "file_path", "~/.config/infisical/identity.env")],
    ["Read の // 表記", () => j("Read", "file_path", `/${H}/.config/infisical/identity.env`)],
    ["Read の .. 経由", () => j("Read", "file_path", `${H}/.config/other/../infisical/identity.env`)],
    ["Read の symlink 経由", () => j("Read", "file_path", `${H}/work/link-to-inf/identity.env`)],
    ["Read の相対パス (cwd から解決)", () => j("Read", "file_path", "../.config/infisical/identity.env")],
    ["ディレクトリそのもの (Read)", () => j("Read", "file_path", `${H}/.config/infisical`)],
    ["ディレクトリそのもの (Glob)", () => j("Glob", "path", `${H}/.config/infisical`)],
    ["大文字小文字だけ違う綴り", () => j("Read", "file_path", `${H}/.CONFIG/Infisical/identity.env`)],
    ["中の file が外への symlink", () => j("Read", "file_path", `${H}/.config/infisical/linked.env`)],
    ["中の file が外への symlink を // で書く", () => j("Read", "file_path", `/${H}/.config/infisical/linked.env`)],
    ["path の無い Grep で cwd が中", () => jg("Grep", `${H}/.config/infisical`, { pattern: "x" })],
    ["path の無い Glob で cwd が中", () => jg("Glob", `${H}/.config/infisical`, { pattern: "*" })],
    ["Grep の path", () => j("Grep", "path", `${H}/.config/infisical`)],
    ["Edit", () => j("Edit", "file_path", `${H}/.config/infisical/identity.env`)],
    ["Write", () => j("Write", "file_path", `${H}/.config/infisical/new.env`)],
    ["NotebookEdit", () => j("NotebookEdit", "notebook_path", `${H}/.config/infisical/x.ipynb`)],
    // Python の casefold で畳む (ﬁ → fi、ſ → s)
    ["合字 ﬁ の綴りも casefold で畳む", () => j("Read", "file_path", `${H}/.config/inﬁsical/identity.env`)],
    ["長い s (ſ) の綴りも casefold で畳む", () => j("Read", "file_path", `${H}/.config/infiſical`)],
  ] as const) {
    test(label, async () => expectDenied(await hook(mk())));
  }
  test("path の無い Grep で cwd が無い・空なら、hook の cwd を検索先とみなす", async () => {
    expectDenied(await hook({ tool_name: "Grep", tool_input: { pattern: "x" } }, { cwd: join(H, ".config/infisical") }));
    expectDenied(await hook({ tool_name: "Glob", cwd: "", tool_input: {} }, { cwd: join(H, ".config/infisical") }));
  });
  test("名前が壊れた UTF-8 の symlink 経由でも塞ぐ (パスは surrogateescape で読む)", async () => {
    symlinkSync(join(H, ".config/infisical"), Buffer.concat([Buffer.from(`${H}/work/`), Buffer.from([0xff])]));
    const bytes = Buffer.concat([
      Buffer.from(`{"tool_name":"Read","cwd":${JSON.stringify(`${H}/work`)},"tool_input":{"file_path":"`),
      Buffer.from([0xff]),
      Buffer.from('/identity.env"}}'),
    ]);
    expectDenied(await gateBytes(sb, NAME, bytes));
  });
  test("先に当たったパスで決まり、後ろのパスは解かない (Python の any と同じ)", async () => {
    expectDenied(await hook({ tool_name: "Read", cwd: "/", tool_input: { file_path: `${H}/.config/infisical/a`, path: "a\u0000b" } }));
    expectDenied(
      await hook({ tool_name: "Read", cwd: "/", tool_input: { file_path: "a\u0000b", path: `${H}/.config/infisical/a` } }),
      judge("ValueError"),
    );
  });
});

describe("block-infisical-read: 塞ぐべきもの (Bash の命令の字面)", () => {
  for (const [label, c] of [
    ["Bash の cat (~ 表記)", "cat ~/.config/infisical/identity.env"],
    ["Bash の $HOME 表記", 'head "$HOME/.config/infisical/identity.env"'],
    ["Bash でディレクトリそのもの", "ls ~/.config/infisical"],
    ["Bash の大文字小文字違い", "cat ~/.CONFIG/Infisical/identity.env"],
    ["Bash の // 綴り", "cat ~/.config//infisical/identity.env"],
    ["Bash の /./ 綴り", "cat ~/.config/./infisical/identity.env"],
    ["Bash の ${XDG_CONFIG_HOME}", 'cat "${XDG_CONFIG_HOME}/infisical/identity.env"'],
    ["Bash の $XDG_CONFIG_HOME (波括弧なし)", "cat $XDG_CONFIG_HOME/infisical/identity.env"],
    ["Bash の ${XDG_CONFIG_HOME:-$HOME/.config}", 'cat "${XDG_CONFIG_HOME:-$HOME/.config}/infisical/identity.env"'],
    ["Bash の引用符が / の前にある", 'cat "$HOME/.config"/infisical/identity.env'],
    ["Bash の引用符が名前の前にある", "cat ~/.config/'infisical'/identity.env"],
    ["Bash の /././ 綴り", "cat ~/.config/././infisical/identity.env"],
    ["Bash の /.// 綴り", "cat ~/.config/.//infisical/identity.env"],
    ["Bash の別のパスも止まる (app.config/infisical、既知の過剰)", "cat app.config/infisical"],
    ["Bash の複数行の heredoc の本文", "cat > note.md <<EOF\nsee ~/.config/infisical/identity.env\nEOF"],
    ["Bash の合字 ﬁ (casefold で fi)", "cat ~/.config/inﬁsical"],
  ] as const) {
    test(label, async () => expectDenied(await hook(jg("Bash", `${H}/work`, { command: c }))));
  }
});

describe("block-infisical-read: HOME が symlink", () => {
  test("HOME が symlink でも実体のパスで塞ぐ / symlink 経由の字面でも塞ぐ / 中の file が外への symlink", async () => {
    const link = `${sb.root}/home.link`;
    symlinkSync(H, link);
    expectDenied(await hook(j("Read", "file_path", `${H}/.config/infisical/identity.env`), { env: { HOME: link } }));
    expectDenied(await hook(j("Read", "file_path", `${link}/.config/infisical/identity.env`)));
    expectDenied(await hook(j("Read", "file_path", `${link}/.config/infisical/linked.env`), { env: { HOME: link } }));
  });
});

describe("block-infisical-read: 通すべきもの", () => {
  for (const [label, mk] of [
    ["隣のディレクトリ", () => j("Read", "file_path", `${H}/.config/other/a.txt`)],
    ["前方一致するだけの別名 (infisical-backup)", () => j("Read", "file_path", `${H}/.config/infisical-backup/a`)],
    ["名前に infisical を含む文書", () => j("Read", "file_path", `${H}/work/infisical-secrets.md`)],
    ["Read は祖先のディレクトリでも通す", () => j("Read", "file_path", `${H}/.config`)],
    ["祖先を起点にした Grep は見ない (旧 deny より狭い)", () => jg("Grep", H, { path: H, pattern: "x" })],
    ["path の無い Grep で cwd が祖先でない", () => jg("Grep", `${H}/work`, { pattern: "x" })],
    ["Bash の別名 (infisical-backup)", () => jg("Bash", `${H}/work`, { command: "ls ~/.config/infisical-backup" })],
    ["Bash の別名 (infisical.bak / infisical2)", () => jg("Bash", `${H}/work`, { command: "ls ~/.config/infisical.bak ~/.config/infisical2" })],
    ["Bash の . が無い別名 (xconfig/infisical)", () => jg("Bash", `${H}/work`, { command: "ls ~/xconfig/infisical" })],
    ["Bash は cwd が中でも見ない (cd で出られる)", () => jg("Bash", `${H}/.config/infisical`, { command: "cd ~" })],
    ["Bash の inf-run (credential を自分で読む道具)", () => jg("Bash", `${H}/work`, { command: "inf-run --list" })],
    ["Bash の command が無い", () => jg("Bash", `${H}/work`)],
    ["path の無い Read は cwd が中でも見ない", () => jg("Read", `${H}/.config/infisical`)],
    ["cwd が中でも path が外の Grep", () => jg("Grep", `${H}/.config/infisical`, { path: `${H}/work`, pattern: "x" })],
    ["文字列だけ前方一致する別名 (~/.conf)", () => jg("Grep", `${H}/work`, { path: `${H}/.conf`, pattern: "x" })],
    // casefold は ı (U+0131) を i にしない。İ (U+0130) は i + U+0307 になる
    ["ı (dotless i) の綴りは別の名前", () => jg("Bash", `${H}/work`, { command: "cat ~/.config/ınfisical" })],
    ["İ の綴りは casefold で i̇ になり別の名前", () => j("Read", "file_path", `${H}/.config/İnfisical/identity.env`)],
    ["Bash の後ろに Unicode の文字が続けば別の名前", () => jg("Bash", `${H}/work`, { command: "ls ~/.config/infisicalé" })],
    ["tool_name が無ければパスだけ見る (cwd は見ない)", () => ({ cwd: `${H}/.config/infisical`, tool_input: {} })],
    ["Bash の command が null", () => ({ tool_name: "Bash", tool_input: { command: null } })],
    ["tool_input が null", () => ({ tool_name: "Read", tool_input: null })],
    ["file_path が空文字なら次の key を見る", () => ({ tool_name: "Read", cwd: "/", tool_input: { file_path: "", path: "/tmp/a" } })],
  ] as const) {
    test(label, async () => expectPassed(await hook(mk())));
  }
});

describe("block-infisical-read: 壊れた入力", () => {
  for (const [label, input, stderr] of [
    ["JSON でない", "not json", PARSE_DENIAL],
    ["JSON が配列", "[1]", PARSE_DENIAL],
    ["空の stdin", "", PARSE_DENIAL],
    ["tool_input が配列", '{"tool_input":[1]}', judge("ValueError")],
    ["cwd が文字列でない", '{"tool_name":"Read","cwd":1,"tool_input":{"file_path":"/tmp/a"}}', judge("ValueError")],
    ["Bash の command が文字列でない", '{"tool_name":"Bash","tool_input":{"command":["cat"]}}', judge("ValueError")],
    ["cwd が偽の値 (0)", '{"tool_name":"Read","cwd":0,"tool_input":{"file_path":"/tmp/a"}}', judge("ValueError")],
    ["Bash の command が偽の値 ([])", '{"tool_name":"Bash","cwd":"/tmp","tool_input":{"command":[]}}', judge("ValueError")],
    ["tool_input が空の配列", '{"tool_name":"Read","tool_input":[]}', judge("ValueError")],
    ["file_path が文字列でない", '{"tool_name":"Read","cwd":"/","tool_input":{"file_path":["a"]}}', judge("ValueError")],
    ["パスに NUL", '{"tool_name":"Read","cwd":"/","tool_input":{"file_path":"a\\u0000b"}}', judge("ValueError")],
    ["パスに片割れの surrogate (UTF-8 に書けない)", '{"tool_name":"Read","cwd":"/","tool_input":{"file_path":"/x\\ud800"}}', judge("UnicodeEncodeError")],
  ] as const) {
    test(label, async () => expectDenied(await hook(input), stderr));
  }
});

describe("block-infisical-read: settings.json の登録と hook-run 越し", () => {
  type Group = { matcher?: string; hooks: Array<{ command?: string; onFailure?: string }> };
  const pre = (JSON.parse(readFileSync(join(REPO, "settings.json"), "utf8")) as { hooks: { PreToolUse: Group[] } }).hooks.PreToolUse;
  const entries = (matcher: string) => pre.filter((g) => g.matcher === matcher).flatMap((g) => g.hooks.filter((h) => (h.command ?? "").includes("block-infisical-read")));

  test("Read など 6 道具の登録は onFailure: block 付き、Bash の登録は onFailure 無し", () => {
    expect(entries("Read|Edit|Write|NotebookEdit|Grep|Glob").filter((h) => h.onFailure === "block").length).toBe(1);
    expect(entries("Bash").filter((h) => h.onFailure === undefined).length).toBe(1);
  });

  // settings.json は hook を hook-run で包む。包んでも exit code と理由が Claude Code に届くこと
  const inner = IMPL === "shell" ? "~/.claude/hook-scripts/block-infisical-read.py" : `${runtimeCommand().map(shq).join(" ")} hook ${NAME}`;
  const viaHookRun = (stdin: object) => {
    sb.stub("curl");
    return run(sb, hookCommand(sb, "hook-run", inner), {
      stdin,
      env: { CLAUDE_HOOKS_VECTOR_URL: "http://127.0.0.1:9", CLAUDE_HOOKS_VECTOR_TOKEN: "" },
    });
  };
  test("hook-run 越しでも exit 2 と理由が届く / 通すものは exit 0", async () => {
    expectDenied(await viaHookRun(j("Read", "file_path", `${H}/.config/infisical/identity.env`)));
    expectPassed(await viaHookRun(j("Read", "file_path", `${H}/work/a.txt`)));
  });
  test("Bash の登録も hook-run 越しで拒否が届く / 通すものは exit 0", async () => {
    expectDenied(await viaHookRun(jg("Bash", `${H}/work`, { command: "cat ~/.config/infisical/identity.env" })));
    expectPassed(await viaHookRun(jg("Bash", `${H}/work`, { command: "ls" })));
  });
});
