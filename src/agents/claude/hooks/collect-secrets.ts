// ~/.config/claude-mcp/secrets.env から 1 つの値を読む。shell 版が呼んでいた hook-scripts/secrets-env-get (Python) を移したもの。
// ファイルは bin/claude-mcp-secrets-sync が `export NAME=<shlex で引用した値>` の行で書く。shell には渡さず shlex の規則で読むので、
// 値にコードを書かれても走らない。読めない行は飛ばし、中身を出さない。
import { readFileSync } from "node:fs";
import { join } from "node:path";

class ShlexError extends Error {}

/** Python の shlex.split(s) (posix、comments なし) */
export function shlexSplit(s: string): string[] {
  const words: string[] = [];
  let cur = "";
  let inWord = false;
  let i = 0;
  const isWs = (c: string) => c === " " || c === "\t" || c === "\r" || c === "\n";
  while (i < s.length) {
    const c = s[i]!;
    if (isWs(c)) {
      if (inWord) words.push(cur);
      cur = "";
      inWord = false;
      i++;
      continue;
    }
    inWord = true;
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) throw new ShlexError("No closing quotation");
      cur += s.slice(i + 1, end);
      i = end + 1;
      continue;
    }
    if (c === '"') {
      i++;
      for (;;) {
        if (i >= s.length) throw new ShlexError("No closing quotation");
        const d = s[i]!;
        if (d === '"') {
          i++;
          break;
        }
        if (d === "\\") {
          if (i + 1 >= s.length) throw new ShlexError("No closing quotation");
          const e = s[i + 1]!;
          // "..." の中の \ は \ と " の前でだけ escape になる。ほかは \ ごと残す
          cur += e === '"' || e === "\\" ? e : `\\${e}`;
          i += 2;
          continue;
        }
        cur += d;
        i++;
      }
      continue;
    }
    if (c === "\\") {
      if (i + 1 >= s.length) throw new ShlexError("No escaped character");
      cur += s[i + 1];
      i += 2;
      continue;
    }
    cur += c;
    i++;
  }
  if (inWord) words.push(cur);
  return words;
}

/** NAME の値。ファイルや名前が無い・値が空なら undefined (secrets-env-get の exit 1) */
export function secretsEnvGet(home: string, name: string): string | undefined {
  if (name === "") return undefined;
  let text: string;
  try {
    // Python は UTF-8 で読み、読めなければ落ちる (何も出さない)
    text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(join(home, ".config", "claude-mcp", "secrets.env")));
  } catch {
    return undefined;
  }
  const prefix = `export ${name}=`;
  let found: string | undefined;
  // Python の text mode は \r\n と \r も行の区切りにする
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (!line.startsWith(prefix)) continue;
    let parts: string[];
    try {
      parts = shlexSplit(line.slice(prefix.length));
    } catch {
      continue;
    }
    // 後の行が勝つ。単語が 2 つ以上の行は値にしない
    if (parts.length <= 1) found = parts[0] ?? "";
  }
  return found || undefined;
}
