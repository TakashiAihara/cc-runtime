# cc-runtime

Claude Code などの hooks と statusline を 1 本のバイナリにしたもの (Bun + TypeScript)。
claude-config の `hook-scripts/*.sh`・`hook-scripts/*.py` (hook として呼ぶもの) と `statusline-command.sh` を置き換えるために作っている。
Devin CLI の hook も移している途中で、主体 (hook を呼ぶ道具) ごとに入口を分けてある。

```
cc-runtime <agent> hook <name> [args...]   # その主体の hook (agent は claude か devin)
cc-runtime <agent> statusline              # その主体の statusline
cc-runtime hook <name> [args...]           # claude hook と同じ。settings.json の hooks から
cc-runtime statusline                      # claude statusline と同じ。settings.json の statusLine.command から
cc-runtime [<agent>] hooks                 # その主体の hook の名前 (claude-config の入口が、任せてよい hook かを読む)
cc-runtime version
```

## 中の分け方

主体に依らない部分は `src/core/` に 1 つだけ置き、主体ごとに違う部分は `src/agents/<主体>/` に置く。
`src/agents/<主体>/` から別の主体の中身を読まない (共通にしたくなったら `src/core/` に上げる)。
HOME の下のもののうち、実行するもの・配線の起点・外に送る判定に使うものは `absoluteHome` (`src/core/proc.ts`) を通す (相対の HOME は cwd の repo を指す)。

- `src/core/` 主体に依らないもの。hook の入出力 (`io.ts`)、payload の読み方、session id の形 (`session-id.ts`: Claude Code は uuid、Devin は slug)、herdr への報告で共通の形 (`herdr.ts`: 活動・スコープの表、row_* の行頭、role の印) と herdr の CLI の argv (`herdr-report.ts`)、止まった理由の判定 (`stop-guard.ts`・判断モデルへの問い `decider.ts`。claude-config の stop-continuation-guard.py / decider.py を移したもの)、kaneo の session の記録 (`kaneo-session.ts`)、session の短い id の導き方、プロセスの起動と期限、flock、ファイルの読み書き、Python の標準ライブラリと同じ結果を出す移植 (`py-os.ts`: os.path の realpath・expanduser など、`py-glob.ts`: fnmatch と glob、`py-shlex.ts`: shlex、`py-json.ts`: json.dumps、`py-json-loads.ts`: json.loads、`py-value.ts`: json.loads が返す値の形と type / str / repr / dict.get、`py-error.ts`: 例外の名前と文言、`pwd.ts`: passwd の home、`py-tokenize.ts`: tokenize (3.13)、`py-datetime.ts`・`py-pathlib.ts`・`py-subprocess.ts`・`py-casefold.ts`)
- `src/agents/types.ts` 主体の入口の型 (`hooks` と、あれば `statusline`)。`src/agents/index.ts` に主体を登録する
- `src/agents/claude/` Claude Code の分
  - `hooks/` hook ごとに 1 ファイル。名前は claude-config の `hook-scripts/` の名前 (拡張子なし) に揃える。`hooks/index.ts` に登録する。
    Python の hook (`hook-scripts/*.py`) から移したものは、Claude Code から見える振る舞い (stdout のバイト列・stderr・exit code・書くファイル・呼ぶ道具) を
    Python 版と同じにしてある (壊れた JSON・NaN・壊れた UTF-8・型の違う値での落ち方まで)。Python の意味に寄せる小道具は
    `py-gate.ts`・`py-bash-gate.ts`・`py-hook.ts`・`py-payload.ts` (stdin の読み方と落ち方)、`shell-c.ts` (`_shell_c.py`)、
    `collect-pyregex.ts` (re の意味に寄せた正規表現)。json.loads と dict.get などの意味は `src/core/` の `py-json-loads.ts`・`py-value.ts`、
    収集の送信で書き戻すときの jq の書き方は `collect-jq.ts`。Python 版との違いで残したものは各ファイルの頭に書いた
  - `statusline/` statusline の描画
  - `paths.ts`・`herdr-paths.ts`・`human-id-cache.ts` hook と statusline が `/tmp/claude-*` や `~/.claude/sessions/` でやり取りする置き場
- `src/agents/devin/` Devin CLI の分。`hooks/` の名前は claude-config の `bin/devin-<名前>` から devin- を落としたもの。
  置き場は `${XDG_STATE_HOME:-~/.local/state}/devin/` (`paths.ts`)。移したもの: session-marker・memory-inject・done-guard・herdr (中身は `herdr/` に分けた)・guard (claude-config の `devin/hooks/guard.py`。中身は `guard/` に分けた。`--clone <claude-config の checkout>` で policy の在りかを受ける)

## 宛先の設定

どちらも既定は無く、設定しなければ何も送らない。

- `CLAUDE_HOOKS_VECTOR_URL` hook の payload を (秘密を伏せてから) 送る先。Vector の HTTP の受け口
- `DECIDER_LOCAL_URL` 止まった理由と危険なコマンドの判定に使う、手元の判断モデルの URL。localhost か私用アドレスの IP だけを受ける。
  ここに送る本文 (入力と最後の応答) には秘密が含まれることがあり、URL が http なら暗号化されない

止まった理由の判定は手元の判断モデル (`DECIDER_LOCAL_URL`) にだけ聞き、決められないときは 🤔 (あなた待ち) にする。危険なコマンドの判定は、鍵 (`TYPESAFE_API_KEY`) があれば手元の次に外部の API にも聞く。外に送らない条件は `src/core/decider.ts` の冒頭にある。

## テスト

`spec/` は claude-config で今の shell 実装に対して書いた、外から叩くテスト (stdin・env・HOME を渡し、stdout・exit code・書いたファイル・呼んだ道具だけを見る)。
shell で通ったテストが、そのまま Bun 版の合格条件になる。例外は Bun 版が意図して変えた振る舞い (止まった理由の判定: 手元のモデルにだけ聞き、
決められなければ 🤔) で、そのテストは `bunOnly` で Bun 版にだけ流す。詳しくは `spec/README.md`。

Bun の版は `.mise.toml` が正で、CI と release も同じ版を使う (`spec/core/bun-version.test.ts` が食い違いを落とす)。
PATH に別の版の bun が先にあるシェルでは、下の `bun` を `mise exec -- bun` に読み替える。

```bash
bun install
bun run typecheck
bun test $(bun scripts/ready-specs.ts)            # Bun 版で、もう移したものだけ
bun run build && CC_RUNTIME_BIN=$PWD/dist/cc-runtime bun test $(bun scripts/ready-specs.ts)
CC_IMPL=shell CLAUDE_CONFIG_REPO=../claude-config bun test spec   # 今の shell 版と見比べる
```

- `CC_IMPL=bun` (既定) は cc-runtime を叩く。`CC_RUNTIME_BIN` があればそのバイナリ、無ければ `bun src/cli.ts`
- `CC_IMPL=shell` は claude-config の checkout を `CLAUDE_CONFIG_REPO` で指す
- Bun 版は `spec/fixtures/claude-config/` を読む。settings.json・bin/・devin/policy.json はテストが要る項目だけの最小の中身で、redact/rules.json は写し
- テストも主体ごとに `spec/claude/` に分ける (`spec/claude/hooks/`・`spec/claude/statusline/`)。主体に依らない入口のテストは `spec/cli.test.ts`、`src/core/` の関数を直に呼ぶ単体のテストと、Bun の版が揃っているかの検査は `spec/core/`
- `shellOnly(...)` のテストは shell の作りに結びついたもので、Bun 版では流さない。`bunOnly(...)` は Bun 版にしか無い入口 (statusline の `__bg` など) のテスト

## マスクの規則 (redact/rules.json)

collect-send がマスクに使う規則は claude-config の `redact/rules.json` が正。読む順は次のとおり (`src/agents/claude/hooks/collect-redact.ts` の `loadRules`):

1. `CLAUDE_REDACT_RULES` があればそれだけ (読めなければ失敗。ほかに逃げない)
2. `~/.claude/hook-scripts` が claude-config に張られていれば、その隣の `redact/rules.json`
3. どちらも無い機械では、バイナリに埋めた写し `src/agents/claude/hooks/redact-rules.json`

埋めた写しが使われるのは、`~/.claude/hook-scripts` が claude-config に張られていない機械だけ。写しは build の時点で固まるので、
claude-config の規則を変えたら `src/agents/claude/hooks/redact-rules.json` と `spec/fixtures/claude-config/redact/rules.json` を一緒に更新して rebuild する。
食い違っていると spec (`spec/claude/hooks/collect-send.test.ts` の「規則の写し」) が落ちる

## License

MIT (`LICENSE`)。CPython から移したコードと Unicode のデータの出所とライセンスは `THIRD_PARTY_NOTICES.md` (全文は `LICENSES/`)。
