// shell の `command -v <name>` の代わり。hook・statusline・run-cmd の which はすべてここを通す。
// Bun.which は PATH の空の要素 ("a::b" や先頭・末尾の ":") を飛ばすが、bash はそれを今のディレクトリとして引く。
// shell 版と同じ道具を見つけるよう、PATH は自分で引く
import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

type Env = Readonly<Record<string, string | undefined>>;

function isExecFile(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * `command -v <name>` と同じ: "/" を含む名前は実行できるファイルならそのまま、含まなければ env の PATH を前から引く
 * (空の要素は "." と読む)。見つからなければ undefined。
 * 返す path は必ず "/" を含む ("." で見つけたものは ./name)。"/" の無い名前を spawn に渡すと、spawn が PATH を
 * 引き直して (空の要素を飛ばして) 別のものを起こしうるため。
 * cwd を渡すと、PATH の相対の要素はそこから引き、見つけたものは絶対 path で返す (`cd <cwd> && cmd` と同じ。
 * spawn に cwd を渡す呼び手が、自分の今のディレクトリと食い違わないように)
 */
export function commandV(name: string, env: Env, cwd?: string): string | undefined {
  if (name === "") return undefined;
  if (name.includes("/")) return isExecFile(cwd === undefined ? name : resolve(cwd, name)) ? name : undefined;
  for (const d of (env.PATH ?? "").split(":")) {
    const p = join(d === "" ? "." : d, name);
    if (cwd !== undefined && !isAbsolute(p)) {
      const abs = resolve(cwd, p);
      if (isExecFile(abs)) return abs;
      continue;
    }
    if (isExecFile(p)) return p.includes("/") ? p : `./${p}`;
  }
  return undefined;
}
