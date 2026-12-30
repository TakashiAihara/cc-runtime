// guard の glob の上限のうち、外から叩くと判別できない分を関数で確かめる。
// 期限は syscall の合間に見る (readdir の前・dironly の stat の前・realpath の前・照合の前)。外から DEVIN_GUARD_GLOB_MS=0 で
// 叩くと最初の readdir の前で当たり、どの段の確かめが効いたかを分けられないので、時計 (GlobBudget.now) を差し替えて段ごとに切る。
// Bun 版の関数を直に呼ぶので、CC_IMPL=shell (Python 版) では流さない
import { afterEach, beforeEach, describe, expect } from "bun:test";
import { mkdirSync, realpathSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GuardBlock, type GuardCtx } from "../../src/agents/devin/guard/context.ts";
import { checkPaths, checkRemoved } from "../../src/agents/devin/guard/paths.ts";
import { globLimit } from "../../src/agents/devin/hooks/guard.ts";
import { type GlobBudget, GlobBudgetExceeded, listdir } from "../../src/core/py-os.ts";
import { Sandbox } from "../lib/sandbox.ts";
import { bunOnly } from "../lib/targets.ts";

let sb: Sandbox;
beforeEach(() => {
  sb = new Sandbox();
});
afterEach(() => sb.dispose());

/** n 回目の時刻の問い合わせから期限を過ぎた時刻を返す時計。それまでは 0 */
const clockExpiringAt = (n: number) => {
  let calls = 0;
  return () => (++calls >= n ? 10 : 0);
};
const budget = (now: () => number): GlobBudget => ({ entries: 1_000_000, until: 5, now });
const LIMIT = "the guard could not inspect every path within its limit";

describe("listdir: 期限を syscall の前に見る", () => {
  bunOnly("開けない dir でも、readdir の前に期限を見る", () => {
    expect(() => listdir(sb.path("no-such-dir"), false, budget(clockExpiringAt(1)))).toThrow(GlobBudgetExceeded);
  });
  bunOnly("時刻を見るのは readdir の前と後の 2 回", () => {
    const d = sb.path("d");
    mkdirSync(d, { recursive: true });
    for (const f of ["f1", "f2"]) writeFileSync(join(d, f), "");
    let calls = 0;
    listdir(d, false, budget(() => (calls++, 0)));
    expect(calls).toBe(2);
  });
  bunOnly("2 回目の時刻は readdir の後に見る (開けない dir は 1 回で [] を返す)", () => {
    expect(listdir(sb.path("no-such-dir"), false, budget(clockExpiringAt(2)))).toEqual([]);
  });
  bunOnly("readdir の後に期限を過ぎていたら投げる", () => {
    const d = sb.path("d");
    mkdirSync(d, { recursive: true });
    expect(() => listdir(d, false, budget(clockExpiringAt(2)))).toThrow(GlobBudgetExceeded);
  });
  // 時計の 3 回目 (readdir の前と後の次 = 名前の確かめ) で fs を変える。確かめが stat より前なら、stat は変えた後を見る
  bunOnly("dironly の名前ごとの確かめは stat より前", () => {
    const d = sb.path("d");
    mkdirSync(join(d, "sub"), { recursive: true });
    let calls = 0;
    const swapAtThird = () => {
      if (++calls === 3) {
        rmdirSync(join(d, "sub"));
        writeFileSync(join(d, "sub"), "");
      }
      return 0;
    };
    expect(listdir(d, true, budget(swapAtThird))).toEqual([]);
  });
  // readdir の前と後の 2 回の後、名前ごとに 1 回。4 回目で切れるのは、2 件とも期限を見るときだけ (ループの外で 1 度見るのでは
  // 4 回に届かない。stat が投げたら飛ばす形で stat の後に見ると、壊れた symlink の分が数に入らない)
  bunOnly("dironly は名前ごとに期限を見る (stat が投げる名前にも)", () => {
    const d = sb.path("d");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "f"), "");
    symlinkSync(sb.path("no-such-target"), join(d, "broken"));
    expect(() => listdir(d, true, budget(clockExpiringAt(4)))).toThrow(GlobBudgetExceeded);
  });
  bunOnly("期限の内なら dironly で dir だけを返す", () => {
    const d = sb.path("d");
    mkdirSync(join(d, "sub"), { recursive: true });
    writeFileSync(join(d, "f"), "");
    expect(listdir(d, true, budget(() => 0))).toEqual(["sub"]);
  });
});

describe("列挙が済んだ後の段も期限を見る", () => {
  const ctx = (now: () => number): GuardCtx => ({
    env: { HOME: sb.home },
    clone: sb.path("clone"),
    cloneDeny: `${sb.path("clone")}/**`,
    selfDeny: sb.path("self"),
    orig: new Map(),
    realBases: new Map(),
    glob: budget(now),
    globLimit: { names: 1_000_000, ms: 5 },
    expanded: new Map(),
    matchHops: new Map(),
    links: new Map(),

  });
  const reason = (fn: () => void): string | undefined => {
    try {
      fn();
    } catch (e) {
      if (e instanceof GuardBlock) return e.reason;
      throw e;
    }
    return undefined;
  };
  // 長い 1 語の接尾辞ごとの候補は全部が違う無いパスなので、覚えると表がキーの長さの 2 乗で膨らむ。linkHops は .. のあるパスで走る
  bunOnly("linkHops は無い要素を表に覚えない", () => {
    const c = ctx(() => 0);
    checkPaths(c, ["nope/x/../y"], [], "Read", { workdir: sb.path() });
    expect([...c.links.values()]).not.toContain(null);
    expect([...c.links.keys()].filter((k) => k.includes("nope"))).toEqual([]);
  });
  // g/* の列挙は readdir の前と後の 2 回時刻を見る。3 回目は 1 件目の、4 回目は 2 件目の realpath の前。止まった時点で展開をまだ
  // 覚えていなければ realpath の段で止まった (照合の段なら覚えた後)。列挙の時刻の見方が変わったら 4 を数え直す
  bunOnly("realpath の段: 2 件目の前にも期限を見て、覚える前に止める", () => {
    const g = sb.path("g");
    for (const n of ["a", "b"]) mkdirSync(join(g, n), { recursive: true });
    const c = ctx(clockExpiringAt(4));
    const r = reason(() => checkPaths(c, ["g/*"], [], "Read", { workdir: sb.path() }));
    expect({ r: r?.startsWith(LIMIT), remembered: c.expanded.size }).toEqual({ r: true, remembered: 0 });
  });
  // 時計の 3 回目 (列挙の 2 回の次) で symlink の行き先を変える。確かめが realpath より前なら、覚えるのは変えた後の行き先
  bunOnly("realpath の段: 一致ごとの確かめは realpath より前", () => {
    const g = sb.path("g");
    mkdirSync(g, { recursive: true });
    for (const n of ["old", "new"]) writeFileSync(sb.path(n), "");
    symlinkSync(sb.path("old"), join(g, "a"));
    let calls = 0;
    const retargetAtThird = () => {
      if (++calls === 3) {
        rmSync(join(g, "a"));
        symlinkSync(sb.path("new"), join(g, "a"));
      }
      return 0;
    };
    const c = ctx(retargetAtThird);
    checkPaths(c, ["g/*"], [], "Read", { workdir: sb.path() });
    const root = realpathSync(sb.path());
    expect(c.expanded.get(`${root}/g/*`)).toEqual([`${root}/g/*`, `${root}/new`]);
  });
  // glob の無い token は列挙も realpath の時刻も見ないので、最初から期限を過ぎた時計なら照合の段の確かめだけが当たる。
  // realBases は deny / allow の glob を照合すると増えるので、空なら照合より前に止まった
  bunOnly("checkPaths の照合の段: glob の無い token でも、照合の前に期限で止める", () => {
    const c = ctx(() => 10);
    const r = reason(() => checkPaths(c, ["a"], [sb.path("b")], "Read", { workdir: sb.path() }));
    expect({ r: r?.startsWith(LIMIT), compared: c.realBases.size }).toEqual({ r: true, compared: 0 });
  });
  bunOnly("checkRemoved の照合の段: glob の無い token でも、照合の前に期限で止める", () => {
    const c = ctx(() => 10);
    const r = reason(() => checkRemoved(c, ["a"], [sb.path("b")], [`${sb.path()}/**`], { workdir: sb.path() }));
    expect({ r: r?.startsWith(LIMIT), compared: c.realBases.size }).toEqual({ r: true, compared: 0 });
  });
  // 覚えた展開 (2 件) を使うと列挙も realpath も時刻を見ないので、時計を見るのは照合の段だけ。deny に当たるのは 2 件目だけ
  const remembered = (now: () => number) => {
    const c = ctx(now);
    const root = realpathSync(sb.path());
    c.expanded.set(`${root}/g/*`, [`${root}/g/*`, `${root}/g/a`]);
    return { c, root };
  };
  bunOnly("checkPaths の照合の段: 当たる 2 件目も、期限を過ぎていたら deny より先に期限で止める", () => {
    const run = (now: () => number) => {
      const { c, root } = remembered(now);
      return reason(() => checkPaths(c, ["g/*"], [`${root}/g/a`], "Read", { workdir: sb.path() }));
    };
    expect(run(() => 0)).toContain("denied by Read(");
    expect(run(clockExpiringAt(2))?.startsWith(LIMIT)).toBe(true);
  });
  bunOnly("checkRemoved の照合の段: 当たる 2 件目も、期限を過ぎていたら deny より先に期限で止める", () => {
    const run = (now: () => number) => {
      const { c, root } = remembered(now);
      return reason(() => checkRemoved(c, ["g/*"], [`${root}/g/a/x`], [`${root}/g/**`], { workdir: sb.path() }));
    };
    expect(run(() => 0)).toContain("command acts on");
    expect(run(clockExpiringAt(2))?.startsWith(LIMIT)).toBe(true);
  });
  bunOnly("期限の内なら止めない (判別能力)", () => {
    const g = sb.path("g");
    for (const n of ["a", "b"]) mkdirSync(join(g, n), { recursive: true });
    expect(reason(() => checkPaths(ctx(() => 0), ["g/*"], [], "Read", { workdir: sb.path() }))).toBeUndefined();
  });
});

describe("globLimit: env は 10 進の数字だけを受け、既定より大きくはできない", () => {
  bunOnly("名前の数と期限は別々の env から読む", () => {
    expect(globLimit({ DEVIN_GUARD_GLOB_LIMIT: "7", DEVIN_GUARD_GLOB_MS: "9" })).toEqual({ names: 7, ms: 9 });
  });
  // [名前, 両方の env に入れる値, 名前の数, 期限 (ミリ秒)]。既定は 200,000 件と 5,000 ミリ秒
  for (const [label, v, names, ms] of [
    ["未設定", undefined, 200_000, 5_000],
    ["空", "", 200_000, 5_000],
    ["空白", " ", 200_000, 5_000],
    ["負", "-5", 200_000, 5_000],
    ["指数", "1e2", 200_000, 5_000],
    ["0", "0", 0, 0],
    ["既定より小さい", "12", 12, 12],
    ["既定より大きい", "999999999999", 200_000, 5_000],
  ] as const) {
    bunOnly(`${label} (${JSON.stringify(v)}) → ${names} 件 / ${ms} ms`, () => {
      const env = v === undefined ? {} : { DEVIN_GUARD_GLOB_LIMIT: v, DEVIN_GUARD_GLOB_MS: v };
      expect(globLimit(env)).toEqual({ names, ms });
    });
  }
});
