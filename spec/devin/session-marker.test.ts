// devin-session-marker: hook payload の session_id を XDG_STATE_HOME/devin/session-id/ に、
// 一番近い祖先の devin の pid marker (pid-<pid>-<starttime>) と、herdr の中なら pane marker (pane-<HERDR_PANE_ID>) として書く。
// devin の外で herdr も無ければ何も書かない。`--read` は自分の祖先の devin の pid marker を読む (無ければ exit 1)。
// `SessionEnd` 引数では marker を書かず、終わった Devin session の scratchpad (<root>/<enc-cwd>/<slug>/) を消す。
// pid marker の節は Linux だけ (偽 devin は shebang の script 名が comm になる Linux の挙動に頼る)
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chownSync, existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type RunOptions, run } from "../lib/run.ts";
import { Sandbox } from "../lib/sandbox.ts";
import { bunOnly, devinHookCommand } from "../lib/targets.ts";
import { tmpRoot } from "../../src/agents/devin/hooks/session-marker.ts";
import { fakeDevin, HAS_PROC, hookFn, insideRealDevin, markers } from "./lib/session-marker-helpers.ts";

let sb: Sandbox;
let MD: string;
let WORK: string;
let SROOT: string;
beforeEach(() => {
  sb = new Sandbox();
  MD = sb.path("state", "devin", "session-id");
  WORK = sb.path("work");
  // scratchpad の root は必ず箱の中に向ける。本物の /tmp/claude-<uid> に向けたまま消す処理を壊すと、
  // 全 session の dir を消す (2026-11-15 に実際に起きた)
  SROOT = sb.path("tmproot");
  mkdirSync(WORK, { recursive: true });
  mkdirSync(SROOT, { recursive: true });
});
afterEach(() => sb.dispose());

// 本物の devin の中で流すと、devin の外を前提にしたテストに祖先の devin の pid marker が混ざる。そのテストは飛ばす。
// /proc が無いと祖先を判定できないので、同じテストを飛ばす
const outside = test.skipIf(insideRealDevin());
const linuxOnly = test.skipIf(!HAS_PROC);

const baseEnv = (): Record<string, string> => ({
  XDG_STATE_HOME: sb.path("state"),
  DEVIN_SESSION_MARKER_TMP_ROOT: SROOT,
});
/** hook を cwd=work で叩く。既定は herdr の中 (HERDR_PANE_ID=w1:p1) */
const mark = (stdin: string | object, opts: RunOptions = {}) =>
  run(sb, devinHookCommand("session-marker"), {
    stdin,
    cwd: WORK,
    ...opts,
    env: { ...baseEnv(), HERDR_PANE_ID: "w1:p1", ...opts.env },
  });
/** SessionEnd 引数付きで叩く (herdr の外)。event は既定で SessionEnd。root の上書きが空なら叩かない (本物の /tmp/claude-<uid> に向く) */
const end = (sid: string, opts: { event?: string; env?: Record<string, string> } = {}) => {
  const env: Record<string, string> = { ...baseEnv(), ...opts.env };
  if (!env.DEVIN_SESSION_MARKER_TMP_ROOT) throw new Error("DEVIN_SESSION_MARKER_TMP_ROOT が空のまま SessionEnd を叩かない");
  return run(sb, devinHookCommand("session-marker", "SessionEnd"), {
    stdin: { hook_event_name: opts.event ?? "SessionEnd", session_id: sid },
    cwd: WORK,
    env,
  });
};
const pane = () => readFileSync(join(MD, "pane-w1_p1"), "utf8");
/** pid marker 以外の marker (本物の devin の中で流しても混ざらない分) */
const nonPid = () => markers(MD).filter((n) => !n.startsWith("pid-"));

describe("pane marker", () => {
  test("session_id と HERDR_PANE_ID があれば pane marker だけを書く (pane id の : は _ にする)", async () => {
    const r = await mark({ session_id: "sid-A", hook_event_name: "UserPromptSubmit" });
    expect(r.exitCode).toBe(0);
    expect(r.stdout + r.stderr).toBe("");
    expect(pane()).toBe("sid-A\n");
    // cwd で引く marker (cwd-<hash>) は同じ dir の並行 session で後勝ちになるので持たない。書きかけの .tmp も残さない
    expect(nonPid()).toEqual(["pane-w1_p1"]);
  });

  outside("devin の外で HERDR_PANE_ID も無ければ marker を書かない", async () => {
    const r = await mark({ session_id: "sid-B" }, { env: { HERDR_PANE_ID: "" } });
    expect(r.exitCode).toBe(0);
    expect(markers(MD)).toEqual([]);
  });

  test.each([
    ["session_id 無し", "{}"],
    ["壊れた payload", "not json{{{"],
    ["object でない payload", "[]"],
    ["空の session_id", '{"session_id":""}'],
  ])("%s なら何も書かず exit 0", async (_name, stdin) => {
    const r = await mark(stdin);
    expect(r.exitCode).toBe(0);
    expect(nonPid()).toEqual([]);
  });

  test("pane id の / 空白 : 日本語は _ にし、英数字と _ . - は残す", async () => {
    const r = await mark({ session_id: "sid-Z" }, { env: { HERDR_PANE_ID: "w1/p 2.a-b_C:日本" } });
    expect(r.exitCode).toBe(0);
    expect(nonPid()).toEqual(["pane-w1_p_2.a-b_C___"]);
  });

  // 絵文字 1 字に付く _ の数は実装で違う (Bun 版は UTF-16 の単位ごと、Python 版は code point ごと) ので、数は見ない
  test("pane id の絵文字は _ にする", async () => {
    const r = await mark({ session_id: "sid-Z" }, { env: { HERDR_PANE_ID: "a😀b" } });
    expect(r.exitCode).toBe(0);
    expect(nonPid()).toEqual([expect.stringMatching(/^pane-a_+b$/)]);
  });

  test("後の event で上書きする (resume / 別 session で同じ pane に来る)", async () => {
    await mark({ session_id: "sid-C" });
    await mark({ session_id: "sid-D" });
    expect(pane()).toBe("sid-D\n");
  });
});

describe("SessionEnd: 終わった Devin session の scratchpad を消す", () => {
  const ENC = "-devin-marker-test";
  const SLUG = "testend-abc";
  const OTHER = "testkeep-def";
  const scratch = (...p: string[]) => join(SROOT, ...p, "scratchpad");
  const mk = (p: string) => mkdirSync(p, { recursive: true });

  test("SessionEnd 以外の event に繋がれても消さず exit 0", async () => {
    mk(scratch(ENC, SLUG));
    const r = await end(SLUG, { event: "Stop" });
    expect(r.exitCode).toBe(0);
    expect(existsSync(scratch(ENC, SLUG))).toBe(true);
  });

  test("終わった session の dir を cwd 違いの分も含めて消し、他の session の dir は残す", async () => {
    mk(scratch(ENC, SLUG));
    mk(scratch(`${ENC}-moved`, SLUG));
    mk(scratch(ENC, OTHER));
    const r = await end(SLUG);
    expect(r.exitCode).toBe(0);
    expect(r.stdout + r.stderr).toBe("");
    expect(existsSync(join(SROOT, ENC, SLUG))).toBe(false);
    expect(existsSync(join(SROOT, `${ENC}-moved`, SLUG))).toBe(false);
    expect(existsSync(scratch(ENC, OTHER))).toBe(true);
    // 親の enc-cwd の dir は消さない
    expect(existsSync(join(SROOT, ENC))).toBe(true);
  });

  // Devin の id は形容詞-名詞の slug。uuid (Claude の session) や * / 絶対パスは触らない
  test.each([
    ["slug でない id (Claude の uuid)", "11111111-2222-3333-4444-555555555555"],
    ["* の id", "*"],
    ["大文字を含む id", "Testend-abc"],
    ["1 語だけの id", "testend"],
  ])("%s は消さない", async (_name, sid) => {
    mk(scratch(ENC, OTHER));
    mk(scratch(ENC, sid === "*" ? OTHER : sid));
    const r = await end(sid);
    expect(r.exitCode).toBe(0);
    expect(existsSync(scratch(ENC, OTHER))).toBe(true);
    if (sid !== "*") expect(existsSync(scratch(ENC, sid))).toBe(true);
  });

  test("symlink の先は消さない", async () => {
    const linked = "testlink-ghi";
    mk(sb.path("linktarget", "keep"));
    mk(join(SROOT, ENC));
    symlinkSync(sb.path("linktarget"), join(SROOT, ENC, linked));
    const r = await end(linked);
    expect(r.exitCode).toBe(0);
    expect(existsSync(sb.path("linktarget", "keep"))).toBe(true);
    // rmSync は symlink を辿らずに消すので、先が残るだけでは末尾の symlink の検査を押さえない。symlink 自体が残ることを見る
    expect(lstatSync(join(SROOT, ENC, linked)).isSymbolicLink()).toBe(true);
  });

  test("途中の階層 (enc-cwd) が symlink なら root の外は消さない", async () => {
    const linked = "testlink-ghi";
    mk(sb.path("outside", linked, "keep"));
    symlinkSync(sb.path("outside"), join(SROOT, "-linked-cwd"));
    const r = await end(linked);
    expect(r.exitCode).toBe(0);
    expect(existsSync(sb.path("outside", linked, "keep"))).toBe(true);
  });

  // ../ を含む id は id の形の検査で止まる。後ろの「列挙した名前と完全一致するものだけ消す」守りに届くのは、形の検査が壊れたときだけ
  test("../ で root の外を指す id は何も消さない", async () => {
    // 形の検査が壊れたときに列挙の守りまで届くよう、root の下に enc-cwd の dir を置く
    mk(scratch(ENC, OTHER));
    mk(sb.path("reltarget", "keep"));
    const sid = "../../reltarget";
    expect(join(SROOT, ENC, sid)).toBe(sb.path("reltarget"));
    const r = await end(sid);
    expect(r.exitCode).toBe(0);
    expect(existsSync(sb.path("reltarget", "keep"))).toBe(true);
    expect(existsSync(scratch(ENC, OTHER))).toBe(true);
  });

  test(". で始まる名前の dir は飛ばし、他は消す", async () => {
    mk(scratch(".hidden", SLUG));
    mk(scratch(ENC, SLUG));
    const r = await end(SLUG);
    expect(r.exitCode).toBe(0);
    expect(existsSync(scratch(".hidden", SLUG))).toBe(true);
    expect(existsSync(join(SROOT, ENC, SLUG))).toBe(false);
  });

  // 他人の持ち物の dir は chown で作る。chown できるのは root だけなので、root でない実行では飛ばす
  test.skipIf(process.getuid?.() !== 0)("root の dir が自分の持ち物でなければ何も消さない", async () => {
    mk(scratch(ENC, SLUG));
    chownSync(SROOT, 65534, 65534);
    const r = await end(SLUG);
    expect(r.exitCode).toBe(0);
    expect(existsSync(scratch(ENC, SLUG))).toBe(true);
    // 対照: 持ち主を戻せば同じ配置は消える
    chownSync(SROOT, 0, 0);
    await end(SLUG);
    expect(existsSync(scratch(ENC, SLUG))).toBe(false);
  });

  test("end() は root の上書きが空なら投げる", () => {
    // slug でない id を使う。守りが外れて hook が走っても、何も消さない
    expect(() => end("x", { env: { DEVIN_SESSION_MARKER_TMP_ROOT: "" } })).toThrow("が空のまま");
  });

  test.each([
    ["root 自体が symlink", ""],
    ["末尾に / を付けた symlink の root", "/"],
  ])("%s なら何も消さず exit 0", async (_name, suffix) => {
    const linked = "testlink-ghi";
    mk(sb.path("realroot", "-cwd", linked, "keep"));
    symlinkSync(sb.path("realroot"), sb.path("rootlink"));
    const r = await end(linked, { env: { DEVIN_SESSION_MARKER_TMP_ROOT: sb.path("rootlink") + suffix } });
    expect(r.exitCode).toBe(0);
    expect(existsSync(sb.path("realroot", "-cwd", linked, "keep"))).toBe(true);
  });

  // lstat は <symlink>/. を行き先の dir と読む。Python 版は末尾の / を落とすだけなので行き先を消す
  bunOnly("末尾に /. を付けた symlink の root でも何も消さず exit 0", async () => {
    const linked = "testlink-ghi";
    mk(sb.path("realroot", "-cwd", linked, "keep"));
    symlinkSync(sb.path("realroot"), sb.path("rootlink"));
    const r = await end(linked, { env: { DEVIN_SESSION_MARKER_TMP_ROOT: `${sb.path("rootlink")}/.` } });
    expect(r.exitCode).toBe(0);
    expect(existsSync(sb.path("realroot", "-cwd", linked, "keep"))).toBe(true);
  });

  test("root が無くても exit 0", async () => {
    const r = await end(SLUG, { env: { DEVIN_SESSION_MARKER_TMP_ROOT: sb.path("no-such-root") } });
    expect(r.exitCode).toBe(0);
    expect(r.stdout + r.stderr).toBe("");
  });

  test("SessionEnd では marker を書かない (herdr の中でも)", async () => {
    mk(scratch(ENC, OTHER));
    const r = await end(OTHER, { env: { HERDR_PANE_ID: "w1:p1" } });
    expect(r.exitCode).toBe(0);
    expect(nonPid()).toEqual([]);
  });

});

// 既定の root は本物の共有の /tmp/claude-<uid> なので、そこに向けて削除は走らせない。
// root を導く関数だけを確かめる (何も消さない)。削除そのものは上の箱の中の root で確かめる
describe("tmpRoot", () => {
  const rootOf = (override: string) => tmpRoot({ DEVIN_SESSION_MARKER_TMP_ROOT: override }, 1);

  test("上書きが無ければ渡した uid の /tmp/claude-<uid> (scratchpad と同じ)。uid が無ければ root も無い", () => {
    expect(tmpRoot({}, 1234)).toBe("/tmp/claude-1234");
    expect(tmpRoot({ DEVIN_SESSION_MARKER_TMP_ROOT: "" }, 1234)).toBe("/tmp/claude-1234");
    expect(tmpRoot({}, undefined)).toBeUndefined();
  });

  test("上書きの末尾の / は落とし、/ だけなら root にしない。途中の .. は畳まない", () => {
    expect(rootOf("/x/y//")).toBe("/x/y");
    expect(rootOf("///")).toBeUndefined();
    expect(rootOf("/x/link/../y/")).toBe("/x/link/../y");
    expect(rootOf("/tmp/../tmp")).toBe("/tmp/../tmp");
  });

  test.each(["/.", "/..", "//./", "/tmp/..", "/tmp/../", "/x/link/.", "/x/link/./", ".", ".."])(
    "上書き %j は最後の要素が . か .. なので root にしない",
    (override) => {
      expect(rootOf(override)).toBeUndefined();
    },
  );

  test.each(["/x/.hidden", "/x/.a", "/x/y.", "/x/y..", "/x/..."])("上書き %j は . で始まる・終わるだけなので root にする", (override) => {
    expect(rootOf(override)).toBe(override);
  });
});

describe("祖先の devin の pid marker", () => {
  let DEVIN: string;
  beforeEach(() => {
    DEVIN = fakeDevin(sb);
  });
  /** 偽 devin の子の bash で script を走らせる。$MD / $DEVIN が使え、hook は関数 `hook` で呼べる */
  const underDevin = (script: string) =>
    run(sb, [DEVIN, "bash", "-c", hookFn() + script], {
      cwd: WORK,
      env: { ...baseEnv(), MD, DEVIN },
    });
  const pidMarkers = () => markers(MD).filter((n) => /^pid-\d+-\d+$/.test(n));

  linuxOnly("同じ devin の子が書いた id を --read で読み、herdr の外では pane marker を書かず、終わった devin の marker は消す", async () => {
    mkdirSync(MD, { recursive: true });
    writeFileSync(join(MD, "pid-999999-1"), "dead\n");
    const r = await underDevin(`printf '{"session_id":"sid-P"}' | hook; hook --read`);
    expect(r.stdout).toBe("sid-P\n");
    expect(r.exitCode).toBe(0);
    expect(pidMarkers()).toHaveLength(1);
    expect(existsSync(join(MD, "pane-w1_p1"))).toBe(false);
    expect(existsSync(join(MD, "pid-999999-1"))).toBe(false);
  });

  linuxOnly("pid marker の中身は session_id と改行", async () => {
    await underDevin(`printf '{"session_id":"sid-P"}' | hook`);
    const [name] = pidMarkers();
    expect(name).toBeDefined();
    expect(readFileSync(join(MD, name ?? ""), "utf8")).toBe("sid-P\n");
  });

  // pid が再利用されると、同じ pid の別プロセスが前の devin の marker を読んでしまう。starttime で見分ける
  linuxOnly("pid が同じでも starttime の違う marker は読まない (--read は exit 1)", async () => {
    const r = await underDevin(`mkdir -p "$MD"; printf 'stale\\n' > "$MD/pid-$PPID-0"; hook --read; echo "rc=$?"`);
    expect(r.stdout).toBe("rc=1\n");
  });

  linuxOnly("生きた pid でも starttime 違いの marker は次の書き込みで消す", async () => {
    const r = await underDevin(
      `mkdir -p "$MD"; printf 'stale\\n' > "$MD/pid-$PPID-0"; printf '{"session_id":"sid-Q"}' | hook; [ -e "$MD/pid-$PPID-0" ] && echo kept || echo gone`,
    );
    expect(r.stdout).toBe("gone\n");
  });

  linuxOnly("入れ子の devin (devin → devin) は一番近い devin の id、外側は自分の id のまま", async () => {
    const r = await underDevin(`
      printf '{"session_id":"outer"}' | hook
      "$DEVIN" bash -c 'printf "{\\"session_id\\":\\"inner\\"}" | hook; hook --read'
      hook --read
    `);
    expect(r.stdout).toBe("inner\nouter\n");
  });

  linuxOnly("別の devin プロセスの子は他人の pid marker を読まない (--read は exit 1)", async () => {
    await underDevin(`printf '{"session_id":"sid-R"}' | hook`);
    const r = await run(sb, [DEVIN, ...devinHookCommand("session-marker", "--read")], { cwd: WORK, env: baseEnv() });
    expect(r.exitCode).toBe(1);
    expect(r.stdout).toBe("");
  });

  linuxOnly("中身の無い marker は無いのと同じ (--read は何も出さず exit 1)", async () => {
    const r = await underDevin(
      `printf '{"session_id":"sid-E"}' | hook; hook --read; for f in "$MD"/pid-*; do : > "$f"; done; hook --read; echo "rc=$?"`,
    );
    expect(r.stdout).toBe("sid-E\nrc=1\n");
  });

  outside("devin の外の --read は exit 1", async () => {
    await underDevin(`printf '{"session_id":"sid-S"}' | hook`);
    const r = await run(sb, devinHookCommand("session-marker", "--read"), { cwd: WORK, env: baseEnv() });
    expect(r.exitCode).toBe(1);
    expect(r.stdout).toBe("");
  });
});

describe("marker の名前", () => {
  test("pane id の絵文字は _ 1 つにする", async () => {
    const r = await mark({ session_id: "sid-E", hook_event_name: "UserPromptSubmit" }, { env: { HERDR_PANE_ID: "w\u{1F389}:1" } });
    expect(r.exitCode).toBe(0);
    expect(nonPid()).toEqual(["pane-w__1"]);
  });
});
