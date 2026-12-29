// `sh -c '<cmd>'` の中身を表に出す。claude-config の hook-scripts/_shell_c.py を移したもの。
//
// Bash の関門 (block-* など) は、規則を説明する文 ("never run `-paR`") に当たらないよう、引用の中を伏せてから照らす。
// メモや grep の pattern、commit message ではそれで正しいが、`bash -c '<cmd>'` だけは走らせる命令が引用の中にある。
// 伏せると空に照らすことになり、素通りする (実例: 配線済みの関門が塞ぐ命令が `setsid nohup bash -c '<cmd>'` で通った)。
//
// surface(text) は中の命令を後ろに足し、関門が包みと中身の両方を見られるようにする。入れ子は数段まで追う。
// heredoc の本文はデータ (規則を書き留める場所) なので、`sh -c` を探す前に落とす。
import { pyCompile } from "./collect-pyregex.ts";

const SHELL_C_SRC = String.raw`\b(?:ba|z|k|da)?sh\s+-[A-Za-z]*c\s+('([^']*)'|"([^"]*)")`;
const HEREDOC_SRC = String.raw`<<-?\s*['"]?(\w+)['"]?`;
const MAX_DEPTH = 3;

/** heredoc の本文を落とす (閉じない heredoc はそこから後ろを全部落とす) */
export function dropHeredocs(text0: string): string {
  let text = text0;
  for (;;) {
    const heredoc = pyCompile(HEREDOC_SRC);
    const match = heredoc.exec(text);
    if (match === null) return text;
    const tag = match[1] ?? "";
    const startAfter = match.index + match[0].length;
    // tag は \w だけなので、そのまま pattern に書ける (Python の re.escape も \w の字は変えない)
    const end = pyCompile(String.raw`^\s*${tag}\s*$`, "m").exec(text.slice(startAfter));
    if (end === null) return text.slice(0, match.index);
    text = `${text.slice(0, match.index)} ${text.slice(startAfter + end.index + end[0].length)}`;
  }
}

/** text に、中の `sh -c '...'` の中身を 1 行ずつ足したものを返す */
export function surface(text: string, depth = MAX_DEPTH): string {
  if (!text) return text;
  const parts = [text];
  let frontier = [dropHeredocs(text)];
  for (let d = 0; d < depth; d++) {
    const found: string[] = [];
    for (const chunk of frontier) {
      for (const m of chunk.matchAll(pyCompile(SHELL_C_SRC))) {
        const inner = m[2] !== undefined ? m[2] : m[3];
        if (inner) found.push(inner);
      }
    }
    if (found.length === 0) break;
    parts.push(...found);
    frontier = found;
  }
  return parts.join("\n");
}
