// Bun の版の正は .mise.toml。setup-bun は .mise.toml を読めず (v2.2.0)、workflow にも版を直に書いているので、食い違いをここで落とす。
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pkg from "../../package.json" with { type: "json" };

const root = join(import.meta.dir, "..", "..");
const mise = Bun.TOML.parse(readFileSync(join(root, ".mise.toml"), "utf8")) as { tools: { bun: string } };
const pinned = mise.tools.bun;

test(".mise.toml の bun は 1 つの版に固定してある", () => {
  expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
});

// PATH に別の版の bun が先にあると、.mise.toml があっても効かない (別の場所で起動したシェルの PATH を継いだプロセスなど)。
test("spec を流している bun は .mise.toml の版 (違うなら `mise exec -- bun ...` で流す)", () => {
  expect(Bun.version).toBe(pinned);
});

test("@types/bun は .mise.toml の版", () => {
  expect(pkg.devDependencies["@types/bun"]).toBe(pinned);
});

test("workflow の setup-bun はどれも .mise.toml の版を指定する", () => {
  const dir = join(root, ".github", "workflows");
  const steps = readdirSync(dir).flatMap((file) => {
    const { jobs } = Bun.YAML.parse(readFileSync(join(dir, file), "utf8")) as {
      jobs: Record<string, { steps?: { uses?: string; with?: Record<string, unknown> }[] }>;
    };
    return Object.entries(jobs).flatMap(([job, { steps = [] }]) =>
      steps.filter((s) => s.uses?.startsWith("oven-sh/setup-bun@")).map((s) => ({ at: `${file} ${job}`, version: s.with?.["bun-version"] })),
    );
  });

  expect(steps).not.toBeEmpty();
  expect(steps.filter((s) => s.version !== pinned)).toEqual([]);
});
