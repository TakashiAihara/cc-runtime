// Devin が非対話 (`devin -p` / `--print`) で動いているか。devin-delegate などの非対話の実行でも hook は走る。
// その prompt は仕様書で "done" などを含みうるので、対話の session 向けの処理 (Wrap-up の押し戻し、herdr への表示) は止める。
// 祖先を辿り、devin のプロセスの argv に -p / --print があるかを見る。env では見ない (env は子に継がれる)。
import { argvOf, commOf, ppidOf } from "../../core/process-tree.ts";

/**
 * devin の argv が非対話の起動か。argv[0] は実行ファイルなので除き、-- の後ろは prompt の本文なので見ない。
 * 短い形は束ねてよい (-dp は -p を含む)。-r (resume) の後ろの文字はその値なので見ない (-rp は -p ではない)。
 * --prompt-file は対話の session の最初の prompt を渡すだけなので、非対話にしない
 */
export function isPrintArgv(args: readonly string[]): boolean {
  for (const a of args.slice(1)) {
    if (a === "--") break;
    if (a === "--print" || a.startsWith("--print=")) return true;
    if (a.startsWith("-") && !a.startsWith("--") && a.length > 1) {
      for (const ch of a.slice(1)) {
        if (ch === "p") return true;
        if (ch === "r") break;
      }
    }
  }
  return false;
}

/** 祖先 (12 段まで) の devin が非対話で動いていれば true。devin が見つからない・argv が読めなければ false (対話の側に倒す) */
export function devinIsPrintMode(selfPid: number = process.pid): boolean {
  let pid = selfPid;
  for (let i = 0; i < 12; i++) {
    const ppid = ppidOf(pid);
    if (ppid === 0) return false;
    const args = argvOf(ppid);
    if (args.length > 0) {
      const base = (args[0] ?? "").split("/").pop() ?? "";
      if ((base === "devin" || base.startsWith("devin-") || commOf(ppid) === "devin") && isPrintArgv(args)) return true;
    }
    if (ppid <= 1) return false;
    pid = ppid;
  }
  return false;
}
