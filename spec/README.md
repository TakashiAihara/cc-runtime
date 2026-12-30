# spec/

cc-runtime の hook と statusline を **外から** 叩くテスト (bun test)。中は見ない。
stdin の payload・env・HOME を渡し、呼び手 (Claude Code / Devin) から見えるもの (stdout / stderr / exit code) と、
外に残るもの (書いたファイル・呼んだ道具とその引数) だけを見る。例外は 2 つで、`core/` は `src/core/` の関数を、`claude/statusline/tmp.test.ts` は
`tmpPart` を直に呼ぶ (`/tmp` がマウントポイントかはホストで決まり、外からは片方の場合しか作れないため)。

- テストは claude-config の shell / Python の実装に対しても流せる形で書き、そこで通ることを Bun 版の合格条件にしている。
  `shellOnly(...)` (shell の作りに結びついたもの) と `bunOnly(...)` (Bun 版にしか無いもの、Bun 版が意図して先に変えた振る舞い。
  止まった理由の判定はこれ) は片方だけで流す
- 叩く先は `lib/targets.ts` が決める。既定は Bun 版で、`CC_IMPL=shell` にすると claude-config の実装を叩く

### shell 実装に pin したテスト (`shellOnly`)

外から見える約束ではなく、shell 実装の作りに結びついたテストは `shellOnly(...)` で書く。`CC_IMPL=bun` では skip される。
例: jq が無い機械での振る舞い、`flock(2)` のロックに対する待ち方、`--run` で自分を呼び直すこと、
`timeout` / `flock` が無い PATH での代わりの経路、ロックファイルの置き場所。
Bun 版でも同じ振る舞いを約束したくなったら、外から見える形に書き直して `shellOnly` を外す。

### 前提と限界

- Linux 前提のテストがある (`/proc` を読む、`setsid` で別 session になることを見る)。CI は ubuntu だけ
- PATH から curl / gh / ssh などを外しているのは「その道具が無い機械」を作るため。ネットワークを塞いではいない
- statusline は `/tmp/claude-status` などを env で逸らせないので、手元で流すと共有の /tmp に書く。本物の障害の印が最大 300 秒ほど隠れることがある

## 流し方

```bash
bun install
bun test spec          # または bun run test
bun run typecheck
```

### env

| env | 意味 |
|---|---|
| `CC_IMPL` | 叩く実装。`bun` (既定。未設定と空も同じ) か `shell`。他の値はエラー |
| `CLAUDE_CONFIG_REPO` | claude-config の checkout。`CC_IMPL=shell` では必須 (`hook-scripts/` が要る)。`bun` では読まず、`fixtures/claude-config/` の中身を使う |
| `CC_RUNTIME_BIN` | `CC_IMPL=bun` で叩く build 済みのバイナリ。無ければ `bun src/cli.ts` |

### 要る道具

| 道具 | 要る spec |
|---|---|
| `jq` | `sb.stub()` が偽物の呼び出しを記録するのに使うので、偽物を置く spec すべて |
| `python3` | `claude/hooks/stopped-marker-clear` (ホスト 1 本の排他を持つ・残った子を数える)・`devin/done-guard`・`devin/guard`・`devin/herdr-guards` (偽の devin の親を作る・passwd の home を引く)。`CC_IMPL=shell` では Python の hook を叩く spec すべて |
| `getent` | `core/home`・`core/pwd`・`claude/hooks/session-tmpdir` (passwd の home と突き合わせる) |
| C コンパイラ (`$CC`、無ければ `cc` / `gcc` / `clang`) | `devin/herdr-guards` (comm が `devin` の偽の実行ファイルを compile する) |

## 書き方

- 1 テスト 1 箱 (`new Sandbox()`、`afterEach` で `dispose()`)。HOME / TMPDIR / PATH は箱の中で、親の env は継がない。`dispose()` は箱の HOME を env に持つ残りのプロセスも止めてから消す
- PATH は「偽物の bin → system の道具」。herdr / ccx / claude / akapen / gh / curl などは、`sb.stub()` で偽物を置いたときだけ見える。置かなければ「入っていない機械」になる
- 偽物は呼ばれると `sb.calls(name)` に argv / stdin / cwd を残す
- script が `/tmp` に決め打ちで書くものは、テストごとに新しい session id を使い `sb.cleanupLater()` で消す
- 時刻やホスト名のように毎回変わる値は、まるごと比べずに形で見る
- 1 本書いたら、script を一時的に壊して落ちることを確かめる (負のコントロール)。壊したままにしない

## Devin CLI の hook (`spec/devin/`)

claude-config の `tests/devin-*.sh` (bash) を、外から叩く形に移したもの。Python の実装 (`bin/devin-*` と `devin/hooks/guard.py`) で通ることが、Bun 版 (`cc-runtime devin hook <名前>`) の合格条件になる。

```bash
CC_IMPL=shell CLAUDE_CONFIG_REPO=../claude-config bun test spec/devin   # Python 版に対して
```

- 叩く先は `lib/targets.ts` の `devinHookCommand(名前, ...args)`。名前は `herdr`・`session-marker`・`memory-inject`・`done-guard`・`guard` (Devin の分の中の名前なので devin- を付けない)。`CC_IMPL=shell` では `python3 <claude-config>/<script>` を呼ぶ
- Bun 版にまだ無い hook を `CC_IMPL=bun` で叩くとエラーにする。CI (`scripts/ready-specs.ts`) は、Bun 版にその hook があるときだけ `spec/devin/<名前>.test.ts` と `<名前>-*.test.ts` を流す
- devin-herdr のテストは `lib/herdr-fixture.ts` の `HerdrFixture` (偽の herdr・ccx-agent・gh・git、ccx repodir、sessions.db、C で作る偽の `devin`) を使う。区画ごとに `herdr-events`・`herdr-pr-ci`・`herdr-guards` に分けた
- guard は fail-closed (読めない入力や例外は exit 2 で止める) を崩さないことを見るテストが多い。`devin/fixtures/guard-policy.json` は Exec の deny を持つ、parse を確かめるための policy。Bun 版は claude-config の checkout を `--clone <絶対パス>` で受け (`lib/guard-helpers.ts` が渡す)、live の節は `spec/fixtures/claude-config/devin/policy.json` の最小の policy を読む。`--clone` の形の検査は `bunOnly`
