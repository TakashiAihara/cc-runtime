import { existsSync } from "node:fs";
import { join } from "node:path";

/** この repo (cc-runtime) の根 */
export const ROOT = join(import.meta.dir, "..", "..");

/**
 * テストが「claude-config の中身」として読む場所 (settings.json、bin/、shell 版の hook-scripts/)。
 * - CC_IMPL=shell: 今の shell 実装と見比べるため、claude-config の checkout を CLAUDE_CONFIG_REPO で指す (必須)
 * - CC_IMPL=bun (既定): spec/fixtures/claude-config を使う。テストが要る項目だけを持つ最小の中身で、redact/rules.json だけは本物の写し
 */
function resolveRepo(): string {
  const impl = process.env.CC_IMPL ?? "bun";
  if (impl === "shell") {
    const dir = process.env.CLAUDE_CONFIG_REPO;
    if (!dir || !existsSync(join(dir, "hook-scripts"))) {
      throw new Error("CC_IMPL=shell では CLAUDE_CONFIG_REPO に claude-config の checkout を指してください");
    }
    return dir;
  }
  return join(ROOT, "spec", "fixtures", "claude-config");
}

/** claude-config の中身 (上の説明を参照) */
export const REPO = resolveRepo();
