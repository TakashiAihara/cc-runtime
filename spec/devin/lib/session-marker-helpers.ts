// devin-session-marker のテストの道具。
//   - 祖先の devin を偽る (shebang 直の script は Linux では comm が script 名になる)
//   - hook を bash の関数にして、偽 devin の子の bash の中から呼べるようにする
//   - テストを流している自分が本物の devin の中にいるかを /proc で見る
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Sandbox, shq } from "../../lib/sandbox.ts";
import { devinHookCommand } from "../../lib/targets.ts";

/** /proc がある (祖先を判定できる)。pid marker の節はこれが前提 */
export const HAS_PROC = existsSync("/proc/self/stat");

/**
 * テストを流しているプロセスの祖先に本物の devin がいるか。/proc が無ければ判定できないので true。
 * いると、devin の外を前提にしたテストに本物の devin の pid marker が混ざる (そのテストは飛ばす)
 */
export function insideRealDevin(): boolean {
  if (!HAS_PROC) return true;
  let pid = process.pid;
  for (let i = 0; i < 64 && pid > 1; i++) {
    let stat: string;
    try {
      stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    } catch {
      return false;
    }
    const comm = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
    if (comm === "devin") return true;
    pid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
  }
  return false;
}

/** 偽の devin (`"$@"` を子として走らせるだけ)。comm が devin になる。絶対パスを返す */
export function fakeDevin(sb: Sandbox): string {
  return sb.write(join("fakedevin", "devin"), '#!/bin/bash\n"$@"\n', 0o755);
}

/**
 * bash -c の頭に付ける、hook を呼ぶ関数 `hook` の定義。入れ子の bash にも渡るよう export -f する
 * (偽 devin も bash なので、env の BASH_FUNC_hook%% はそのまま下へ継がれる)
 */
export function hookFn(): string {
  return `hook() { ${devinHookCommand("session-marker").map(shq).join(" ")} "$@"; }; export -f hook\n`;
}

/** marker dir の中身 (無ければ空)。順は名前順 */
export function markers(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).sort();
}
