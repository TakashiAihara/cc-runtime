// ファイル系の道具 (read / grep / glob / write / edit / apply_patch / notebook_*) が触るパス (Python 版の tool_paths)。
import type { Json } from "../../../core/payload.ts";
import { PyError } from "../../../core/py-error.ts";
import type { GuardCtx } from "./context.ts";
import { joinedPath, rootOf, spellings, type ToolInput } from "./paths.ts";
import { PATH_KEYS } from "./tables.ts";

// Python の re.findall(r"^\*\*\* [A-Za-z ]+?: ?(.+?)\r?$", patch, re.M) を行ごとに当てる (Python の . と re.M の ^ $ は \n だけで区切る)
const PATCH_LINE = /^\*\*\* [A-Za-z ]+?: ?([^\n]+?)\r?$/;

/** 道具が触るパスの spellings。見つからなければ ValueError (止める) */
export function toolPaths(g: GuardCtx, tool: string, ti: ToolInput): string[] {
  const paths: Json[] = PATH_KEYS.filter((k) => Object.hasOwn(ti, k)).map((k) => ti[k] as Json);
  if (tool === "apply_patch") {
    // patch の本文はどの欄にあってもよい (`*** ` を含む文字列の欄は全部読む)
    const patches = Object.values(ti).filter((v): v is string => typeof v === "string" && v.includes("*** "));
    if (patches.length === 0) throw new PyError("ValueError", "apply_patch input has no patch text");
    for (const patch of patches) {
      for (const line of patch.split("\n")) {
        const m = PATCH_LINE.exec(line);
        if (m !== null) paths.push(m[1] ?? "");
      }
    }
  } else if (tool === "grep" || tool === "glob") {
    if (!Object.hasOwn(ti, "path")) paths.push(rootOf(g, ti));
    const pattern = tool === "glob" && Object.hasOwn(ti, "pattern") ? ti.pattern : undefined;
    if (typeof pattern === "string" && (pattern.startsWith("/") || pattern.startsWith("~"))) {
      const k = pattern.search(/[*?[]/);
      paths.push((k < 0 ? pattern : pattern.slice(0, k)) || "/");
    }
  }
  if (paths.length === 0) throw new PyError("ValueError", `no path argument found for ${tool}`);
  return paths.flatMap((p) => spellings(g, joinedPath(g, p, ti)));
}
