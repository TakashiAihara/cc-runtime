// herdr-stopped-token.sh: session の印 (meta / done marker) と statusline の 5 枠から sidebar の $flags と st を決め、
// pane ごとのロックの中で herdr に送る。送った元の値は /tmp の差分キャッシュに残し、--if-changed (statusline) はそれと比べる
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BLANK,
  BLANK5,
  cacheText,
  flagsArgv,
  herdrDone,
  newPaneId,
  readIfExists,
  registerPaneFiles,
  sessionFiles,
  setArchived,
  setMeta,
  stubHerdr,
} from "../../lib/herdr-helpers.ts";
import { newSessionId } from "../../lib/payload.ts";
import { pathWithout, waitFor } from "../../lib/proc-helpers.ts";
import { type RunOptions, run } from "../../lib/run.ts";
import { Sandbox, shq } from "../../lib/sandbox.ts";
import { hookCommand, shellOnly } from "../../lib/targets.ts";

let sb: Sandbox;
let sid: string;
let pane: string;
let files: ReturnType<typeof registerPaneFiles>;

beforeEach(() => {
  sb = new Sandbox();
  sid = newSessionId();
  pane = newPaneId();
  files = registerPaneFiles(sb, sid, pane);
  stubHerdr(sb);
});
afterEach(() => sb.dispose());

const S5 = "📡📌📕👀🔗";
const S5B = "📡📌📕🟢🔌";

const send = (args: string[] = [sid], opts: RunOptions = {}) =>
  run(sb, hookCommand(sb, "herdr-stopped-token", ...args), {
    ...opts,
    env: { HERDR_PANE_ID: pane, CLAUDE_CODE_ENTRYPOINT: "cli", ...opts.env },
  });
const argvs = () => sb.calls("herdr").map((c) => c.argv);
const cache = () => readIfExists(files.cache);
const setSlots = (s: string) => writeFileSync(files.slots, s);
const setCache = (s: string) => writeFileSync(files.cache, s);
// timeout(1) も flock(1) も無い macOS の素の環境。perl の flock / alarm で同じことをする。
// この代わりの経路は shell 実装の作りなので、これを使うテストは shellOnly で書く
const perlOnly = () => pathWithout(sb, ["timeout", "flock"]);
/** 既定の PATH (外から見える約束) と、timeout / flock の無い PATH (shell 実装の代わりの経路) */
const PATHS = [
  ["既定の PATH", test, () => sb.env.PATH],
  ["timeout / flock の無い PATH", shellOnly, perlOnly],
] as const;

describe("状態の表", () => {
  // [meta (null = 無い), archived, 活動の印, スコープの枠, st]
  // 活動は meta だけで決まり、archived はスコープの枠だけを変える。st は done で reported / external / ❔ のときだけ 7 に沈める
  const rows: Array<[string | null, boolean, string, string, number]> = [
    [null, false, "❔", BLANK, 3],
    [null, true, "❔", "🏁", 7],
    ["working", false, "🏃", BLANK, 6],
    ["working", true, "🏃", "🏁", 6],
    ["external", false, "✋", BLANK, 5],
    ["external", true, "✋", "🏁", 7],
    ["user", false, "🤔", BLANK, 1],
    ["user", true, "🤔", "🏁", 1],
    ["unexpected", false, "🚨", BLANK, 2],
    ["unexpected", true, "🚨", "🏁", 2],
    ["unknown", false, "❔", BLANK, 3],
    ["unknown", true, "❔", "🏁", 7],
    ["reported", false, "📭", BLANK, 4],
    ["reported", true, "📭", "🏁", 7],
    ["bogus", false, "❔", BLANK, 3],
    ["bogus", true, "❔", "🏁", 7],
  ];
  test.each(rows)("meta=%p archived=%p は %s を送り、キャッシュには meta の文字列を書く", async (meta, arc, icon, scope, st) => {
    setMeta(sb, sid, meta);
    setArchived(sb, sid, arc);
    const r = await send();
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
    expect(argvs()).toEqual([flagsArgv(pane, icon, st, { scope })]);
    // 比べ手 (statusline) が対応表を持たずに済むよう、印ではなく元の値を書く
    expect(cache()).toBe(cacheText(meta ?? "", arc));
  });

  test.each([false, true])("0 バイトの meta ファイルは meta 無しと同じ (archived=%p)", async (arc) => {
    setMeta(sb, sid, "", false);
    setArchived(sb, sid, arc);
    await send();
    expect(argvs()).toEqual([flagsArgv(pane, "❔", arc ? 7 : 3, { scope: arc ? "🏁" : BLANK })]);
    expect(cache()).toBe(cacheText("", arc));
  });

  test("archived が同じ名前のディレクトリなら done marker と見ない", async () => {
    setMeta(sb, sid, "external");
    mkdirSync(sessionFiles(sb, sid).archived, { recursive: true });
    await send();
    expect(argvs()).toEqual([flagsArgv(pane, "✋", 5)]);
    expect(cache()).toBe(cacheText("external", false));
    rmdirSync(sessionFiles(sb, sid).archived);
  });

  test("2 つ目の引数に印を渡されても使わず、meta から決める", async () => {
    await send([sid, "✋"]);
    expect(argvs()).toEqual([flagsArgv(pane, "❔", 3)]);
  });

  test("空きは U+2800 をスコープと 5 枠ぶん (計 12 文字)", async () => {
    await send();
    const token = argvs()[0]?.[6] ?? "";
    expect(token).toBe(`flags=❔${"\u2800".repeat(12)}`);
  });
});

describe("送らない場合", () => {
  test("HERDR_PANE_ID が無ければ送らない", async () => {
    setMeta(sb, sid, "external");
    const r = await send([sid], { env: { HERDR_PANE_ID: undefined } });
    expect(r.exitCode).toBe(0);
    expect(argvs()).toEqual([]);
  });

  test("session id が無ければ送らない", async () => {
    setMeta(sb, sid, "external");
    const r = await send([""]);
    expect(r.exitCode).toBe(0);
    expect(argvs()).toEqual([]);
  });

  test("引数が無ければ送らない", async () => {
    const r = await send([]);
    expect(r.exitCode).toBe(0);
    expect(argvs()).toEqual([]);
  });

  // HERDR_PANE_ID を継いだ claude -p の子が親の印を上書きしないように
  test.each(["sdk-cli", ""])("対話でない entrypoint (%p) は送らない", async (ep) => {
    setMeta(sb, sid, "external");
    await send([sid], { env: { CLAUDE_CODE_ENTRYPOINT: ep } });
    expect(argvs()).toEqual([]);
  });

  // Devin は slug の session id で Claude の hooks を走らせる。送ると devin-herdr の報告を上書きする
  test.each(["dedicated-mascara", "test"])("uuid でない session id (%p) では送らない", async (id) => {
    const r = await send([id]);
    expect(r.exitCode).toBe(0);
    expect(argvs()).toEqual([]);
  });

  test("herdr が失敗した値はキャッシュに書かない", async () => {
    setMeta(sb, sid, "external");
    const r = await send([sid], { env: { FAKE_HERDR_FAIL: "1" } });
    expect(r.exitCode).toBe(0);
    expect(argvs()).toHaveLength(1);
    expect(existsSync(files.cache)).toBe(false);
  });
});

describe("5 枠", () => {
  test.each([
    ["external", "✋", 5],
    ["user", "🤔", 1],
    ["unexpected", "🚨", 2],
    ["working", "🏃", 6],
    [null, "❔", 3],
  ] as const)("meta=%p と statusline の 5 枠を区切りなしで 1 token に繋ぐ", async (meta, icon, st) => {
    setMeta(sb, sid, meta);
    setSlots(S5);
    await send();
    expect(argvs()).toEqual([flagsArgv(pane, icon, st, { slots: S5 })]);
    expect(cache()).toBe(cacheText(meta ?? "", false, S5));
  });

  test("archived のときも 5 枠は活動とスコープの後ろに繋ぐ", async () => {
    setMeta(sb, sid, "external");
    setArchived(sb, sid, true);
    setSlots(S5);
    await send();
    expect(argvs()).toEqual([flagsArgv(pane, "✋", 7, { scope: "🏁", slots: S5 })]);
    expect(cache()).toBe(cacheText("external", true, S5));
  });

  test("5 枠のファイルが空なら空きで埋める (枠が空くと後ろの列がずれる)", async () => {
    setMeta(sb, sid, "external");
    setSlots("");
    await send();
    expect(argvs()).toEqual([flagsArgv(pane, "✋", 5, { slots: BLANK5 })]);
  });

  test("pane id の英数字以外は /tmp の名前で _ になる (statusline と同じ置き場を読む)", async () => {
    // newPaneId は ":" を含む。置き場の名前は paneFiles が _ に変えたもの
    expect(pane).toContain(":");
    setSlots(S5);
    await send();
    expect(argvs()[0]?.[6]).toBe(`flags=❔${BLANK}${S5}`);
    expect(existsSync(files.cache)).toBe(true);
  });
});

describe("--if-changed (statusline の描画から呼ぶ)", () => {
  const ic = () => send([sid, "--if-changed"]);

  test("キャッシュが無ければ送る", async () => {
    setMeta(sb, sid, "external");
    await ic();
    expect(argvs()).toEqual([flagsArgv(pane, "✋", 5)]);
  });

  test("meta 無しでもキャッシュが無ければ ❔ を送る (先頭の枠を空けない)", async () => {
    await ic();
    expect(argvs()).toEqual([flagsArgv(pane, "❔", 3)]);
    expect(cache()).toBe(cacheText("", false));
  });

  test("キャッシュと meta が違えば送る", async () => {
    setMeta(sb, sid, "external");
    setCache(cacheText("", false));
    await ic();
    expect(argvs()).toEqual([flagsArgv(pane, "✋", 5)]);
    expect(cache()).toBe(cacheText("external", false));
  });

  test("meta・archived・5 枠がキャッシュと同じなら送らない", async () => {
    setMeta(sb, sid, "external");
    setCache(cacheText("external", false));
    await ic();
    expect(argvs()).toEqual([]);
  });

  test("meta 無しでキャッシュも meta 無しなら送らない", async () => {
    setCache(cacheText("", false));
    await ic();
    expect(argvs()).toEqual([]);
  });

  test("5 枠だけ変わっても送る", async () => {
    setMeta(sb, sid, "external");
    setSlots(S5B);
    setCache(cacheText("external", false, S5));
    await ic();
    expect(argvs()).toEqual([flagsArgv(pane, "✋", 5, { slots: S5B })]);
    expect(cache()).toBe(cacheText("external", false, S5B));
  });

  test("meta だけ変わっても送る", async () => {
    setMeta(sb, sid, "user");
    setSlots(S5);
    setCache(cacheText("external", false, S5));
    await ic();
    expect(argvs()).toEqual([flagsArgv(pane, "🤔", 1, { slots: S5 })]);
  });

  test("done marker が付けば送り直す", async () => {
    setMeta(sb, sid, "external");
    setSlots(S5);
    setArchived(sb, sid, true);
    setCache(cacheText("external", false, S5));
    await ic();
    expect(argvs()).toEqual([flagsArgv(pane, "✋", 7, { scope: "🏁", slots: S5 })]);
    expect(cache()).toBe(cacheText("external", true, S5));
  });

  test("done marker が外れれば送り直す", async () => {
    setMeta(sb, sid, "external");
    setSlots(S5);
    setCache(cacheText("external", true, S5));
    await ic();
    expect(argvs()).toEqual([flagsArgv(pane, "✋", 5, { slots: S5 })]);
    expect(cache()).toBe(cacheText("external", false, S5));
  });

  // 形式の印が違うキャッシュは入力が同じでも 1 回送り直す。送らないと前の形式の $flags が sidebar に残る
  test.each([
    ["印だけの旧形式", () => "✋"],
    ["meta と枠の 2 行", () => `external\n${S5}`],
    ["形式の印の無い 3 行", () => `external\n0\n${S5}`],
    ["flags-v2", () => `flags-v2\nexternal\n0\n${S5}`],
  ])("%s のキャッシュは 1 回送り直して今の形式にし、次からは送らない", async (_label, old) => {
    setMeta(sb, sid, "external");
    setSlots(S5);
    setCache(old());
    await ic();
    expect(argvs()).toEqual([flagsArgv(pane, "✋", 5, { slots: S5 })]);
    expect(cache()).toBe(cacheText("external", false, S5));
    await ic();
    expect(argvs()).toHaveLength(1);
  });

  test("引数なし (hook から) はキャッシュと同じでも送る", async () => {
    setMeta(sb, sid, "external");
    setCache(cacheText("external", false));
    await send();
    expect(argvs()).toEqual([flagsArgv(pane, "✋", 5)]);
  });
});

describe("並走 (hook と statusline の描画が重なる)", () => {
  // A が古い値を読んで送っている間に B が来て、その間に meta が変わる。B は変わった後の値を最後に送らないといけない。
  // 順序は時間ではなく印で揃える: A の herdr は herdr.gated を置いて herdr.release まで止まる (A はその間ロックを持つ)
  const gated = () => join(sb.callsDir, "herdr.gated");
  const release = () => writeFileSync(join(sb.callsDir, "herdr.release"), "");
  /** FAKE_HERDR_GATE=1 の呼び出しだけ止まる herdr。止まる長さは呼び手の上限 (2 秒) の内に収める */
  const stubHerdrGated = () =>
    sb.stub("herdr", {
      body: [
        'if [ -n "${FAKE_HERDR_GATE:-}" ]; then',
        `  : > ${shq(gated())}`,
        `  i=0; while [ ! -e ${shq(join(sb.callsDir, "herdr.release"))} ] && [ "$i" -lt 200 ]; do sleep 0.05; i=$((i + 1)); done`,
        "fi",
        'echo done >> "$SPEC_CALLS/herdr.done"',
        "exit 0",
      ].join("\n"),
    });
  /**
   * A を herdr の中で止め、B を起こし、change() してから A を離す。
   * B が A のロックを待たずに herdr まで進む壊れ方は、離す前に B の呼び出しが記録されることで見える。
   * 正しい実装では B はロックの外で待つので、ここは 300ms 待って先へ進むだけで、待ちの長さは結果を変えない
   */
  const overlap = async (path: string | undefined, bArgs: string[], change: () => void) => {
    stubHerdrGated();
    const a = send([sid], { env: { PATH: path, FAKE_HERDR_GATE: "1" } });
    let b: ReturnType<typeof send> | undefined;
    try {
      // A はロックを持ち、meta を読み終えて herdr の中に居る
      expect(await waitFor(() => existsSync(gated()), 5000)).toBe(true);
      b = send(bArgs, { env: { PATH: path } });
      await waitFor(() => argvs().length >= 2, 300);
      change();
    } finally {
      release();
    }
    await Promise.all([a, b]);
  };

  for (const [label, t, pathOf] of PATHS) {
    t(`${label}: 最新の meta が最後に残る`, async () => {
      setMeta(sb, sid, "external");
      await overlap(pathOf(), [sid], () => setMeta(sb, sid, null));
      expect(argvs()).toEqual([flagsArgv(pane, "✋", 5), flagsArgv(pane, "❔", 3)]);
      expect(cache()).toBe(cacheText("", false));
    });

    t(`${label}: meta と 5 枠が両方変わっても、最新の両方が最後に残る`, async () => {
      setMeta(sb, sid, "external");
      setSlots(S5);
      await overlap(pathOf(), [sid, "--if-changed"], () => {
        setMeta(sb, sid, "user");
        setSlots(S5B);
      });
      expect(argvs()).toEqual([flagsArgv(pane, "✋", 5, { slots: S5 }), flagsArgv(pane, "🤔", 1, { slots: S5B })]);
      expect(cache()).toBe(cacheText("user", false, S5B));
    });

    t(`${label}: --if-changed は待っている間に同じ値が送られたら送らない`, async () => {
      setMeta(sb, sid, "external");
      await overlap(pathOf(), [sid, "--if-changed"], () => {});
      expect(argvs()).toEqual([flagsArgv(pane, "✋", 5)]);
      expect(cache()).toBe(cacheText("external", false));
    });
  }
});

describe("ロックと上限", () => {
  // ロックファイルの置き場 (<キャッシュ>.lock) は shell 実装の作り
  shellOnly("前のロックファイルが残っていても、持ち主が居なければ送れる", async () => {
    setMeta(sb, sid, "external");
    writeFileSync(files.lock, "");
    await send();
    await send([sid], { env: { PATH: perlOnly() } });
    expect(argvs()).toHaveLength(2);
  });

  // ロックの置き場 (<キャッシュ>.lock の flock(2)) に頼るテスト。shell 実装の作りなので、使うテストは shellOnly で書く
  const holdLock = async (): Promise<Bun.Subprocess> => {
    const held = sb.path("held");
    const p = Bun.spawn(
      [
        "perl",
        "-MFcntl=:flock",
        "-e",
        'open(F, ">>", $ARGV[0]) or die; flock(F, LOCK_EX) or die; open(H, ">", $ARGV[1]) or die; close(H); sleep 30',
        files.lock,
        held,
      ],
      { env: sb.env, stdout: "ignore", stderr: "ignore" },
    );
    if (!(await waitFor(() => existsSync(held), 3000))) {
      p.kill("SIGKILL");
      await p.exited;
      throw new Error("lock holder did not take the lock");
    }
    return p;
  };
  /** 持ち主を必ず止めて (テストが落ちても sleep 30 の perl を残さない) 終わるのを待つ */
  const releaseLock = async (holder: Bun.Subprocess) => {
    holder.kill("SIGKILL");
    await holder.exited;
  };

  for (const [label, , pathOf] of PATHS) {
    shellOnly(`${label}: 生きている持ち主のロックには 3 秒ほど待って譲り、送らず黙って抜ける`, async () => {
      setMeta(sb, sid, "external");
      const holder = await holdLock();
      try {
        const r = await send([sid], { env: { PATH: pathOf() } });
        expect(r.exitCode).toBe(0);
        expect(r.stderr).toBe("");
        expect(argvs()).toEqual([]);
        expect(r.durationMs).toBeGreaterThanOrEqual(2500);
        expect(r.durationMs).toBeLessThanOrEqual(4500);
      } finally {
        await releaseLock(holder);
      }
    });
  }

  shellOnly("持ち主が離せばその場で取って送る", async () => {
    setMeta(sb, sid, "external");
    const holder = await holdLock();
    const timer = setTimeout(() => holder.kill("SIGKILL"), 500);
    try {
      const r = await send();
      await holder.exited;
      expect(argvs()).toEqual([flagsArgv(pane, "✋", 5)]);
      expect(r.durationMs).toBeLessThan(2500);
    } finally {
      clearTimeout(timer);
      await releaseLock(holder);
    }
  });

  // 待ちの上限が送信まで残ると、3 秒を越える送信が途中で殺される
  shellOnly("timeout / flock の無い PATH: 待った後に取れた送信は、3 秒を越えても最後まで走る", async () => {
    setMeta(sb, sid, "external");
    const holder = await holdLock();
    const timer = setTimeout(() => holder.kill("SIGKILL"), 2300);
    try {
      await send([sid], { env: { PATH: perlOnly(), FAKE_HERDR_SLOW_FIRST: "1" } });
      await holder.exited;
      expect(herdrDone(sb)).toBe(1);
      expect(cache()).toBe(cacheText("external", false));
    } finally {
      clearTimeout(timer);
      await releaseLock(holder);
    }
  });

  test("herdr が固まっても 2 秒ほどで切り、キャッシュは書かない", async () => {
    setMeta(sb, sid, "external");
    const r = await send([sid], { env: { FAKE_HERDR_HANG: "1" } });
    expect(r.exitCode).toBe(0);
    expect(r.durationMs).toBeGreaterThanOrEqual(1800);
    expect(r.durationMs).toBeLessThanOrEqual(3500);
    expect(existsSync(files.cache)).toBe(false);
  });

  for (const [label, t, pathOf] of PATHS) {
    t(`${label}: TERM を無視して固まる herdr も上限内で止め、ロックを離す`, async () => {
      const path = pathOf();
      setMeta(sb, sid, "external");
      const r = await send([sid], { env: { PATH: path, FAKE_HERDR_HANG: "term" } });
      expect(r.durationMs).toBeGreaterThanOrEqual(1800);
      expect(r.durationMs).toBeLessThanOrEqual(4500);
      expect(existsSync(files.cache)).toBe(false);
      // 離したことは、次の送信が待たずに通ることで見る
      const r2 = await send([sid], { env: { PATH: path } });
      expect(r2.durationMs).toBeLessThan(1500);
      expect(argvs().at(-1)).toEqual(flagsArgv(pane, "✋", 5));
      expect(cache()).toBe(cacheText("external", false));
    });
  }
});
