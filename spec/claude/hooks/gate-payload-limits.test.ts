// PreToolUse の gate は、4300 桁を越える整数 (Python の json.load も 3.11 以降は ValueError) と 9999 段以上の入れ子を
// 読めない入力として止める (exit 2)。前は Bun の読み手の一部が両方とも読み、深すぎると RangeError で落ちていた
// (exit 1 = Claude Code は止めない) ので、Python 版で止めていた入力が通っていた。境目の両側を全部の gate で見る。
// 境目の深さで止まるかは Python の版で違う (3.12.13 は payload 全体で 9997 段を読み 9998 段から RecursionError、3.14 は 5 万段も読む) ので、
// 境目のテストは Bun 版だけで見る。桁と 200000 段のテストは両版で見る
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { HOOKS } from "../../../src/agents/claude/hooks/index.ts";
import { expectAllowed, gate, nested, PARSE_DENIAL } from "../../lib/py-gate.ts";
import { Sandbox } from "../../lib/sandbox.ts";
import { bunOnly, type HookName } from "../../lib/targets.ts";

let sb: Sandbox;
beforeEach(() => {
  sb = new Sandbox();
});
afterEach(() => sb.dispose());

const GATES: HookName[] = [
  "block-background-output-truncation",
  "block-claude-config-hardcoded-path",
  "block-destructive-rm",
  "block-git-worktree",
  "block-hand-rolled-port-kill",
  "block-infisical-read",
  "block-pipe-exit-misread",
  "block-pr-ready-without-milestone",
  "block-python-heredoc-replace",
  "block-redundant-cd",
  "block-scratchpad-hardcoded-path",
  "warn-repo-outside-attached-task",
];

// 新しい関門が GATES から黙って漏れないようにする。dangerous-command-guard は記録するだけで止めないので関門に数えない。
// redact-pre-tool-use は deny するが、読めない payload は Python 版も止めずに抜けるので入れない
test("GATES は HOOKS の block-* と warn-repo-outside-attached-task の全部", () => {
  const gates = Object.keys(HOOKS).filter((n) => n.startsWith("block-") || n === "warn-repo-outside-attached-task");
  expect([...GATES].sort() as string[]).toEqual(gates.sort());
});

const payload = (extra: string) => `{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"ls"},"x":${extra}}`;

const expectParseDenial = async (name: HookName, extra: string) => {
  const r = await gate(sb, name, payload(extra));
  expect({ exit: r.exitCode, stderr: r.stderr }).toEqual({ exit: 2, stderr: PARSE_DENIAL });
};

for (const name of GATES) {
  describe(`${name}: 読める入力の上限`, () => {
    // 符号は桁に数えない
    test("4301 桁の整数は読めないので止める (正・負)", async () => {
      await expectParseDenial(name, "1".repeat(4301));
      await expectParseDenial(name, `-${"1".repeat(4301)}`);
    });
    test("4300 桁の整数は読む (正・負)", async () => {
      expectAllowed(await gate(sb, name, payload(`[${"9".repeat(4300)},-${"9".repeat(4300)}]`)));
    });
    test("4300 桁を越える小数は読む", async () => {
      expectAllowed(await gate(sb, name, payload(`[0.${"1".repeat(5000)},${"1".repeat(4301)}.0]`)));
    });
    test("浅い入れ子を 1 万個並べても読む (深さは並びでなく入れ子で数える)", async () => {
      expectAllowed(await gate(sb, name, payload(`[${Array(10000).fill("[]").join(",")}]`)));
    });
    // 外側の object が 1 段なので、nested(n) は payload 全体で n + 1 段
    bunOnly("9999 段の入れ子は読めないので止める", async () => {
      await expectParseDenial(name, nested(9998));
    });
    test("200000 段の入れ子は読めないので止める", async () => {
      await expectParseDenial(name, nested(200000));
    });
    bunOnly("9998 段の入れ子は読む", async () => {
      expectAllowed(await gate(sb, name, payload(nested(9997))));
    });
  });
}
