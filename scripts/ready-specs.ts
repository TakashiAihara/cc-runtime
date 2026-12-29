// Bun 版でもう流せる spec のファイルを 1 行ずつ出す (CI が `bun test $(bun scripts/ready-specs.ts)` で使う)。
// hook は src/agents/claude/hooks/index.ts に名前があれば spec/claude/hooks/<名前>.test.ts を流す。
// event の入口 (event:<Event>) は全部そろったら spec/claude/hooks/event-stubs.test.ts を流す。
// statusline は src/agents/claude/statusline/index.ts の READY が true になったら spec/claude/statusline/ を流す。
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { HOOKS } from "../src/agents/claude/hooks/index.ts";
import { READY as STATUSLINE_READY } from "../src/agents/claude/statusline/index.ts";
import { bunHasDevin, DEVIN_HOOKS, EVENT_HOOKS } from "../spec/lib/targets.ts";

const root = join(import.meta.dir, "..");
const files: string[] = ["spec/harness", "spec/cli.test.ts", "spec/core"];
for (const name of Object.keys(HOOKS)) {
  const f = `spec/claude/hooks/${name}.test.ts`;
  if (existsSync(join(root, f))) files.push(f);
}
if (EVENT_HOOKS.every((e) => `event:${e}` in HOOKS)) files.push("spec/claude/hooks/event-stubs.test.ts");
// hook の名前を持たない、複数の gate にまたがる spec
files.push("spec/claude/hooks/gate-payload-limits.test.ts");
if (STATUSLINE_READY) {
  for (const f of readdirSync(join(root, "spec", "claude", "statusline"))) if (f.endsWith(".test.ts")) files.push(`spec/claude/statusline/${f}`);
}
// Devin の hook は、Bun 版にその名前があれば spec/devin/<名前>.test.ts と spec/devin/<名前>-*.test.ts を流す
const devinDir = join(root, "spec", "devin");
const devinFiles = existsSync(devinDir) ? readdirSync(devinDir).filter((f) => f.endsWith(".test.ts")) : [];
for (const name of DEVIN_HOOKS) {
  if (!bunHasDevin(name)) continue;
  for (const f of devinFiles) if (f === `${name}.test.ts` || f.startsWith(`${name}-`)) files.push(`spec/devin/${f}`);
}
process.stdout.write(`${files.join("\n")}\n`);
