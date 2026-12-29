// settings.json の hook の配線と、ここでテストしている hook (targets.ts の SHELL_HOOKS) が噛み合っているか。
// 他のテストは hook を直に叩くので、settings.json から外れたり名前を間違えたりしても全部通ってしまう。
// ここは shell 版の配線 (~/.claude/hook-scripts/... と hook-run の包み方) を見るので shellOnly。
import { describe, expect } from "bun:test";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { join, normalize } from "node:path";
import { REPO } from "../../lib/repo.ts";
import { EVENT_HOOKS, SHELL_HOOK_FILES, shellOnly } from "../../lib/targets.ts";

type HookEntry = {
  type?: string;
  command?: string;
};
type Settings = {
  hooks: Record<string, Array<{ matcher?: string; hooks: HookEntry[] }>>;
  statusLine?: { type?: string; command?: string };
};

const settings = JSON.parse(readFileSync(join(REPO, "settings.json"), "utf8")) as Settings;

/** settings.json の hook の command を、event ごとに全部 */
const commands: Array<{ event: string; command: string }> = Object.entries(settings.hooks).flatMap(([event, groups]) =>
  groups.flatMap((g) => g.hooks.filter((h) => h.type === "command").map((h) => ({ event, command: h.command ?? "" }))),
);

const HOME_PREFIX = "~/.claude/";
const HOOK_RUN = "exec ~/.claude/hook-scripts/hook-run ";

/**
 * hook-run に渡す引数を、sh と同じ規則で単語に分ける。ここで使う形 (素の単語と '...' だけ) に限り、
 * それ以外 (" \ $ など) が引用の外に出たら投げる (読み違えたまま通さない)
 */
function shellWords(s: string): string[] {
  const words: string[] = [];
  let cur: string | undefined;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) throw new Error(`閉じていない ' : ${s}`);
      cur = (cur ?? "") + s.slice(i + 1, end);
      i = end;
    } else if (ch === " " || ch === "\t") {
      if (cur !== undefined) words.push(cur);
      cur = undefined;
    } else if (/[A-Za-z0-9_./~:=,+-]/.test(ch)) {
      cur = (cur ?? "") + ch;
    } else {
      throw new Error(`引用の外に読めない文字 ${JSON.stringify(ch)}: ${s}`);
    }
  }
  if (cur !== undefined) words.push(cur);
  return words;
}

/** command の中の ~/.claude/<path> を repo の中のパスにして全部 (hook-run に渡す文字列の中も含む) */
function referencedFiles(command: string): string[] {
  return [...command.matchAll(/~\/\.claude\/([A-Za-z0-9_.\/-]+)/g)].map((m) => normalize(m[1]!));
}

const allRefs = [...new Set(commands.flatMap((c) => referencedFiles(c.command)))];
const hookScriptRefs = new Set(
  allRefs.filter((r) => r.startsWith("hook-scripts/")).map((r) => r.slice("hook-scripts/".length)),
);

/** 中身にある「コメントでない行」に name を呼ぶ形が出てくるか */
function invokes(callerFile: string, name: string): boolean {
  return readFileSync(join(REPO, "hook-scripts", callerFile), "utf8")
    .split("\n")
    .some((l) => !l.trimStart().startsWith("#") && new RegExp(`[/"]${name.replaceAll(".", "\\.")}(["\\s]|$)`).test(l));
}

/**
 * settings.json から直には呼ばれず、配線された他の hook から呼ばれるもの。呼び手の一覧は「この hook が
 * これを呼ぶこと」の確認に使う (呼び手が配線から外れる・呼ばなくなると、この hook は誰からも呼ばれない)
 */
const HELPERS: Record<string, string[]> = {
  "collect-send.sh": ["hook-run", ...EVENT_HOOKS.map((e) => `${e}.sh`)],
  "herdr-stopped-token.sh": ["stopped-marker-clear.sh"],
};

describe("settings.json の配線", () => {
  shellOnly("hook の command は ~/.claude/hook-scripts/ を直に叩くか、hook-run に 1 つの引数で包む", () => {
    expect(commands.length).toBeGreaterThan(50);
    let wrapped = 0;
    for (const { event, command } of commands) {
      if (command.startsWith(HOOK_RUN)) {
        // hook-run は引数がちょうど 1 つでないと usage で落ちる (exit 2)
        expect({ event, command, words: shellWords(command.slice(HOOK_RUN.length)).length }).toEqual({ event, command, words: 1 });
        wrapped++;
      } else {
        expect({ event, command, ok: /^~\/\.claude\/hook-scripts\/[A-Za-z0-9_.-]+$/.test(command) }).toEqual({ event, command, ok: true });
      }
    }
    expect(wrapped).toBeGreaterThan(20);
  });

  shellOnly("command が指す ~/.claude/ の下のファイルは repo にあり、実行できる", () => {
    const refs = [...allRefs, ...(settings.statusLine?.command ? referencedFiles(settings.statusLine.command) : [])];
    expect(refs.length).toBeGreaterThan(30);
    expect(refs).toContain("statusline-command.sh");
    for (const r of refs) {
      const p = join(REPO, r);
      expect({ ref: r, exists: existsSync(p) && statSync(p).isFile() }).toEqual({ ref: r, exists: true });
      expect(() => accessSync(p, constants.X_OK)).not.toThrow();
    }
  });

  shellOnly("event ごとの入口 (<event>.sh) は、その event に配線されている", () => {
    expect(EVENT_HOOKS.length).toBeGreaterThan(20);
    for (const e of EVENT_HOOKS) {
      const wired = commands.filter((c) => c.event === e).map((c) => c.command);
      expect({ event: e, wired: wired.includes(`~/.claude/hook-scripts/${e}.sh`) }).toEqual({ event: e, wired: true });
    }
    // 逆向き: settings.json の event は全部、入口がテストの対象に入っている
    expect(Object.keys(settings.hooks).filter((e) => !EVENT_HOOKS.includes(e))).toEqual([]);
  });

  shellOnly("SHELL_HOOKS の hook は全部、settings.json から呼ばれるか、配線された hook から呼ばれる", () => {
    const files = Object.values(SHELL_HOOK_FILES);
    expect(files.length).toBeGreaterThan(30);
    let direct = 0;
    let viaHelper = 0;
    for (const f of files) {
      expect({ file: f, inRepo: existsSync(join(REPO, "hook-scripts", f)) }).toEqual({ file: f, inRepo: true });
      if (hookScriptRefs.has(f)) {
        direct++;
        continue;
      }
      const callers = HELPERS[f];
      expect({ file: f, wiredOrHelper: callers !== undefined }).toEqual({ file: f, wiredOrHelper: true });
      for (const c of callers ?? []) {
        expect({ helper: f, caller: c, callerWired: hookScriptRefs.has(c) }).toEqual({ helper: f, caller: c, callerWired: true });
        expect({ helper: f, caller: c, invoked: invokes(c, f) }).toEqual({ helper: f, caller: c, invoked: true });
      }
      viaHelper++;
    }
    expect(direct).toBeGreaterThan(10);
    expect(viaHelper).toBe(Object.keys(HELPERS).length);
  });

  shellOnly("statusLine は ~/.claude/statusline-command.sh", () => {
    expect(settings.statusLine?.command).toBe(`${HOME_PREFIX}statusline-command.sh`);
  });
});
