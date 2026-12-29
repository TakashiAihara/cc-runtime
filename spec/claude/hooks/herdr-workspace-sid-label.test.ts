// herdr-workspace-sid-label.sh: herdr の workspace 名を Claude Code のセッション名 (transcript の custom-title / ai-title) にし、
// sidebar が並べる識別子の token (repo / did / id、pane の repo / row_git) を送る。
// start で持ち主 (sid) と repo を state file に控え、update は持ち主のときだけ押し直し、end は持ち主のとき state を消す
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stubHerdr } from "../../lib/herdr-helpers.ts";
import { newSessionId } from "../../lib/payload.ts";
import { type RunOptions, run } from "../../lib/run.ts";
import { Sandbox } from "../../lib/sandbox.ts";
import { bunOnly, hookCommand } from "../../lib/targets.ts";

let sb: Sandbox;
let sid: string;
let ws: string;
let pane: string;

beforeEach(() => {
  sb = new Sandbox();
  sid = newSessionId();
  ws = `wX${Math.floor(Math.random() * 1e9)}`;
  pane = `${ws}:p1`;
  stubHerdr(sb);
  // PATH の claude-session-title を呼ばない (hook の PATH に ~/.local/bin が無いホストがある) ことを見るおとり
  sb.stub("claude-session-title", { stdout: "decoy\n" });
});
afterEach(() => sb.dispose());

type Action = "start" | "update" | "end";
const label = (action: Action | string, stdin: string | object, opts: RunOptions = {}) =>
  run(sb, hookCommand(sb, "herdr-workspace-sid-label", action), {
    cwd: opts.cwd ?? dir("plain-dir"),
    ...opts,
    stdin,
    env: { HERDR_ENV: "1", HERDR_WORKSPACE_ID: ws, HERDR_PANE_ID: pane, ...opts.env },
  });
const dir = (...parts: string[]) => {
  const p = sb.path("work", ...parts);
  mkdirSync(p, { recursive: true });
  return p;
};
const argvs = () => sb.calls("herdr").map((c) => c.argv);
const wsReports = () => argvs().filter((a) => a[0] === "workspace" && a[1] === "report-metadata");
const paneReports = () => argvs().filter((a) => a[0] === "pane" && a[1] === "report-metadata");
const renames = () => argvs().filter((a) => a[0] === "workspace" && a[1] === "rename");
const stateFile = () => join(sb.home, ".claude", "herdr-ws-state", ws);
const readState = () => (existsSync(stateFile()) ? readFileSync(stateFile(), "utf8") : null);
const ownerOf = (state: string | null) => /^sid=(.*)$/m.exec(state ?? "")?.[1];
const writeState = (base: string, owner: string, did = "") => {
  mkdirSync(join(stateFile(), ".."), { recursive: true });
  writeFileSync(stateFile(), `base=${base}\nsid=${owner}\ndid=${did}\n`);
};
// 持ち主の短い id を決め打ちにする置き場 (無ければ session id から導く)
const humanIdFile = (id: string) => `/tmp/claude-session-${id}-humanid`;
const pinHumanId = (id: string, human: string) => {
  sb.cleanupLater(humanIdFile(id));
  writeFileSync(humanIdFile(id), `${human}\n`);
};
const transcript = (...lines: string[]) => {
  const p = sb.path(`transcript-${Math.random()}.jsonl`);
  writeFileSync(p, lines.map((l) => `${l}\n`).join(""));
  return p;
};
const input = (transcript_path?: string) => (transcript_path === undefined ? { session_id: sid } : { session_id: sid, transcript_path });

// pane の report は 11 個 (repo / row_git / rail_* 8 個の clear / sid の clear)。herdr は pane に token を 32 個までしか持たせない
const paneArgv = (repo: string) => [
  "pane", "report-metadata", pane, "--source", "herdr-label",
  "--token", `repo=${repo}`, "--token", `row_git=├🐙 ${repo}`,
  "--clear-token", "rail_agent", "--clear-token", "rail_git", "--clear-token", "rail_board", "--clear-token", "rail_task",
  "--clear-token", "rail_name", "--clear-token", "rail_label", "--clear-token", "rail_uuid", "--clear-token", "rail_pr",
  "--clear-token", "sid",
];
const wsArgv = (repo: string, did: string) => [
  "workspace", "report-metadata", ws, "--source", "herdr-label",
  "--token", `repo=${repo}`,
  ...(did ? ["--token", `did=${did}`] : ["--clear-token", "did"]),
  "--token", `id=${ws}`,
];

describe("start", () => {
  test("workspace と pane に識別子の token を送り、持ち主を state file に控える", async () => {
    const r = await label("start", input(), { cwd: dir("plain-dir") });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("");
    expect(wsReports()).toEqual([wsArgv("plain-dir", "")]);
    expect(paneReports()).toEqual([paneArgv("plain-dir")]);
    const state = readState();
    expect(state).toMatch(/^base=plain-dir\nsid=[A-Z2-7]{6}\ndid=\n$/);
  });

  test("持ち主の短い id は session ごとの humanid の置き場があればそれを使う", async () => {
    pinHumanId(sid, "HUMAN1");
    await label("start", input());
    expect(ownerOf(readState())).toBe("HUMAN1");
  });

  test("短い id は同じ session id から毎回同じに導く", async () => {
    await label("start", input());
    const first = ownerOf(readState());
    await label("start", input());
    expect(ownerOf(readState())).toBe(first);
    const other = newSessionId();
    await label("start", { session_id: other });
    expect(ownerOf(readState())).not.toBe(first);
  });

  // 数字の後ろは残す (claude-config85 -> cfg85)。知らない名前はそのまま
  test.each([
    ["claude-config", "cfg"],
    ["claude-config85", "cfg85"],
    ["some-repo", "some-repo"],
    ["proj12", "proj12"],
  ])("cwd の名前 %s は repo=%s として送る", async (name, want) => {
    await label("start", input(), { cwd: dir(name) });
    expect(wsReports()).toEqual([wsArgv(want, "")]);
    expect(paneReports()).toEqual([paneArgv(want)]);
  });

  // ccx の repodir は <root>/<host>/<owner>/<repo>/<did>。did は中身の無い区別のための名前
  test("ccx の repodir (.git/ccx.json がある) では一つ上の名前を repo、自分の名前を did にする", async () => {
    const cwd = dir("github.com", "owner", "claude-config", "d7k2");
    mkdirSync(join(cwd, ".git"), { recursive: true });
    writeFileSync(join(cwd, ".git", "ccx.json"), "{}");
    await label("start", input(), { cwd });
    expect(wsReports()).toEqual([wsArgv("cfg", "d7k2")]);
    expect(paneReports()).toEqual([paneArgv("cfg")]);
    expect(readState()).toMatch(/^base=cfg\nsid=\S+\ndid=d7k2\n$/);
  });

  test("HERDR_PANE_ID が無ければ workspace の token だけ送る", async () => {
    await label("start", input(), { env: { HERDR_PANE_ID: undefined } });
    expect(wsReports()).toHaveLength(1);
    expect(paneReports()).toEqual([]);
  });

  test("前の持ち主が居ても後から start した session が持ち主になる (last-wins)", async () => {
    writeState("old", "OLDSID");
    await label("start", input(), { cwd: dir("newer") });
    const state = readState();
    expect(state).toMatch(/^base=newer\n/);
    expect(ownerOf(state)).not.toBe("OLDSID");
  });
});

describe("workspace 名 (セッション名)", () => {
  test("start で transcript の ai-title に rename する", async () => {
    await label("start", input(transcript('{"type":"ai-title","aiTitle":"generated name"}')));
    expect(renames()).toEqual([["workspace", "rename", ws, "generated name"]]);
  });

  test("custom-title があれば ai-title より優先する", async () => {
    const tp = transcript('{"type":"ai-title","aiTitle":"generated name"}', '{"type":"custom-title","customTitle":"my own name"}');
    await label("start", input(tp));
    expect(renames()).toEqual([["workspace", "rename", ws, "my own name"]]);
  });

  // 「今の作業」の label は workspace 名に使わない
  test("session の label ファイルがあっても使わない", async () => {
    mkdirSync(join(sb.home, ".claude", "sessions", sid), { recursive: true });
    writeFileSync(join(sb.home, ".claude", "sessions", sid, "label"), "old subject｜old step > label step\n");
    await label("start", input(transcript('{"type":"ai-title","aiTitle":"generated name"}')));
    expect(renames()).toEqual([["workspace", "rename", ws, "generated name"]]);
    expect(JSON.stringify(argvs())).not.toMatch(/label step|old subject/);
  });

  test("壊れた最後の行は飛ばして、その前の名前を使う", async () => {
    await label("start", input(transcript('{"type":"ai-title","aiTitle":"fine"}', '{"type":"ai-title","aiTitle":"bro')));
    expect(renames()).toEqual([["workspace", "rename", ws, "fine"]]);
  });

  // 最初のプロンプトの前は名前がまだ無い。repo 名などで埋めると spawn 側が付けた名前を潰す
  test.each([
    ["名前の行が無い", () => transcript('{"type":"user","message":"hi"}')],
    ["空の transcript", () => transcript()],
    ["transcript が無い", () => sb.path("none.jsonl")],
    ["transcript_path が入力に無い", () => undefined],
  ])("%s なら rename せず、token は送る", async (_label, tp) => {
    await label("start", input(tp()));
    expect(renames()).toEqual([]);
    expect(wsReports()).toHaveLength(1);
  });

  test("PATH の claude-session-title (おとり) は呼ばない", async () => {
    await label("start", input(transcript('{"type":"ai-title","aiTitle":"real"}')));
    expect(sb.calls("claude-session-title")).toEqual([]);
    expect(renames()).toEqual([["workspace", "rename", ws, "real"]]);
  });
});

describe("update", () => {
  test("持ち主なら名前を付け直し、start で控えた repo で token を押し直す (herdr の再起動で消えるため)", async () => {
    await label("start", input(), { cwd: dir("claude-config") });
    const tp = transcript('{"type":"custom-title","customTitle":"renamed later"}');
    // cwd が変わっても repo は start のときのもの
    await label("update", input(tp), { cwd: dir("elsewhere") });
    expect(renames()).toEqual([["workspace", "rename", ws, "renamed later"]]);
    expect(wsReports()).toEqual([wsArgv("cfg", ""), wsArgv("cfg", "")]);
    expect(paneReports()).toEqual([paneArgv("cfg"), paneArgv("cfg")]);
  });

  test("名前が取れなくても token は押し直す", async () => {
    await label("start", input());
    await label("update", input(sb.path("none.jsonl")));
    expect(renames()).toEqual([]);
    expect(wsReports()).toHaveLength(2);
  });

  test("持ち主でなければ何も送らない", async () => {
    writeState("cfg", "OTHER1");
    const r = await label("update", input(transcript('{"type":"ai-title","aiTitle":"x"}')));
    expect(r.exitCode).toBe(0);
    expect(argvs()).toEqual([]);
    expect(readState()).toBe("base=cfg\nsid=OTHER1\ndid=\n");
  });

  test("state file が無ければ何も送らない", async () => {
    await label("update", input());
    expect(argvs()).toEqual([]);
    expect(readState()).toBeNull();
  });

  test("state file の repo が空なら何も送らない", async () => {
    pinHumanId(sid, "OWNER1");
    writeState("", "OWNER1");
    await label("update", input());
    expect(argvs()).toEqual([]);
  });
});

describe("end", () => {
  test("持ち主なら state file を消し、herdr には何も送らない (消えた workspace の名前は見えない)", async () => {
    await label("start", input(transcript('{"type":"ai-title","aiTitle":"n"}')));
    const before = argvs().length;
    const r = await label("end", input(transcript('{"type":"ai-title","aiTitle":"other"}')));
    expect(r.exitCode).toBe(0);
    expect(argvs()).toHaveLength(before);
    expect(readState()).toBeNull();
  });

  test("持ち主でなければ state file を残す", async () => {
    writeState("cfg", "OTHER1");
    await label("end", input());
    expect(readState()).toBe("base=cfg\nsid=OTHER1\ndid=\n");
    expect(argvs()).toEqual([]);
  });
});

describe("Devin の session (slug の id) では何もしない", () => {
  // devin-herdr が同じ token と rename を持つので、送ると取り合う。
  // update / end は持ち主の一致まで進めば動くので、slug を持ち主にした state を置いてから叩く
  let slug: string;
  beforeEach(() => {
    slug = `dedicated-mascara${Math.floor(Math.random() * 1e6)}`;
    pinHumanId(slug, "SLUGID");
    writeState("cfg", "SLUGID");
  });

  test("start は何も送らず、state を書き換えない", async () => {
    await label("start", { session_id: slug, transcript_path: transcript('{"type":"ai-title","aiTitle":"t"}') });
    expect(argvs()).toEqual([]);
    expect(readState()).toBe("base=cfg\nsid=SLUGID\ndid=\n");
  });

  test("update は何も送らない", async () => {
    await label("update", { session_id: slug, transcript_path: transcript('{"type":"ai-title","aiTitle":"t"}') });
    expect(argvs()).toEqual([]);
  });

  test("end は state file を消さない", async () => {
    await label("end", { session_id: slug });
    expect(readState()).toBe("base=cfg\nsid=SLUGID\ndid=\n");
  });

  test("uuid でない短い id (test1234 の形) も何もしない", async () => {
    // humanid の置き場は /tmp 決め打ちなので、他の箱とぶつからない id にする (pinHumanId が後で消す)
    const short = `t${Math.floor(Math.random() * 1e8)}`;
    pinHumanId(short, "SLUGID");
    await label("start", { session_id: short });
    expect(argvs()).toEqual([]);
    expect(readState()).toBe("base=cfg\nsid=SLUGID\ndid=\n");
  });
});

describe("herdr の外 / 入力が足りない", () => {
  test.each([
    ["HERDR_ENV が 1 でない", { HERDR_ENV: undefined }],
    ["HERDR_WORKSPACE_ID が無い", { HERDR_WORKSPACE_ID: undefined }],
  ])("%s なら何もしない", async (_label, env) => {
    const r = await label("start", input(), { env });
    expect(r.exitCode).toBe(0);
    expect(argvs()).toEqual([]);
    expect(existsSync(join(sb.home, ".claude", "herdr-ws-state"))).toBe(false);
  });

  test("herdr が入っていなければ何もせず exit 0", async () => {
    const bare = new Sandbox();
    try {
      const r = await run(bare, hookCommand(bare, "herdr-workspace-sid-label", "start"), {
        stdin: input(),
        cwd: bare.root,
        env: { HERDR_ENV: "1", HERDR_WORKSPACE_ID: ws, HERDR_PANE_ID: pane },
      });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toBe("");
      expect(existsSync(join(bare.home, ".claude", "herdr-ws-state"))).toBe(false);
    } finally {
      bare.dispose();
    }
  });

  test.each(["", "bogus"])("知らない action (%p) は何もせず exit 0", async (action) => {
    const r = await label(action, input());
    expect(r.exitCode).toBe(0);
    expect(argvs()).toEqual([]);
    expect(readState()).toBeNull();
  });

  test.each([
    ["空の stdin", ""],
    ["JSON でない", "not json"],
    ["session_id が無い", JSON.stringify({ hook_event_name: "SessionStart" })],
  ])("%s なら何も送らない", async (_label, stdin) => {
    const r = await label("start", stdin);
    expect(r.exitCode).toBe(0);
    expect(argvs()).toEqual([]);
    expect(readState()).toBeNull();
  });
});

// 名前は herdr の引数 1 つになる (Linux の上限は 128 KiB) ので 12 万字。shell 版は同じ入力が 30 秒で終わらない
bunOnly("セッション名の途中に空白が 12 万個あっても 4 秒未満で付け直す", async () => {
  const title = `x${" ".repeat(120_000)}y`;
  const tp = transcript(`{"type":"custom-title","customTitle":"${title}  "}`);
  const r = await label("start", input(tp));
  expect(renames()).toEqual([["workspace", "rename", ws, title]]);
  expect(r.durationMs).toBeLessThan(4000);
}, 60_000);
