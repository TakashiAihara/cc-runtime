// src/core/decider.ts: 外の provider に送らないかを決める秘密の形 (secretLike) の境目と、ask() の業務の語・宛先・鍵・redirect・proxy。
// 秘密の形は PRIVATE KEY 以降の選択肢ごとに、当たる入力と、1 文字違いで当たらない入力。見本は偽物で、本物の形になるものは実行時に連結して組む。
// 期待値は claude-config の hook-scripts/decider.py の EXPLICIT_SECRET を python3.12 で当てた結果と同じ。
// 末尾の「名前 = 値」の TOKEN と PASSWORD は、前の選択肢 (token… と passw(or)?d…) が同じ入力に当たるので、ここでは見分けられない。
import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ask, type Provider, secretLike } from "../../src/core/decider.ts";
import type { Json } from "../../src/core/payload.ts";
import { FakeProxy } from "../lib/stop-guard-helpers.ts";

const j = (...parts: string[]) => parts.join("");

const CASES: [string, string[], string[]][] = [
  ["PRIVATE KEY", [j("-----BEGIN RSA PRIVATE ", "KEY-----")], [j("-----BEGIN RSA PRIVATE ", "KEX-----")]],
  ["token の後の : か = と値", ["token: x", "token =x"], ["token; x", "token: "]],
  ["eyJ….eyJ", [j("ey", "Jab_c-d.ey", "Jx"), j("ey", "Ja.ey", "Jx")], [j("ey", "Jab_c-d,ey", "Jx"), j("ey", "J.ey", "Jx")]],
  [
    "eyJ….eyJ の位置と字",
    [j("a.b ey", "Ja.ey", "Jx"), j("ab-ey", "Ja.ey", "Jx"), j("EY", "JA.EY", "JX"), j("ey", "Jé.ey", "Jx"), j("éey", "Ja.ey", "Jx")],
    [j("ey", "Ja b.ey", "Jx"), j("ey", "Ja.b.ey", "Jx")],
  ],
  ["AIza の後ろ 30 字以上", [j("AI", "za", "a".repeat(29), "-")], [j("AI", "za", "a".repeat(28), "-")]],
  ["sk_live_", [j("sk_", "live_")], [j("sk_", "live-")]],
  ["npm_ の後ろ 30 字以上", [j("npm", "_", "a".repeat(30))], [j("npm", "_", "a".repeat(29))]],
  ["…KEY = 値", ["API_KEY=v", "API_KEY = v"], ["API_KEX=v", "API_KEY= ", "API_KEY: v", "_API_KEY=v"]],
  ["…SECRET = 値", ["API_SECRET=v"], ["API_SECRES=v"]],
];

describe("secretLike: PRIVATE KEY 以降の選択肢の境目", () => {
  for (const [label, hit, miss] of CASES) {
    test(label, () => {
      expect(hit.filter((s) => !secretLike(s))).toEqual([]);
      expect(miss.filter((s) => secretLike(s))).toEqual([]);
    });
  }
});

/** 語の一覧だけがある HOME で jev に聞き、送らない理由を返す。鍵は無いので、mail を含まなければ no-key で止まる (何も送らない) */
async function withWordList(fn: (skipOf: (state: string, inspect?: string, questions?: Json) => Promise<string | undefined>) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "decider-"));
  try {
    mkdirSync(join(home, ".config", "claude-config"), { recursive: true });
    writeFileSync(join(home, ".config", "claude-config", "forbidden-words.txt"), "zzz-forbidden\n");
    await fn(async (state, inspect = "", questions = {}) => (await ask(state, questions, { env: { HOME: home, PATH: "" }, order: ["jev"], timeout: 1, inspect })).attempts[0]?.skip);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("@ の無い長い列も、@ の後が domain でない長い列も、mail の検査に時間がかからない", async () => {
  await withWordList(async (skipOf) => {
    const t0 = performance.now();
    expect(await skipOf("a".repeat(48_000))).toBe("no-key");
    expect(await skipOf("a.".repeat(24_000))).toBe("no-key");
    expect(await skipOf(`${"a".repeat(48_000)}@`)).toBe("no-key");
    expect(await skipOf(`x@${"a.".repeat(24_000)}9`)).toBe("no-key");
    expect(performance.now() - t0).toBeLessThan(400);
  });
});

test("全角の ＠ で書いた mail も送らない", async () => {
  await withWordList(async (skipOf) => expect(await skipOf("bob＠corp.example")).toBe("private"));
});

test("state・inspect・questions のどこにある秘密も業務の語も送らない", async () => {
  await withWordList(async (skipOf) => {
    expect(await skipOf("x", "y", { q: "z" })).toBe("no-key");
    for (const [text, want] of [["token=x", "secret"], ["zzz-forbidden", "private"]] as const) {
      expect([await skipOf(text, "y", { q: "z" }), await skipOf("x", text, { q: "z" }), await skipOf("x", "y", { q: text })]).toEqual([want, want, want]);
    }
  });
});

test("5 万字の上限は state・inspect・questions を別々に数える", async () => {
  await withWordList(async (skipOf) => {
    const full = "a ".repeat(25_000);
    const q = { q: "b ".repeat(24_900) };
    expect(await skipOf(full, full, q)).toBe("no-key");
    expect(await skipOf("x", `${full}a`, q)).toBe("secret");
    expect(await skipOf("x", full, { q: full })).toBe("secret");
  });
});

test("secretLike: 5 万字までは中を見て、越えたら秘密があるものとして扱う", () => {
  expect(secretLike("a ".repeat(25_000))).toBe(false);
  expect(secretLike(`${"a ".repeat(25_000)}a`)).toBe(true);
});

// 手数の上限はプロセスで最初の呼び出しがいちばん低いので、形ごとに新しいプロセスで見る。上限は Bun の版でも違う:
// JWT の形を 1 本の式に戻すと、eyJ が続く形は 1.4.4 (CI と release) では落ちるが 1.5.0 では通る
const UNITS = ["a", "token", j("ey", "J"), "KEY", "A_", "token ", " ", "passwd ", j("AI", "za "), j("sk", "-"), "é"];
const TAILS: [string, string][] = [["sk_live_", '" sk_" + "live_"'], ["JWT", '" ey" + "Ja.ey" + "Jb"']];
test.each(UNITS.flatMap((u) => TAILS.map(([name, tail]) => [u, name, tail] as const)))(
  "%j が続く上限の長さの入力でも、後ろにある %s を新しいプロセスの 1 回目で見つける",
  (unit, _name, tail) => {
    const mod = JSON.stringify(join(import.meta.dir, "../../src/core/decider.ts"));
    const code = `const { secretLike } = require(${mod}); const s = (${JSON.stringify(unit)}.repeat(50000).slice(0, 49980)); console.log(secretLike(s), secretLike(s + ${tail}));`;
    const first = `const { secretLike } = require(${mod}); const s = (${JSON.stringify(unit)}.repeat(50000).slice(0, 49980)) + ${tail}; console.log(secretLike(s), s.length <= 50000);`;
    expect(Bun.spawnSync([process.execPath, "-e", first]).stdout.toString()).toBe("true true\n");
    // 繰り返しの側が秘密の形に当たっていないこと (当たると、後ろを見なくても上は通る)
    expect(Bun.spawnSync([process.execPath, "-e", code]).stdout.toString()).toBe("false true\n");
  },
);

test("mail の一致は `[\\w.+-]+@(?:[\\w-]+\\.)+[a-z]{2,}` を全体に当てたのと同じ (許す宛先だけなら送る側)", async () => {
  const allowed = "noreply@anthropic.com";
  const old = /[\w.+-]+@(?:[\w-]+\.)+[a-z]{2,}/gi;
  const parts = [allowed, "NoReply@Anthropic.COM", "a", "b1", ".", "-", "_", "+", "@", "@", ".co", ".CO", ".c", " ", "é"];
  // 乱数は固定する (落ちた入力を再現できるように)
  let seed = 1;
  const next = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
  const wantOf = (s: string) => ([...s.matchAll(old)].some((m) => m[0].toLowerCase() !== allowed) ? "private" : "no-key");
  await withWordList(async (skipOf) => {
    // 許す宛先の直後 (語の途中) から次の一致が始まる形と、local が前の一致に使われて残らない形
    for (const [s, want] of [[`${allowed}.x@evil.com`, "private"], [`${allowed}@x.io`, "no-key"], [allowed, "no-key"]] as const) {
      expect([s, wantOf(s), await skipOf(s)]).toEqual([s, want, want]);
    }
    const seen = new Set<string>();
    for (let i = 0; i < 3000; i++) {
      const s = Array.from({ length: 1 + next(9) }, () => parts[next(parts.length)]).join("");
      const want = wantOf(s);
      seen.add(want);
      expect([s, await skipOf(s)]).toEqual([s, want]);
    }
    expect(seen.size).toBe(2);
  });
});

/** fetch を差し替えて、問いがどの URL に向かったかと skip の理由を返す (外には何も出ない) */
async function sentTo(provider: Provider, env: Record<string, string>): Promise<{ urls: string[]; skip: string | undefined }> {
  const urls: string[] = [];
  const fake = async (url: string) => {
    urls.push(url);
    return Response.json({ answers: {} });
  };
  const spy = spyOn(globalThis, "fetch").mockImplementation(fake as unknown as typeof fetch);
  try {
    const r = await ask("x", {}, { env, order: [provider], timeout: 1 });
    return { urls, skip: r.attempts[0]?.skip };
  } finally {
    spy.mockRestore();
  }
}

test.each([
  "http://localhost:1/v1",
  "http://127.0.0.1:1/v1",
  "http://127.255.255.254/v1",
  "http://[::1]:1/v1",
  "http://10.0.0.1/v1",
  "http://10.255.255.255/v1",
  "http://172.16.0.1/v1",
  "http://172.31.255.254/v1",
  "http://192.168.1.1/v1",
  "https://192.168.255.255/v1",
])("local は DECIDER_LOCAL_URL の %s に送る", async (url) => {
  expect(await sentTo("local", { DECIDER_LOCAL_URL: url })).toEqual({ urls: [url], skip: undefined });
});

test.each([
  "",
  "http://203.0.113.1/v1",
  "http://9.255.255.255/v1",
  "http://11.0.0.1/v1",
  "http://128.0.0.1/v1",
  "http://172.15.255.255/v1",
  "http://172.32.0.1/v1",
  "http://192.167.255.255/v1",
  "http://192.169.0.1/v1",
  "http://192.168.0.1.evil.example/v1",
  "http://10.evil.example/v1",
  "http://host1/v1",
  "ftp://10.0.0.1/v1",
  "not a url",
])("local は DECIDER_LOCAL_URL が %j なら no-url で送らない", async (url) => {
  expect(await sentTo("local", { DECIDER_LOCAL_URL: url })).toEqual({ urls: [], skip: "no-url" });
});

test("local は DECIDER_LOCAL_URL が未設定なら no-url で送らず、次の provider に回す", async () => {
  expect(await sentTo("local", {})).toEqual({ urls: [], skip: "no-url" });
  const r = await ask("x", {}, { env: { HOME: "/nonexistent", PATH: "" }, order: ["local", "jev"], timeout: 1 });
  expect(r.attempts).toEqual([{ provider: "local", skip: "no-url" }, { provider: "jev", skip: "no-word-list" }]);
});

test.each([
  ["free", "DECIDER_FREE_URL", "https://openrouter.ai/api/v1/systemone"],
  ["jev", "DECIDER_JEV_URL", "https://api.typesafe.ai/v1/systemone"],
] as const)("%s は LAN に向けられない (%s の私用アドレスは捨てて既定の宛先に送る)", async (provider, name, def) => {
  const home = mkdtempSync(join(tmpdir(), "decider-"));
  try {
    mkdirSync(join(home, ".config", "claude-config"), { recursive: true });
    writeFileSync(join(home, ".config", "claude-config", "forbidden-words.txt"), "zzz-forbidden\n");
    const env = { HOME: home, PATH: "", OPENROUTER_API_KEY: "k", TYPESAFE_API_KEY: "k" };
    for (const url of ["http://10.0.0.1/v1", "http://192.168.1.1/v1", "http://[::1]:1/v1"]) {
      expect((await sentTo(provider, { ...env, [name]: url })).urls).toEqual([def]);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

/** 語の一覧と、あれば hook-scripts/secrets-env-get を置いた HOME を作って渡す */
async function withHome<T>(script: string | undefined, fn: (home: string) => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), "decider-"));
  try {
    mkdirSync(join(home, ".config", "claude-config"), { recursive: true });
    writeFileSync(join(home, ".config", "claude-config", "forbidden-words.txt"), "zzz-forbidden\n");
    if (script !== undefined) {
      mkdirSync(join(home, ".claude", "hook-scripts"), { recursive: true });
      writeFileSync(join(home, ".claude", "hook-scripts", "secrets-env-get"), script, { mode: 0o755 });
    }
    return await fn(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("秘密の形・5 万字を越える本文・業務の語は local には送り、free と jev には送らない", async () => {
  const local = "http://127.0.0.1:1/v1";
  await withHome(undefined, async (home) => {
    const env = { HOME: home, PATH: "", DECIDER_LOCAL_URL: local, OPENROUTER_API_KEY: "k", TYPESAFE_API_KEY: "k" };
    const sent: string[][] = [];
    const fake = async (url: string, init: { body: string }) => {
      sent.push([url, (JSON.parse(init.body) as { state: string }).state]);
      return Response.json({ answers: {} });
    };
    const spy = spyOn(globalThis, "fetch").mockImplementation(fake as unknown as typeof fetch);
    const cases = [
      ["token=x", "secret"],
      [`${"a ".repeat(25_000)}a`, "secret"],
      ["zzz-forbidden", "private"],
    ] as const;
    try {
      for (const [text, skip] of cases) {
        const r = await ask(text, {}, { env, order: ["free", "jev", "local"], timeout: 1 });
        expect(r.attempts.map((a) => [a.provider, a.skip])).toEqual([
          ["free", skip],
          ["jev", skip],
          ["local", undefined],
        ]);
      }
    } finally {
      spy.mockRestore();
    }
    expect(sent).toEqual(cases.map(([text]) => [local, text]));
  });
});

// key は process の中で覚えるので、ここから先は新しいプロセスで聞く
/** jev に 1 回聞き、送ったときの Authorization と、送らなかった理由 (送れば "sent") を 1 行ずつ出す */
const ASK_JEV = `const { ask } = require(${JSON.stringify(join(import.meta.dir, "../../src/core/decider.ts"))});
globalThis.fetch = async (_url, init) => { console.log(init.headers.Authorization); return Response.json({ answers: {} }); };
ask("x", {}, { env: process.env, order: ["jev"], timeout: 1 }).then((r) => console.log(r.attempts[0].skip ?? "sent"));`;

test("env に key が無ければ secrets-env-get で読んで送る", async () => {
  await withHome('#!/bin/sh\n[ "$1" = TYPESAFE_API_KEY ] && printf k-from-script && exit 0\nexit 1\n', async (home) => {
    const r = Bun.spawnSync([process.execPath, "-e", ASK_JEV], { env: { HOME: home, PATH: process.env.PATH ?? "" } });
    expect(r.stdout.toString()).toBe("Bearer k-from-script\nsent\n");
  });
});

test("固まった secrets-env-get は 2 秒で打ち切り、no-key で送らない", async () => {
  await withHome("#!/bin/sh\nsleep 30\n", async (home) => {
    const t0 = performance.now();
    const r = Bun.spawnSync([process.execPath, "-e", ASK_JEV], { env: { HOME: home, PATH: process.env.PATH ?? "" } });
    expect(r.stdout.toString()).toBe("no-key\n");
    expect(performance.now() - t0).toBeGreaterThanOrEqual(1900);
    expect(performance.now() - t0).toBeLessThan(4000);
  });
}, 15_000);

test.each([302, 307])("local は %i の redirect を辿らない (秘密の形を含む本文が別の宛先に渡らない)", async (status) => {
  const followed: string[] = [];
  const second = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      followed.push(await req.text());
      return Response.json({ answers: {} });
    },
  });
  const first = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("", { status, headers: { Location: `http://127.0.0.1:${second.port}/` } }),
  });
  try {
    const r = await ask("token=x", {}, { env: { DECIDER_LOCAL_URL: `http://127.0.0.1:${first.port}/` }, order: ["local"], timeout: 2 });
    expect(r.attempts.map((a) => a.error)).toEqual([`HTTPError ${status}`]);
    expect(followed).toEqual([]);
  } finally {
    first.stop(true);
    second.stop(true);
  }
});

test("差し替え先が外のホストなら捨てて、既定の宛先に環境の proxy 経由で向かう", async () => {
  const proxy = new FakeProxy();
  await proxy.start();
  try {
    await withHome(undefined, async (home) => {
      const code = `const { ask } = require(${JSON.stringify(join(import.meta.dir, "../../src/core/decider.ts"))});
ask("x", {}, { env: process.env, order: ["jev"], timeout: 5 }).then((r) => console.log(r.attempts[0].skip ?? "sent"));`;
      const via = `http://127.0.0.1:${proxy.port}`;
      const p = Bun.spawn([process.execPath, "-e", code], {
        env: { HOME: home, PATH: "", TYPESAFE_API_KEY: "k", DECIDER_JEV_URL: `http://evil.example:${proxy.port}/v1`, HTTPS_PROXY: via, https_proxy: via },
        stdout: "pipe",
      });
      expect(await new Response(p.stdout).text()).toBe("sent\n");
      expect(proxy.targets).toEqual(["CONNECT api.typesafe.ai:443 HTTP/1.1"]);
    });
  } finally {
    proxy.stop();
  }
});
