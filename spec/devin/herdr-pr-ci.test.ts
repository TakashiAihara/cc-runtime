// bin/devin-herdr (Devin の hook `herdr`): PR / CI / kaneo task / $flags の prstate 枠 / navigator の title。
// claude-config の tests/devin-herdr.sh の「PR / CI / kaneo task / flags prstate / navigator title」の節
// (ガードの節の手前まで) を写したもの。偽の gh は fx.gh.mode() で応答を切り替える (意味は herdr-fixture.ts の stubGh)。
// 偽の project の origin は https://github.com/o/r.git なので slug=o/r で gh が呼ばれる。
// kaneo task は ~/.config/kaneo/sessions/<sid>.json (fx.kaneoAttach) から引く。
// bash は 1 つの $tmp で gh-mode・attach・cache・git の状態を持ち越しながら流していたが、ここは 1 テスト 1 箱にして、
// 要る前提をテストごとに作り直す。gh の結果 cache は ~/.cache/devin-herdr (XDG_RUNTIME_DIR が空) で、
// fx.run は既定で走らせる前に消す。cache を跨ぐ検査だけ keepCache で続けて呼ぶ
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Sandbox, shq } from "../lib/sandbox.ts";
import { B, FLAGS, type FlagsName, flagsOf, type GhMode, HerdrFixture, type HerdrRunOptions, SID } from "./lib/herdr-fixture.ts";
import { ageGhCache, expireGhCache, ghCacheDir, ghCount, gitIn, KANEO_FULL, removeGhCache, setOrigin, writeKaneoAt } from "./lib/herdr-pr-ci-helpers.ts";

let sb: Sandbox;
let fx: HerdrFixture;
beforeEach(() => {
  sb = new Sandbox();
  fx = new HerdrFixture(sb);
});
afterEach(() => sb.dispose());

/** sid1 の UserPromptSubmit (payload は session_id だけ。kaneo の attach は sid で引くので sid は要る) */
const ups = (opts: HerdrRunOptions = {}) => fx.run("UserPromptSubmit", { session_id: SID }, opts);

/** gh の応答と kaneo の attach を決めて UserPromptSubmit を 1 回流す */
async function upsWith(mode: GhMode, kaneo: object | null, opts: HerdrRunOptions = {}) {
  fx.gh.mode(mode);
  fx.kaneoAttach(SID, kaneo);
  return ups(opts);
}

/** 最後の $flags の値 (bash の check_flags) */
function expectFlags(name: FlagsName, msg: string): void {
  const vs = fx.flagsValues();
  expect(vs[vs.length - 1], msg).toBe(FLAGS[name]);
}

/** 活動 🏃・スコープ空きで、prstate 枠が pr の $flags を送った (bash の python で flags=🏃⠀×8<pr>⠀×2 を探す検査) */
function expectPrstate(pr: string, msg: string): void {
  expect(fx.flagsValues(), msg).toContain(flagsOf("🏃", B + B, pr));
}

/** task / pr / prtitle / ci をこの順に続けて clear した (bash の '--clear-token task --clear-token pr --clear-token prtitle --clear-token ci') */
const CLEARS_TASK_PR = /--clear-token task --clear-token pr --clear-token prtitle --clear-token ci/;

describe("PR / task があるとき: token・flags・title・行の report", () => {
  test("open + 人間の approve + CI 失敗の PR と kaneo task", async () => {
    const r = await upsWith("pr", KANEO_FULL);
    expect(fx.has(/--token pr=🔀#42/), "pr token は 🔀#N").toBe(true);
    expect(fx.has(/--token prtitle=#42 テストPRタイトル/), "prtitle token は 🔀 を含まない #N + PRタイトル").toBe(true);
    expect(fx.has(/--token ci=❌/), "ci FAILURE は ❌").toBe(true);
    expect(fx.has(/--token task=#56 テストタスク( --|$)/), "task token は 📋 を含まない #N title で board も含まない").toBe(true);
    expect(fx.has(/--token board=Side Work\/app-compose( --|$)/), "board token は 🧩 を含まない workspace/project").toBe(true);
    expect(fx.paneHas(/--clear-token (ctx|cache)( |$)/), "PR/task があっても UserPromptSubmit は ctx/cache を clear しない").toBe(false);
    expect(fx.has(/--clear-token (task|board|pr|prtitle|ci)( |$)/), "PR/task があるのに task/board/pr/prtitle/ci を clear しない").toBe(false);
    expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync .*--clear-token /), "PR/task ありの UserPromptSubmit は表示の report で何も clear しない").toBe(false);
    // flags は 7 枠 × 2 桁。prstate 枠 (6 枠目) は open + 人間の approve → 🟢
    expectPrstate("🟢", "flags の prstate は 🟢");
    expect(
      fx.has(/--title テストタイトル app-compose#56 🔀#42 📋 Side Work\/app-compose #56 テストタスク テストPRタイトル/),
      "navigator title は title+slug#N+🔀#N+task+PRタイトル",
    ).toBe(true);
    expect(
      fx.has(
        /^pane report-metadata w1:p1 --source ta:devin-rail --agent devin --seq [0-9]{19} --token row_agent=├💻 devin --token row_git=├🐙 cfg --token row_board=├🧩 Side Work\/app-compose --token row_task=├📋 #56 テストタスク --token row_name=├📝 テストタイトル --token row_uuid=├🆔 sid1 --token row_pr=└🔀 #42 テストPRタイトル --token mid=├ --token last=└$/,
      ),
      "task / board / PR があれば row_board / row_task / row_pr は 絵文字 + 半角空白 + 値",
    ).toBe(true);
    expect(r.exitCode, "PR/task ありでも exit 0").toBe(0);
  });

  test("CI が通っていれば ci token は出ない (❌ は FAILURE のみ)。pr/task は残る", async () => {
    await upsWith("pr-pass", KANEO_FULL);
    expect(fx.has(/--token ci=/), "ci が FAILURE でなければ ci token は clear").toBe(false);
    expect(fx.has(/--clear-token ci( |$)/), "ci SUCCESS なら --clear-token ci が出る").toBe(true);
    expect(fx.has(/--token task=#56 .*--token pr=🔀#42 .*--token prtitle=#42 テストPRタイトル/), "ci SUCCESS でも pr/prtitle/task は残る").toBe(true);
  });
});

describe("board: kaneo の記録に workspace / project の名前が無いとき、attach していないとき", () => {
  test("workspace 名が無ければ board は project だけ", async () => {
    await upsWith("pr-pass", { taskId: "t1", number: 56, title: "テストタスク", projectName: "app-compose", projectSlug: "app-compose" });
    expect(fx.has(/--token board=app-compose( --|$)/), "workspace 名が無ければ board は project だけ").toBe(true);
  });

  test("board の記録が無い store (名前が両方無い) では board を clear し、task は送る", async () => {
    await upsWith("pr-pass", { taskId: "t1", number: 56, title: "テストタスク", projectSlug: "app-compose" });
    expect(fx.has(/--clear-token board( |$)/), "board の記録が無い store では board を clear する").toBe(true);
    expect(fx.has(/--token task=#56 テストタスク( --|$)/), "board の記録が無い store でも task は送る").toBe(true);
    expect(fx.has(/--token board=/), "board の記録が無い store では board を set しない").toBe(false);
  });

  test("number が無ければ board があっても task と board を clear する", async () => {
    await upsWith("pr-pass", { taskId: "t1", title: "番号なし", projectName: "app-compose", workspaceName: "Side Work" });
    expect(fx.has(/--clear-token task .*--clear-token board( |$)/), "number が無ければ board があっても task と board を clear する").toBe(true);
    expect(fx.has(/--token board=/), "number が無ければ board を set しない").toBe(false);
  });

  test("attach していなければ board を clear する", async () => {
    await upsWith("pr-pass", null);
    expect(fx.has(/--clear-token board( |$)/), "attach していなければ board を clear する").toBe(true);
  });
});

describe("PR の状態で prstate が変わる", () => {
  test("merge 済み → ✅。題の改行は空白に畳む", async () => {
    await upsWith("merged", KANEO_FULL);
    expectPrstate("✅", "flags の prstate は ✅ (MERGED)");
    // fixture の題は "済んだ\nPR"。改行が空白に畳まれなければ「済んだPR」と癒着してここで落ちる
    expect(fx.has(/--token pr=🔀#9 .*--token prtitle=#9 済んだ PR/), "merge 済み PR でも pr/prtitle は出る").toBe(true);
  });

  test("draft → 📝", async () => {
    await upsWith("draft", KANEO_FULL);
    expectPrstate("📝", "flags の prstate は 📝 (draft)");
  });

  test("bot の approve は人間の承認に数えない → open 未承認は 👀", async () => {
    // bot の判定が効いていないと 🟢 になって落ちる
    await upsWith("botap", KANEO_FULL);
    expectPrstate("👀", "flags の prstate は 👀 (bot approve は数えない)");
    expect(fx.has(/--token pr=🔀#43 .*--token prtitle=#43 botだけapprove/), "bot approve だけでも pr/prtitle は出る").toBe(true);
  });

  test("author=null の approve (削除済み user / 一部の app review) も人間の承認に数えない → 👀", async () => {
    // login 空を human 扱いする実装だと 🟢 になって落ちる
    await upsWith("nullap", KANEO_FULL);
    expectPrstate("👀", "flags の prstate は 👀 (author null は数えない)");
    expect(fx.has(/--token pr=🔀#44 .*--token prtitle=#44 null author approve/), "null author approve でも pr/prtitle は出る").toBe(true);
  });
});

describe("kaneo session store の置き場 (XDG_CONFIG_HOME 非空 → それ、空 → ~/.config。旧配置 kn/ も読む)", () => {
  test("XDG_CONFIG_HOME が未作成の dir なら task は clear (~/.config の attach は読まない)", async () => {
    // ~/.config にも attach を置いておく: XDG_CONFIG_HOME があるのに ~/.config に倒れる実装を落とす
    const r = await upsWith("pr", KANEO_FULL, { env: { XDG_CONFIG_HOME: sb.path("xdg-none") } });
    expect(r.exitCode, "XDG_CONFIG_HOME 未作成でも exit 0").toBe(0);
    expect(fx.has(/--clear-token task/), "XDG_CONFIG_HOME 未作成なら task は clear").toBe(true);
  });

  test("XDG_CONFIG_HOME 配下の kaneo store から task と board を引く", async () => {
    const xdg = sb.path("xdg");
    writeKaneoAt(xdg, "kaneo", SID, KANEO_FULL);
    await upsWith("pr", null, { env: { XDG_CONFIG_HOME: xdg } });
    expect(
      fx.has(/--token task=#56 テストタスク --.*--token board=Side Work\/app-compose( --|$)/),
      "XDG_CONFIG_HOME 配下の kaneo store から task と board を引く",
    ).toBe(true);
  });

  test("session_id に ../ があるとき、sessions/ の外の記録は読まない", async () => {
    const config = join(sb.home, ".config");
    writeKaneoAt(config, "kaneo", "inside", KANEO_FULL);
    // session_id "../outside" をそのまま名前にすると指すファイル
    writeFileSync(join(config, "kaneo", "outside.json"), JSON.stringify(KANEO_FULL));
    await fx.run("UserPromptSubmit", { session_id: "inside" });
    expect(fx.has(/--token task=#56 テストタスク/), "対照: sessions/ の中の記録は読む").toBe(true);
    await fx.run("UserPromptSubmit", { session_id: "../outside" });
    expect(fx.has(/--clear-token task( |$)/)).toBe(true);
    expect(fx.has(/--token task=/)).toBe(false);
  });

  test("旧配置 kn/sessions にだけある attach も fallback で読む", async () => {
    // kaneo session が primary → legacy の順で引くのと同じ
    writeKaneoAt(join(sb.home, ".config"), "kn", SID, KANEO_FULL);
    await upsWith("pr", null);
    expect(
      fx.has(/--token task=#56 テストタスク --.*--token board=Side Work\/app-compose( --|$)/),
      "旧配置 kn/sessions の attach も task と board を引く",
    ).toBe(true);
  });
});

describe("PR が無いとき", () => {
  test("PR 0 件 + attach 無しは pr/prtitle/ci/task を clear、prstate は 🔨", async () => {
    await upsWith("none", null);
    expect(fx.has(CLEARS_TASK_PR), "PR 0 件なら pr/prtitle/ci/task は clear").toBe(true);
    expectPrstate("🔨", "flags の prstate は 🔨 (PR 無し)");
  });

  test("fork の PR (isCrossRepository、head owner が他人) は同名 branch でも採用しない → PR 無し扱い", async () => {
    await upsWith("fork", null);
    expect(fx.has(CLEARS_TASK_PR), "fork の PR は pr/prtitle/ci/task を clear").toBe(true);
    expectPrstate("🔨", "flags の prstate は 🔨 (fork PR は数えない)");
  });
});

describe("既定ブランチ (origin/HEAD が無ければ main、あればその指す先) では PR が無くても 🔨 を出さず、prstate 枠は空き", () => {
  beforeEach(() => {
    fx.gh.mode("none");
    gitIn(fx, "switch", "-q", "-c", "main");
  });

  test("origin/HEAD の無い repo の main で PR 無しなら prstate 枠は空き", async () => {
    await ups();
    expectFlags("defbr", "origin/HEAD の無い repo の main で PR 無しなら prstate 枠は空き");
  });

  test("既定ブランチを git から取れない (timeout) なら main とみなさず 🔨", async () => {
    fx.git.symrefHang(true);
    await ups();
    expectFlags("work", "既定ブランチを git から取れない (timeout) なら main とみなさず 🔨");
  });

  test(
    "gh が窓を使い切っても main では prstate 枠は空き (🔨 が戻らない)",
    async () => {
      // git-slow で gh の前の区間を約 3 秒にすると、gh (slow) が窓 (deadline - reserve) を使い切る
      fx.git.slow(true);
      fx.gh.mode("slow");
      await ups();
      expectFlags("defbr", "gh が窓を使い切っても main では prstate 枠は空き (🔨 が戻らない)");
    },
    20_000,
  );

  test("GitHub 以外の remote の main でも PR 無しなら prstate 枠は空き", async () => {
    setOrigin(fx, "https://gitlab.example/o/r.git");
    await ups();
    expectFlags("defbr", "GitHub 以外の remote の main でも PR 無しなら prstate 枠は空き");
  });

  describe("origin/HEAD が develop を指す repo", () => {
    beforeEach(() => {
      // 同名のローカル ref (refs/heads/origin/develop) があると --short は remotes/origin/develop を返す
      gitIn(fx, "branch", "-q", "origin/develop");
      gitIn(fx, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop");
    });

    test("main で PR 無しなら 🔨", async () => {
      await ups();
      expectFlags("work", "origin/HEAD が develop を指す repo の main で PR 無しなら 🔨");
    });

    test("origin/HEAD が指す develop で PR 無しなら prstate 枠は空き", async () => {
      gitIn(fx, "switch", "-q", "-c", "develop");
      await ups();
      expectFlags("defbr", "origin/HEAD が指す develop で PR 無しなら prstate 枠は空き");
    });

    test("既定ブランチでも PR があれば進行状態を出す (gh-mode=pr は approved なので 🟢)", async () => {
      gitIn(fx, "switch", "-q", "-c", "develop");
      fx.gh.mode("pr");
      await ups();
      expectFlags("approved", "既定ブランチでも PR があれば進行状態 (gh-mode=pr は approved なので 🟢) を出す");
    });

    test("detached HEAD (ブランチ無し) では 🔨 を出す", async () => {
      gitIn(fx, "switch", "-q", "-c", "develop");
      gitIn(fx, "switch", "-q", "--detach");
      await ups();
      expectFlags("work", "detached HEAD (ブランチ無し) では 🔨 を出す");
    });

    test("detached HEAD で既定ブランチも取れない (どちらも空) ときも 🔨", async () => {
      gitIn(fx, "switch", "-q", "-c", "develop");
      gitIn(fx, "switch", "-q", "--detach");
      fx.git.symrefHang(true);
      await ups();
      expectFlags("work", "detached HEAD で既定ブランチも取れない (どちらも空) ときも 🔨");
    });
  });
});

describe("自分の fork からの PR (headRepositoryOwner == gh api user) は採用する", () => {
  // fork workflow で自分の PR が 🔨 に見えないようにする
  test("pr / prtitle / ci に出し、prstate は 👀。gh api user は 1 回で、cache が効く", async () => {
    fx.gh.resetCalls();
    await upsWith("ownfork", null);
    expect(fx.has(/--token pr=🔀#46/), "自分の fork の PR は pr token に出る").toBe(true);
    expect(fx.has(/--token prtitle=#46 自分のforkのPR/), "自分の fork の PR は prtitle に出る").toBe(true);
    expect(fx.has(/--token ci=❌/), "自分の fork の PR は ci=❌").toBe(true);
    expectPrstate("👀", "flags の prstate は 👀 (自分の fork PR は open 未 approve)");
    // fork の判定に login が要る
    expect(ghCount(fx, "api", "user"), "ownfork 判定で gh api user が 1 回呼ばれた").toBe(1);

    // gh-user の cache が効くこと: pr の cache だけ期限切れにして (gh-user は新しいまま) もう 1 回流しても api user は増えない。
    // pr の cache が新しいままだと PR の取り直し自体が走らず空振りするので、pr の cache を古くする
    // (cache 名に slug の "/" が入って書き込みが黙って失敗する退行も拾う)
    expect(expireGhCache(fx, "pr-"), "pr の cache が書かれている").toBeGreaterThan(0);
    const r = await ups({ keepCache: true });
    expect(r.exitCode, "ownfork の cache の検証の run は exit 0").toBe(0);
    expect(ghCount(fx, "api", "user"), "gh-user は cache され 2 回目で api user は増えない").toBe(1);
  });

  test("gh api user の一時失敗で自分の fork PR を「PR 無し」として cache しない (直前の表示が残る)", async () => {
    await upsWith("ownfork", null);
    // pr の cache だけ期限切れにし、gh-user の cache は消す (古い login が残るとそれが使われ、失敗の経路を通らない)。
    // api user が失敗すると PR の取り直し全体が失敗扱いになり、pr の古い値 (🔀#46) が残る。
    // 逆に「PR 0 件」を返す実装だと空が cache されて表示が消える
    expect(expireGhCache(fx, "pr-"), "pr の cache が書かれている").toBeGreaterThan(0);
    expect(removeGhCache(fx, "gh-user-"), "gh-user の cache が書かれている").toBeGreaterThan(0);
    fx.gh.mode("ownfapiafail");
    fx.gh.resetCalls();
    const r = await ups({ keepCache: true });
    expect(r.exitCode, "ownfapiafail の run は exit 0").toBe(0);
    expect(fx.has(/--token pr=🔀#46/), "gh api user 失敗時も直前の PR 表示が残る (stale 維持)").toBe(true);
    expect(ghCount(fx, "api", "user"), "ownfapiafail で gh api user が呼ばれた").toBeGreaterThanOrEqual(1);
  });
});

describe("gh の結果の cache (PR 300 秒 / CI 60 秒) と、失敗したときの backoff", () => {
  test("cache が新しければ gh を叩かない。cache を使う run でも kaneo task は報告する", async () => {
    fx.gh.resetCalls();
    await upsWith("pr", KANEO_FULL);
    // 2 回目の報告だけを見る (gh の記録は回数を数えるので消さない)
    const r = await ups({ keepCache: true });
    expect(r.exitCode, "cache の検証の 2 回目は exit 0").toBe(0);
    // attach が実際に読まれていなければ落ちる
    expect(fx.has(/--token task=#56 テストタスク/), "cache 検証中も kaneo task は報告される").toBe(true);
    expect([ghCount(fx, "pr", "list"), ghCount(fx, "pr", "checks")], "gh pr list/checks は cache で各 1 回だけ").toEqual([1, 1]);
  });

  // 実行の遅れで揺れないよう、TTL の境目から 5 秒離す
  test.each([
    ["pr-", "list", 295, 0],
    ["pr-", "list", 305, 1],
    ["ci-", "checks", 55, 0],
    ["ci-", "checks", 65, 1],
  ] as const)("%s の cache が書かれてから gh pr %s は、%d 秒後なら %d 回", async (prefix, sub, age, calls) => {
    await upsWith("pr", null);
    expect(ageGhCache(fx, prefix, age), "cache が書かれている").toBe(1);
    fx.gh.resetCalls();
    await ups({ keepCache: true });
    expect(ghCount(fx, "pr", sub)).toBe(calls);
    expect(fx.has(/--token pr=🔀#42 .*--token ci=❌/), "どちらでも PR と CI の表示は出る").toBe(true);
  });

  test.each([
    [295, 0],
    [305, 1],
  ])("gh-user の cache が書かれてから %d 秒後は、gh api user を %d 回呼ぶ", async (age, calls) => {
    await upsWith("ownfork", null);
    expect(ageGhCache(fx, "gh-user-", age), "cache が書かれている").toBe(1);
    // login を引くのは PR を取り直すときだけ。古い pr の cache を残すと、login を取り違えても古い PR が出る
    expect(removeGhCache(fx, "pr-")).toBe(1);
    fx.gh.resetCalls();
    await ups({ keepCache: true });
    expect(ghCount(fx, "pr", "list"), "PR は取り直す").toBe(1);
    expect(ghCount(fx, "api", "user")).toBe(calls);
    expect(fx.has(/--token pr=🔀#46/), "どちらでも自分の fork の PR は出る").toBe(true);
  });

  test("check 0 件の PR (gh pr checks が rc=1・stdout 空) は 0 件として cache し、ci は clear", async () => {
    // cache しないと、check の無い PR で hook のたびに gh を叩き直して持ち時間を削る
    fx.gh.resetCalls();
    await upsWith("nochecks", KANEO_FULL);
    const r = await ups({ keepCache: true, keepCalls: true });
    expect(r.exitCode, "nochecks の 2 回目は exit 0").toBe(0);
    expect(ghCount(fx, "pr", "checks"), "check 0 件の ci は cache され gh checks は 1 回だけ").toBe(1);
    expect(fx.has(/--clear-token ci/), "check 0 件なら ci token は clear").toBe(true);
  });

  test("gh 自体の障害 (認証切れ) は check 0 件と区別し、直前の ❌ を残す。障害の間は TTL ごとに 1 回しか取り直さない", async () => {
    // 直前の FAILURE (❌) を cache する
    await upsWith("pr", KANEO_FULL);
    expect(fx.has(/--token ci=❌/), "事前 run で ci=❌ が cache される").toBe(true);
    // ci の cache を期限切れにする。pr の cache は新しいままなので pr list は呼ばれず pr checks だけが走る
    expect(expireGhCache(fx, "ci-"), "ci の cache が書かれている").toBeGreaterThan(0);
    fx.gh.mode("authfail");
    fx.gh.resetCalls();
    await ups({ keepCache: true });
    expect(fx.has(/--token ci=❌/), "gh 障害でも ci=❌ は stale cache から残る").toBe(true);
    expect(fx.has(/--clear-token ci/), "gh 障害で ci token は clear されない").toBe(false);
    expect(
      { checks: ghCount(fx, "pr", "checks"), list: ghCount(fx, "pr", "list") },
      "authfail で ci は再取得を試み pr list は cache",
    ).toEqual({ checks: 1, list: 0 });

    // 取り直しに失敗して古い値を返すときは cache の時刻も今にするので、直後の run では gh pr checks を呼ばない
    const r = await ups({ keepCache: true });
    expect(r.exitCode, "ci の backoff の run は exit 0").toBe(0);
    expect(
      { checks: ghCount(fx, "pr", "checks"), list: ghCount(fx, "pr", "list") },
      "ci fetch 失敗後は backoff で gh checks を再度呼ばない",
    ).toEqual({ checks: 1, list: 0 });
  });

  test("pr 側も同じ backoff: gh 障害でも直前の PR 表示が残り、次の run では pr list を呼ばない", async () => {
    await upsWith("pr", KANEO_FULL);
    expect(expireGhCache(fx, "pr-"), "pr の cache が書かれている").toBeGreaterThan(0);
    fx.gh.mode("fail");
    fx.gh.resetCalls();
    await ups({ keepCache: true });
    expect(fx.has(/--token pr=🔀#42/), "gh 障害でも直前の PR 表示が残る (stale 維持)").toBe(true);
    expect(ghCount(fx, "pr", "list"), "pr fetch 失敗で 1 回だけ pr list を試みた").toBe(1);
    const r = await ups({ keepCache: true });
    expect(r.exitCode, "pr の backoff の 2 回目は exit 0").toBe(0);
    expect(ghCount(fx, "pr", "list"), "pr fetch 失敗後は backoff で pr list を再度呼ばない").toBe(1);
  });
});

describe("gh が詰まっても pane の report は出る (gh の区間は持ち時間から report の取り分を残した窓で切る)", () => {
  // git を 1 回 1.5 秒遅くして gh の前の区間を食わせ、gh は sleep 30 の slow。窓が無いと gh の打ち切りが持ち時間の直前になり、
  // 後の report-metadata が残り時間 0 で起きない (偽の herdr は 0.2 秒寝てから記録するので、timeout では記録されない)。
  // gh が実際に呼ばれたことも確かめる: git が timeout を踏んで branch が空になると gh の区間ごと飛ばされ、この検査が空振りする
  test(
    "gh ハング + git 低速でも表示と行の report は出て、pr/prtitle/ci/task は clear に倒れる",
    async () => {
      fx.gh.mode("slow");
      fx.git.slow(true);
      fx.herdr.slow(true);
      fx.gh.resetCalls();
      const r = await ups();
      expect(ghCount(fx, "pr", "list"), "deadline 窓の検査で gh が実際に呼ばれた").toBeGreaterThanOrEqual(1);
      expect(fx.has(/^pane report-metadata w1:p1 --source ta:devin-sync /), "gh ハング + git 低速でも pane report-metadata は出る").toBe(true);
      expect(
        fx.has(/^pane report-metadata w1:p1 --source ta:devin-rail .*--token row_agent=/),
        "gh ハング + git 低速でも行ごとの絵文字 + 値の report (row_*) は出る",
      ).toBe(true);
      expect(fx.has(CLEARS_TASK_PR), "gh ハング時は pr/prtitle/ci/task は clear に倒れる").toBe(true);
      // 上限だけだと gh が即座に返っても通るので下限も見る: git-slow で gh の前に約 3 秒、gh は窓 (持ち時間 - 取り分) まで寝るので
      // 実測は 5.5 秒前後。hook の timeout 10 秒 / 中の持ち時間 8 秒 + 起動の余裕
      expect(r.durationMs > 4500 && r.durationMs < 9000, `deadline 窓テストの所要時間 ${(r.durationMs / 1000).toFixed(1)}s は 4.5〜9 秒`).toBe(true);
    },
    20_000,
  );
});

describe("承認した login の bot の見分け (bot だけの承認は 🟢 にしない)", () => {
  test.each([
    ["renovate[bot]", "👀"],
    ["coderabbitai", "👀"],
    ["devin-ai-integration", "👀"],
    ["copilot-pull-request-reviewer", "👀"],
    ["dependabot-preview", "👀"],
    ["Renovate[BOT]", "👀"],
    ["CodeRabbitAI", "👀"],
    ["human-reviewer", "🟢"],
    ["kevin-devin", "🟢"],
  ])("%s の承認だけなら prstate は %s", async (login, want) => {
    const prs = [{ number: 43, isDraft: false, state: "OPEN", title: "承認", latestReviews: [{ state: "APPROVED", author: { login } }] }];
    sb.stub("gh", {
      body: `case "$1 $2" in\n"pr list") printf '%s' ${shq(JSON.stringify(prs))} ;;\n"pr checks") echo '[]' ;;\n*) exit 1 ;;\nesac`,
    });
    await ups();
    expect(fx.has(/--token pr=🔀#43/), "PR は読めている").toBe(true);
    expectPrstate(want, `${login} の承認`);
  });
});

describe("gh の呼び方と、結果の cache の権限", () => {
  test("pr list / api user / pr checks のどれにも GH_PROMPT_DISABLED=1 を渡す", async () => {
    const log = sb.path("gh-env");
    const prs = [{ number: 46, isDraft: false, state: "OPEN", isCrossRepository: true, headRepositoryOwner: { login: "octocat" }, title: "t", latestReviews: [] }];
    sb.stub("gh", {
      body: `echo "$1 $2 \${GH_PROMPT_DISABLED-unset}" >> ${shq(log)}\ncase "$1 $2" in\n"api user") echo octocat ;;\n"pr list") printf '%s' ${shq(JSON.stringify(prs))} ;;\n"pr checks") echo '[{"bucket":"pass"}]' ;;\nesac`,
    });
    await ups();
    expect(readFileSync(log, "utf8")).toBe("pr list 1\napi user 1\npr checks 1\n");
  });

  test("gh pr list は open も all も --limit 30 で引く", async () => {
    await upsWith("none", null);
    const list = (state: string) => [
      "pr", "list", "--repo", "o/r", "--head", "work", "--state", state, "--limit", "30",
      "--json", "number,isDraft,state,title,latestReviews,isCrossRepository,headRepositoryOwner",
    ];
    expect(fx.gh.calls().filter((v) => v[1] === "list")).toEqual([list("open"), list("all")]);
  });

  test("cache の dir は 0700、file は 0600 (umask 000 で、dir が緩いまま先にあっても)", async () => {
    const dir = ghCacheDir(fx);
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o777);
    await upsWith("ownfork", null, { keepCache: true, prefix: ["/bin/sh", "-c", 'umask 000; exec "$@"', "sh"] });
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const modes = readdirSync(dir).map((n) => statSync(join(dir, n)).mode & 0o777);
    // PR / CI / gh-user の 3 つ
    expect(modes).toEqual([0o600, 0o600, 0o600]);
  });
});

describe("origin の host の判定", () => {
  // claude 側の statusline と同じく www 付きの remote を弾かない
  test("www.github.com も github.com の host として slug を取る", async () => {
    setOrigin(fx, "https://www.github.com/o/r.git");
    fx.gh.resetCalls();
    await upsWith("pr", null);
    expect(ghCount(fx, "pr", "list"), "www.github.com remote で gh pr list を呼ぶ").toBeGreaterThanOrEqual(1);
    expect(fx.has(/--token pr=🔀#42/), "www.github.com remote で PR が出る").toBe(true);
  });

  // gitlab.example/github.com/o/r.git のような URL を github の repo と誤認して無関係な PR を拾わない (gh-mode=pr なら本来 PR42 が出る)
  test("github.com が URL の host でない remote は slug を取らない", async () => {
    setOrigin(fx, "https://gitlab.example/github.com/o/r.git");
    fx.gh.resetCalls();
    await upsWith("pr", null);
    expect(ghCount(fx, "pr", "list"), "非 github host では gh pr list を呼ばない").toBe(0);
    expect(fx.has(CLEARS_TASK_PR), "非 github host では pr 系 token は clear").toBe(true);
  });
});

describe("gh の結果 cache の dir の権限", () => {
  test("cache の dir は 0700、無くて一緒に作った親 (~/.cache) は umask どおり", async () => {
    fx.gh.mode("pr");
    await fx.run("UserPromptSubmit", { session_id: SID, hook_event_name: "UserPromptSubmit" }, { prefix: ["sh", "-c", 'umask 022; exec "$@"', "sh"] });
    const mode = (...p: string[]) => statSync(join(sb.home, ...p)).mode & 0o777;
    expect({ parent: mode(".cache"), leaf: mode(".cache", "devin-herdr") }).toEqual({ parent: 0o755, leaf: 0o700 });
  });
});
