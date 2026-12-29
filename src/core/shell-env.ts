// shell の hook が暗黙に持っていた値 (bash の $PWD) を TS で同じに取る。
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { pyRstrip } from "./text.ts";

/**
 * bash の $PWD。bash は受け継いだ PWD が今の cwd と同じ dir を指す絶対パスならそれを使い (symlink 越しの名前が残る)、
 * そうでなければ getcwd() にする
 */
export function shellPwd(env: Readonly<Record<string, string | undefined>>): string {
  const cwd = process.cwd();
  const pwd = env.PWD;
  if (pwd !== undefined && isAbsolute(pwd)) {
    try {
      const a = statSync(pwd);
      const b = statSync(".");
      if (a.dev === b.dev && a.ino === b.ino) return pwd;
    } catch {
      // 消えた dir
    }
  }
  return cwd;
}

/** bash の `$(...)`: 末尾の改行をすべて落とす */
export function chompAll(s: string): string {
  return pyRstrip(s, "\n");
}

/** `date -u +%Y-%m-%dT%H:%M:%SZ` */
export function utcStamp(d: Date = new Date()): string {
  return `${d.toISOString().slice(0, 19)}Z`;
}
