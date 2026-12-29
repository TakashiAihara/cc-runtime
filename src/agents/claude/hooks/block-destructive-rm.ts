// PreToolUse(Bash): 守る場所を対象にした rm -f / -r を拒否する。claude-config の hook-scripts/block-destructive-rm.py を移したもの。
//
// 2026-11-02 に敵対的レビューの subagent が開発機で root として `rm -rf /dev/null` を流し、/dev/null が通常ファイルになった。
// ユーザー判断 (2026-11-20): 塞ぐのは守る場所への rm -f / -r だけで、scratch の片付けは通す。
// 想定は agent の事故で、悪意ある回避ではない。
//
// 守る場所 (symlink は解決せず、リテラルのパスを normpath しただけで比べる。先頭の `//` は `/` に畳む):
//   - `/` そのもの (祖先の規則で塞がる) と、/dev /proc /sys /etc /usr /boot /bin /sbin /lib /lib64 自身とその配下
//     (/bin 等は usrmerge で /usr への symlink)。ただし /dev/shm (scratch の tmpfs) は配下ごと除く
//   - $HOME 自身とその直下 (深さ 1)。深さ 2 以降は通す
//   - $HOME/.claude 配下、live clone 配下
//   - $HOME/.claude と live clone の祖先 (`rm -rf $T` が両方を含むとき)
//
// live clone: Python 版は「この hook の置き場所 (hook-scripts) の親」で、本番では ~/.claude/hook-scripts が claude-config の
// checkout の hook-scripts/ への symlink なので、realpath(__file__) の 2 つ上がその checkout になる。Bun 版は 1 本のバイナリで
// checkout の中にいないので、同じ symlink を辿って `dirname(realpath(~/.claude/hook-scripts))` を live clone とする (collect-redact の
// 規則の在りかと同じ見方)。~/.claude/hook-scripts が無い機械では ~/.claude/CLAUDE.md の向け先 (core/live-clone.ts) の dir を使い、
// それも無ければ live clone の規則は掛けない (Python 版の LIVE_CLONE は常にあるが、空のまま比べると全部が「配下」になる)。
//
// 判定:
//   - 対象は -f / --force か -r / -R / --recursive (GNU の一意な接頭辞 `--for` / `--rec` を含む) を持つ rm だけ。`rm /etc/x` と `git rm` は通す
//   - 引用符は消さずに shlex で分け、`echo "rm -rf /etc"` は echo の引数 1 つとして通す。コメント文字は無効にする (`#` 以降も読む)
//   - 先頭のリダイレクト・代入・sudo / env / timeout / nice / xargs などの wrapper (値を取るオプションごと) を飛ばして rm を探す。
//     ssh / docker / podman / kubectl / eval / busybox / doas / pkexec の後ろに現れる rm も見る
//   - `bash -c '...'` の中身は shell-c の surface で表に出し、ssh / bash / eval などの空白を含む引数は再帰して読む (3 段まで)
//   - env -S / --split-string の値は 1 本のコマンド行として読む。`sudo --user root` のような長いオプションの値も飛ばす
//   - 行継続 (バックスラッシュ + 改行) は取り除き、`2>&1` のような fd 複製と `&>` / `>&` の `&` も取り除いてから読む
//   - heredoc の本文だけを判定前に落とす。終端の行が無ければ何も落とさない。引用符の中の `<<` は opener に数えない。
//     終端は区切り語の全体と一致する行で探す。bash / sh / ssh / eval に渡す heredoc は code なので本文を残す。
//     cwd の候補は 16 個で打ち切る。対象に直接付いたリダイレクト (`~/.claude>/tmp/x`) は切り落として対象だけを見る
//   - `cd X` は同じ塊の中で追い、以降の相対パスを X からの位置でも見る。cd は失敗しうるし、サブシェルの cd は外に漏れないので、
//     元の cwd も候補に残して全部で検査する。X が展開できない候補の相対パスは見ない。引数なしの cd は HOME
//   - glob は最初の glob 文字で切り、含むディレクトリの子のどれかが守る場所なら塞ぐ。ディレクトリが $HOME や live clone の祖先でも塞ぐ。
//     glob の後ろに `..` があれば解決できないので塞ぐ
//   - 元のコマンドと surface が足した payload は別々に shlex で読む。閉じない引用符で読めなかった塊だけ、`rm` の語ごとに次の区切り
//     (; & | 改行 ` ) ) までを引用符を外して空白で分け、通常の rm と同じ規則で読む (実データでは shlex が読めない塊は 1,742 件中 18 件)
//   - 判定中に例外が出たら exit 2 (止める)。入力が読めなくても止める (壊れた瞬間にゲートが消えるのを防ぐ)
//
// 既知の穴 (通す): $HOME 以外の変数で組んだパス、`~user`、`env -C <dir>` の移動先、ダブルクォートの中の `"$(...)"`、
// 引用符なし heredoc の中のコマンド置換、find -exec、xargs が stdin から受ける対象、3 段より深い入れ子、
// 引数としての引用符つきの演算子文字 (`rm -rf ';' /etc/x`)、brace 展開、算術式やコメントの中の `<<` を opener と読むこと、
// WRAPPERS に無い実行系 (stdbuf / taskset / strace / flock / chroot / systemd-run)、`--` の後ろの `>` という名前のファイル。
// リダイレクト先の上書き (`> /etc/passwd`) は rm ではないので対象外。`&&` の後でも cd 前の cwd を候補に残すので、
// cwd=$HOME から `cd ~/x && rm -rf y` は塞ぐ (受け入れた誤検知。過去 30 日の rm 1,742 件では 0 件)。
import type { Handler } from "../../../core/io.ts";
import { liveCloneDir } from "../../../core/live-clone.ts";
import { absoluteHome } from "../../../core/proc.ts";
import { PyError } from "../../../core/py-error.ts";
import { basename, dirname, lexists, normpath, pathJoin, realpath } from "../../../core/py-os.ts";
import { shlexTokens } from "../../../core/py-shlex.ts";
import { isDict, pyGet, pyTypeName, type PyVal } from "../../../core/py-value.ts";
import { pyRstrip, pySplit, pyTruthy } from "../../../core/text.ts";
import { PyRe, loadStdinPayload, notStr, stderrText } from "./py-bash-gate.ts";
import { surface } from "./shell-c.ts";

const SYSTEM_DIRS = ["/dev", "/proc", "/sys", "/etc", "/usr", "/boot", "/bin", "/sbin", "/lib", "/lib64"];
const OPERATOR_CHARS = new Set([";", "&", "|", "(", ")", "`", "\n"]);
const WRAPPERS = new Set(["sudo", "command", "exec", "nohup", "env", "time", "nice", "builtin", "xargs", "timeout"]);
const WRAPPER_VALUE_OPTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  sudo: new Set([
    "-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-U", "-T", "-R",
    "--user", "--group", "--close-from", "--chdir", "--host", "--prompt", "--role", "--type", "--other-user",
  ]),
  env: new Set(["-u", "-C", "-S", "--unset", "--chdir", "--split-string"]),
  timeout: new Set(["-s", "-k", "--signal", "--kill-after"]),
  time: new Set(["-f", "-o", "--format", "--output"]),
  exec: new Set(["-a"]),
  nice: new Set(["-n", "--adjustment"]),
  xargs: new Set([
    "-I", "-n", "-P", "-d", "-L", "-s", "-E", "-a",
    "--max-args", "--max-procs", "--delimiter", "--max-lines", "--max-chars", "--eof", "--arg-file",
  ]),
};
const SPLIT_STRING_OPTIONS = new Set(["-S", "--split-string"]);
// 奇数個のバックスラッシュ + 改行は行継続。`\\` + 改行は文字のバックスラッシュ
const LINE_CONTINUATION = new PyRe(String.raw`(?<!\\)((?:\\\\)*)\\\n`);
// fd の番号は単独の語のときだけ数える: `/tmp/version2>&1` の 2 はパスの一部
const FD_DUPLICATION = new PyRe(String.raw`(?:(?<![^\s;&|(])\d+)?[<>]&(?:\d+|-)`);
// `&>file` / `&>>file` / `>&file` は両方の出力の向け先。`&` でコマンドを分けない
const BOTH_STREAMS = new PyRe(String.raw`&(?=>)|(?<=>)&`);
const SCRIPT_RUNNERS = new Set(["ssh", "bash", "sh", "zsh", "dash", "ksh", "su", "eval"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const SHELL_C_OPTION = new PyRe(String.raw`-[A-Za-z]*c[A-Za-z]*`);
const REMOTE_RUNNERS = new Set(["ssh", "docker", "podman", "kubectl", "eval", "busybox", "doas", "pkexec"]);
const CONTAINER_RUNNERS = new Set(["docker", "podman", "kubectl"]);
const KEYWORDS = new Set(["{", "!", "if", "then", "else", "elif", "do", "while", "until"]);
const DURATION = new PyRe(String.raw`^(\d+(\.\d*)?|\.\d+)[smhd]?$`);
const ASSIGNMENT = new PyRe(String.raw`^\w+(\[[^]]*\])?\+?=`);
const REDIRECT = new PyRe(String.raw`^\d*[<>]`);
const BARE_REDIRECT = new PyRe(String.raw`^\d*(>>?|<|>&)$`);
const GLOB_CHARS = new PyRe(String.raw`[*?\[]`);
const HEREDOC_OPENER = new PyRe(String.raw`(?<!<)<<(?!<)(-?)\s*(?:'([^']*)'|"([^"]*)"|([^\s;&|<>()]+))`);
const CODE_READERS = new Set([...SHELLS, "ssh", "eval", "su"]);
const MAX_CWD_CANDIDATES = 16;
// fallback では、前に何があっても `rm` の語なら見る (option 付きの wrapper、/bin/rm、\rm)
const RAW_RM = new PyRe(String.raw`(?:^|[\s;&|(` + "`" + String.raw`/\\])rm\s`);
const DOLLAR_PREFIX = new PyRe(String.raw`\$(?![\w{(])`);
const SEMI_AMP = new PyRe("[;&]");
const WORD_SPLIT = new PyRe(String.raw`[\s()]+`);
const ANGLE = new PyRe("[<>]");
const RAW_END = new PyRe("[;&|\\n`)]");
const QUOTES = new PyRe(`["']`);
const ANY_SPACE = new PyRe(String.raw`\s`);

const DENIAL = (hits: string) => `BLOCKED: 守る場所への rm -f / -r です: ${hits}

これらは消すと戻せません (2026-11-02 に \`rm -rf /dev/null\` で /dev/null が通常ファイルになった)。

本当に消すなら、ユーザーが自分で \`! <command>\` として打つか、このセッションが先にユーザーへ確認します。
`;

/**
 * payload の cwd。Python 版は `payload.get("cwd") or ""` をそのまま文字列の演算に渡すので、文字列でない真の値は使った所で TypeError になる
 * (dict.fromkeys に入れると hash できない list / dict も TypeError)
 */
type Cwd = string | { readonly notStr: string; readonly hashable: boolean };

/** cwd を文字列として使う (Python の `cwd + s` / posixpath.join(cwd, s))。文字列でなければ TypeError */
function cwdStr(cwd: Cwd): string {
  if (typeof cwd === "string") return cwd;
  throw new PyError("TypeError", `can only concatenate str (not "${cwd.notStr}") to str`);
}

/** 判定に使う場所。live は live clone (無い機械では undefined) */
type Places = { readonly home: string; readonly live: string | undefined };

/** Python の s.rfind("\n", 0, end) */
const rfindNewline = (s: string, end: number) => (end <= 0 ? -1 : s.lastIndexOf("\n", end - 1));

/** Python の re.escape (3.7 以降: 特別な字だけを \ で包む) */
const reEscape = (s: string) => s.replace(/[()[\]{}?*+\-|^$\\.&~# \t\n\r\v\f]/g, (c) => `\\${c}`);

/** 引用符の中にある位置か (シェルの引用の規則を簡単に追う) */
function quotedPositions(text: string): boolean[] {
  const inside = new Array<boolean>(text.length).fill(false);
  let quote = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (quote) {
      inside[i] = true;
      if (c === "\\" && quote === '"') {
        i += 1;
        if (i < text.length) inside[i] = true;
      } else if (c === quote) {
        quote = "";
      }
    } else if (c === "\\") {
      i += 1;
    } else if (c === "'" || c === '"') {
      quote = c;
      inside[i] = true;
    }
    i += 1;
  }
  return inside;
}

/** heredoc の本文を落とす。終端の行が無いもの・引用符の中の `<<`・shell に流す heredoc (code) は残す */
function dropHeredocs(text0: string): string {
  let text = text0;
  let pos = 0;
  for (;;) {
    const m = HEREDOC_OPENER.search(text, pos);
    if (m === null) return text;
    const mEnd = m.index + m[0].length;
    pos = mEnd;
    if (quotedPositions(text)[m.index]) continue;
    const bodyStart = text.indexOf("\n", mEnd);
    if (bodyStart === -1) continue;
    // heredoc が付いたパイプラインだけを見る: `bash x; cat > f <<EOF` の受け手は cat、`cat <<EOF | bash` は bash
    const openerLine = text.slice(rfindNewline(text, m.index) + 1, m.index);
    const openerCommand = `${SEMI_AMP.split(openerLine).at(-1)} ${SEMI_AMP.split(text.slice(mEnd, bodyStart))[0]}`;
    if (WORD_SPLIT.split(openerCommand).some((w) => CODE_READERS.has(basename(w)))) continue;
    const delimiter = (m[2] ?? m[3] ?? m[4] ?? "").replace(/^\\+/, "");
    // bash が本文を終えるのは区切り語ちょうどの行だけ (<<- は先頭のタブも落とす)。字下げした区切り語は本文のうち
    const indent = m[1] ? String.raw`\t*` : "";
    const end = new PyRe(`^${indent}${reEscape(delimiter)}$`, "m").search(text.slice(bodyStart + 1));
    if (end === null) continue;
    text = text.slice(0, bodyStart) + text.slice(bodyStart + 1 + end.index + end[0].length);
  }
}

function under(path: string, base: string): boolean {
  return path === base || path.startsWith(`${pyRstrip(base, "/")}/`);
}

function norm(path0: string): string {
  const path = normpath(path0);
  return path.startsWith("//") ? `/${path.replace(/^\/+/, "")}` : path;
}

function systemPath(path: string): boolean {
  return SYSTEM_DIRS.some((d) => under(path, d)) && !under(path, "/dev/shm");
}

function protectedPath(path0: string, p: Places): boolean {
  const path = norm(path0);
  if (systemPath(path)) return true;
  if (dirname(path) === p.home) return true;
  const bases = [`${p.home}/.claude`, ...(p.live === undefined ? [] : [p.live])];
  return bases.some((d) => under(path, d) || under(d, path));
}

function childProtected(directory0: string, p: Places): boolean {
  const directory = norm(directory0);
  if (systemPath(directory) || under(p.home, directory)) return true;
  const bases = [`${p.home}/.claude`, ...(p.live === undefined ? [] : [p.live])];
  return bases.some((d) => under(directory, d)) || (p.live !== undefined && under(p.live, directory));
}

/** 語を絶対パスに展開する。展開できないもの ($HOME 以外の変数・`~user`・cwd の無い相対パス) は undefined */
function expand(token0: string, home: string, cwd: Cwd): string | undefined {
  let token = token0;
  if (DOLLAR_PREFIX.match(token)) token = token.slice(1);
  if (!token) return undefined;
  if (token === "~+" || token.startsWith("~+/")) {
    if (!pyCwdTruthy(cwd)) return undefined;
    token = cwdStr(cwd) + token.slice(2);
  } else if (token === "~" || token.startsWith("~/")) {
    token = home + token.slice(1);
  } else {
    for (const prefix of ["${HOME}", "$HOME"]) {
      const next = token.slice(prefix.length, prefix.length + 1);
      if (token.startsWith(prefix) && (next === "" || next === "/")) {
        token = home + token.slice(prefix.length);
        break;
      }
    }
  }
  if (token.startsWith("~") || token.includes("$") || token.includes("`")) return undefined;
  if (!token.startsWith("/")) {
    if (!pyCwdTruthy(cwd)) return undefined;
    if (typeof cwd !== "string") throw new PyError("TypeError", `expected str, bytes or os.PathLike object, not ${cwd.notStr}`);
    token = pathJoin(cwd, token);
  }
  return token;
}

const pyCwdTruthy = (cwd: Cwd) => typeof cwd !== "string" || cwd !== "";

function hitsTarget(token: string, p: Places, cwd: Cwd): boolean {
  const path = expand(token, p.home, cwd);
  if (path === undefined) return false;
  const glob = GLOB_CHARS.search(path);
  if (glob === null) return protectedPath(path, p);
  if (path.slice(glob.index).split("/").includes("..")) return true;
  const prefix = path.slice(0, glob.index);
  const directory = prefix.endsWith("/") ? prefix : dirname(prefix);
  return childProtected(directory || "/", p);
}

function* splitCommands(tokens: string[]): Generator<string[]> {
  let segment: string[] = [];
  for (const token of tokens) {
    if (token && [...token].every((c) => OPERATOR_CHARS.has(c))) {
      if (segment.length > 0) yield segment;
      segment = [];
    } else {
      segment.push(token);
    }
  }
  if (segment.length > 0) yield segment;
}

/** 先頭のリダイレクト・代入・予約語・wrapper (値を取るオプションごと) を飛ばした、コマンド語の位置 */
function headIndex(tokens: string[]): number | undefined {
  let i = 0;
  while (i < tokens.length) {
    const word = tokens[i] as string;
    if (REDIRECT.match(word)) {
      i += BARE_REDIRECT.match(word) ? 2 : 1;
      continue;
    }
    if (!word || KEYWORDS.has(word) || ASSIGNMENT.match(word)) {
      i += 1;
      continue;
    }
    const name = basename(word);
    if (!WRAPPERS.has(name)) return i;
    i += 1;
    while (i < tokens.length && (tokens[i] as string).startsWith("-")) {
      i += WRAPPER_VALUE_OPTIONS[name]?.has(tokens[i] as string) ? 2 : 1;
    }
    if (name === "timeout" && i < tokens.length && DURATION.match(tokens[i] as string)) i += 1;
  }
  return undefined;
}

const longOptionFlags = (name: string) => name !== "" && ("force".startsWith(name) || "recursive".startsWith(name));

/** re.split(r"[<>]", arg, maxsplit=1)[0] */
const cutRedirect = (arg: string) => ANGLE.split(arg, 1)[0] as string;

function rmHits(segment: string[], p: Places, cwd: Cwd): string[] {
  const i = headIndex(segment);
  if (i === undefined || basename(cutRedirect(segment[i] as string)) !== "rm") return [];
  let flagged = false;
  const targets: string[] = [];
  let optionsEnded = false;
  const args = segment.slice(i + 1);
  for (let k = 0; k < args.length; k++) {
    const arg = args[k] as string;
    if (REDIRECT.match(arg)) {
      if (BARE_REDIRECT.match(arg)) k++;
      continue;
    }
    if (!optionsEnded && arg === "--") optionsEnded = true;
    else if (!optionsEnded && arg.startsWith("--")) flagged = flagged || longOptionFlags(arg.slice(2));
    else if (!optionsEnded && arg.startsWith("-") && [...arg].length > 1) flagged = flagged || [...arg.slice(1)].some((c) => "frR".includes(c));
    else {
      const target = pyRstrip(cutRedirect(arg), "`");
      if (target) targets.push(target);
    }
  }
  if (!flagged) return [];
  return targets.filter((t) => hitsTarget(t, p, cwd));
}

/** shlex が閉じない引用符で読めなかった塊: `rm` の語ごとに次の区切りまでを、引用符を外して空白で分けて読む */
function rawHits(text: string, p: Places, cwd: Cwd): string[] {
  const hits: string[] = [];
  for (const m of RAW_RM.finditer(text)) {
    const piece = RAW_END.split(text.slice(m.index + m[0].length), 1)[0] as string;
    hits.push(...rmHits(["rm", ...pySplit(QUOTES.sub(piece, () => ""))], p, cwd));
  }
  return hits;
}

function operandsOf(args: string[]): string[] {
  const out: string[] = [];
  for (let k = 0; k < args.length; k++) {
    const arg = args[k] as string;
    if (REDIRECT.match(arg)) {
      if (BARE_REDIRECT.match(arg)) k++;
      continue;
    }
    if (cutRedirect(arg)) out.push(cutRedirect(arg));
  }
  return out;
}

/** cd / pushd の行き先。引数なしは HOME、`cd -` と展開できないものは "" (相対パスを見ない候補) */
function nextCwd(segment: string[], i: number, home: string, cwd: Cwd): string {
  const operands = operandsOf(segment.slice(i + 1)).filter((a) => !a.startsWith("-") || a === "-");
  if (operands.length === 0) return home;
  if (operands[0] === "-") return "";
  const target = expand(operands[0] as string, home, cwd);
  return target ? norm(target) : "";
}

/** list(dict.fromkeys(items))。hash できない cwd (list / dict) は TypeError */
function unique(items: Cwd[]): Cwd[] {
  const out: Cwd[] = [];
  for (const it of items) {
    if (typeof it !== "string") {
      if (!it.hashable) throw new PyError("TypeError", `unhashable type: '${it.notStr}'`);
      if (!out.includes(it)) out.push(it);
    } else if (!out.includes(it)) out.push(it);
  }
  return out;
}

function splitStringValues(segment: string[], limit: number): string[] {
  const prefix = segment.slice(0, limit);
  const values: string[] = [];
  prefix.forEach((token, k) => {
    if (SPLIT_STRING_OPTIONS.has(token) && k + 1 < prefix.length) values.push(prefix[k + 1] as string);
    else if (token.startsWith("--split-string=")) values.push(token.slice(token.indexOf("=") + 1));
    else if (token.startsWith("-S") && [...token].length > 2) values.push(token.slice(2));
  });
  return values;
}

function chunkHits(text0: string, p: Places, cwds0: Cwd[], depth = 3): string[] {
  const text = BOTH_STREAMS.sub(
    FD_DUPLICATION.sub(
      LINE_CONTINUATION.sub(text0, (m) => m[1] ?? ""),
      () => " ",
    ),
    () => "",
  );
  let tokens: string[];
  try {
    tokens = shlexTokens(text, { punctuationChars: ";&|()`\n", whitespace: " \t\r", whitespaceSplit: true, commenters: "" });
  } catch (e) {
    if (!(e instanceof PyError && e.name === "ValueError")) throw e;
    return cwds0.flatMap((cwd) => rawHits(text, p, cwd));
  }
  let cwds = cwds0;
  const hits: string[] = [];
  for (const segment of splitCommands(tokens)) {
    for (const cwd of cwds) hits.push(...rmHits(segment, p, cwd));
    const i = headIndex(segment);
    if (depth) {
      for (const value of splitStringValues(segment, i === undefined ? segment.length : i)) hits.push(...chunkHits(value, p, cwds, depth - 1));
    }
    if (i === undefined) continue;
    const name = basename(segment[i] as string);
    if (name === "cd" || name === "pushd") {
      const moved = cwds.map((cwd) => nextCwd(segment, i, p.home, cwd));
      // cd は失敗しうる (`cd /missing; rm -rf .ssh`) し、サブシェルの cd は外に漏れない (`(cd /tmp); rm -rf .ssh`) ので、
      // 元の場所も候補に残す。元の cwd と新しい候補を残す (新しいものが後ろの rm の走る場所)
      const merged = unique([...cwds, ...moved]);
      cwds = [...merged.slice(0, 1), ...merged.slice(1).slice(-(MAX_CWD_CANDIDATES - 1))];
    }
    if (REMOTE_RUNNERS.has(name)) {
      for (let j = i + 1; j < segment.length; j++) {
        // `docker rm <container>` は docker 自身の subcommand。コマンドを起こすのは exec / run だけ
        if (CONTAINER_RUNNERS.has(name) && !segment.slice(i + 1, j).some((w) => w === "exec" || w === "run")) continue;
        if (basename(segment[j] as string) === "rm") {
          for (const cwd of cwds) hits.push(...rmHits(segment.slice(j), p, cwd));
        }
      }
    }
    if (depth && SCRIPT_RUNNERS.has(name)) {
      let args = segment.slice(i + 1);
      if (SHELLS.has(name)) {
        // -c の code 文字列だけが code。後ろの語は $0 と位置引数のデータ
        args = args
          .slice(0, -1)
          .flatMap((a, k) => (SHELL_C_OPTION.fullmatch(a) ? [args[k + 1] as string] : []))
          .slice(0, 1);
      }
      for (const arg of args) {
        if (ANY_SPACE.search(arg)) hits.push(...chunkHits(arg, p, cwds, depth - 1));
      }
    }
  }
  return hits;
}

function findHits(command: string, surfaced: string, p: Places, cwd: Cwd): string[] {
  const extra = surfaced.startsWith(command) ? surfaced.slice(command.length) : surfaced;
  const hits: string[] = [];
  for (const chunk of [command, extra]) hits.push(...chunkHits(dropHeredocs(chunk), p, [cwd]));
  return hits;
}

/** live clone: ~/.claude/hook-scripts の向け先の親。無ければ ~/.claude/CLAUDE.md の向け先の dir。どちらも無ければ undefined */
function liveClone(rawHome: string): string | undefined {
  const link = pathJoin(rawHome, ".claude", "hook-scripts");
  if (lexists(link)) return dirname(realpath(link));
  return liveCloneDir(rawHome);
}

function check(payload: PyVal, env: Readonly<Record<string, string | undefined>>): string[] {
  const raw = pyGet(pyGet(payload, "tool_input", new Map()), "command", "");
  if (!pyTruthy(raw)) return [];
  // _shell_c.surface は文字列でない真の値に re の TypeError を投げる
  if (typeof raw !== "string") throw notStr(raw);
  const command = raw;
  const surfaced = surface(command);
  const rawHome = env.HOME;
  if (rawHome === undefined) throw new PyError("KeyError", "'HOME'");
  // 相対パスでは live clone を引けず、守れないまま通すことになる (Python 版は script の置き場から引くので守れる)
  if (absoluteHome(rawHome) === undefined) throw new PyError("ValueError", "HOME is empty or relative");
  const places: Places = { home: norm(rawHome), live: liveClone(rawHome) };
  const cwdVal = pyGet(payload, "cwd", null);
  const cwd: Cwd = !pyTruthy(cwdVal)
    ? ""
    : typeof cwdVal === "string"
      ? cwdVal
      : { notStr: pyTypeName(cwdVal), hashable: !(Array.isArray(cwdVal) || isDict(cwdVal)) };
  return findHits(command, surfaced, places, cwd);
}

export const blockDestructiveRm: Handler = async (ctx) => {
  let payload: PyVal;
  try {
    payload = await loadStdinPayload(ctx);
  } catch {
    ctx.err("BLOCKED: hook input could not be parsed; refusing to guess.\n");
    return 2;
  }
  let hits: string[];
  try {
    hits = check(payload, ctx.env);
  } catch (e) {
    const name = e instanceof Error && e.name !== "Error" ? e.name : "Exception";
    ctx.err(`BLOCKED: rm check failed (${name}); refusing to guess.\n`);
    return 2;
  }
  if (hits.length > 0) {
    ctx.err(stderrText(DENIAL(hits.join(", "))));
    return 2;
  }
  return 0;
};
