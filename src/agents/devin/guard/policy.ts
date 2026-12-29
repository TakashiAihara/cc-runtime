// devin/policy.json の読み方 (Python 版の load_policy / guard_homes / expand_globs / allow_entry_ok)。
// 書式が崩れていれば ValueError を投げる (呼ぶ側で止める)。何にも当たらない・言った以上に当たる形を通さないため。
import { readFileSync } from "node:fs";
import type { Json } from "../../../core/payload.ts";
import { PyError, pyDictGet, pyGetItem, pyIter, pyTypeName } from "../../../core/py-error.ts";
import { globEscape } from "../../../core/py-glob.ts";
import { expanduser, isabs, pathSplit } from "../../../core/py-os.ts";
import { pySplit } from "../../../core/text.ts";
import type { GuardCtx } from "./context.ts";
import { SUBCOMMAND_TOOLS } from "./tables.ts";

export type Rules = {
  /** `name` か `name subcommand` */
  readonly Exec: readonly (readonly string[])[];
  readonly Read: readonly string[];
  readonly Write: readonly string[];
  /** guard.deny_tools。Python と同じく、使うときに回す (list でなくても回せる形なら回す) */
  readonly tools: Json;
  readonly allowWrite: readonly string[];
};

// Fetch の rule は Devin に任せる (guard は守らない) ので、持つ policy は止める
const RULE = /^(Exec|Read|Write)\(([^\n]+)\)$/;

function uniq(xs: readonly string[]): string[] {
  return [...new Set(xs)];
}

/**
 * `~/` の glob を当てる home の一覧: $HOME と、委譲の一時 HOME の下では本物の home (DEVIN_GUARD_HOME、bin/devin-role-home)。
 * どちらの home に解決されても、そこに錨を下ろした deny が当たる (home 1 つの guard より緩くはならない)。
 * DEVIN_GUARD_HOME が空・相対・`/`・glob の記号入りなら投げる (`//...` の glob や fnmatch の pattern になって外れ、fail-open になるので)
 */
export function guardHomes(g: GuardCtx): string[] {
  const homes = [expanduser("~", g.env)];
  const h = g.env.DEVIN_GUARD_HOME;
  if (h !== undefined) {
    if (!isabs(h) || h === "/" || h !== globEscape(h)) {
      throw new PyError("ValueError", "DEVIN_GUARD_HOME must be an absolute path other than / without glob characters");
    }
    homes.push(h);
  }
  return uniq(homes);
}

/** `~` / `~/...` の glob を home ごとに展開する。止めた理由に元の形を出せるよう g.orig に覚える (先に覚えた方が勝つ) */
function expandGlobs(g: GuardCtx, globs: readonly string[], homes: readonly string[]): string[] {
  const out: string[] = [];
  for (const x of globs) {
    const es = x === "~" || x.startsWith("~/") ? homes.map((h) => h + x.slice(1)) : [x];
    for (const e of es) {
      if (!g.orig.has(e)) g.orig.set(e, x);
      out.push(e);
    }
  }
  return uniq(out);
}

/**
 * allow_write の entry の形: 絶対パスで、字の dir の下に「字で始まり * を含む名前」(`dir/devin-*`) か `dir/**`。
 * fnmatch の `*` は / を越えるので、dir は字に限る。`dir/*` と裸の `dir` は、開ける範囲より狭く読めるので断る
 */
function allowEntryOk(g: GuardCtx, x: Json): boolean {
  if (typeof x !== "string") return false;
  const path = expanduser(x, g.env);
  const [head, name] = pathSplit(path);
  if (!isabs(path) || head !== globEscape(head)) return false;
  const first = Array.from(name)[0] ?? "";
  return (name === "**" && head !== "/") || (first === globEscape(first) && name.includes("*"));
}

/** policy.json を読む。読めない・UTF-8 でない・JSON でない・書式が崩れているときは投げる */
export function loadPolicy(g: GuardCtx, policyPath: string): Rules {
  const bytes = readFileSync(policyPath);
  // Python の open() + json.load と同じく、壊れた UTF-8 も先頭の BOM も読めない扱い
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const policy = JSON.parse(text) as Json;
  const exec: string[] = [];
  const read: string[] = [];
  const write: string[] = [g.cloneDeny, g.selfDeny];
  for (const r of pyIter(pyGetItem(pyGetItem(policy, "permissions"), "deny"))) {
    if (typeof r !== "string") throw new PyError("TypeError", `expected string or bytes-like object, got '${pyTypeName(r)}'`);
    const m = RULE.exec(r);
    if (m === null) throw new PyError("ValueError", `unrecognised deny rule in policy.json: ${r}`);
    const body = m[2] ?? "";
    if (m[1] === "Exec") exec.push(body);
    else if (m[1] === "Read") read.push(body);
    else write.push(body);
  }
  const homes = guardHomes(g);
  const Read = expandGlobs(g, read, homes);
  const Write = expandGlobs(g, write, homes);
  const Exec = exec.map((r) => pySplit(r));
  for (const r of Exec) {
    // check_words は名前と、parse した subcommand (option ではない) だけを比べる。他の形は何にも当たらないか、言った以上に当たる
    const [r0 = "", r1 = ""] = r;
    if (r.length === 0 || r.length > 2 || (r.length === 2 && (!SUBCOMMAND_TOOLS.has(r0) || r1.startsWith("-") || r1.startsWith("+")))) {
      throw new PyError(
        "ValueError",
        `unrecognised deny rule in policy.json: Exec(${r.join(" ")}) (only \`name\` or \`name subcommand\` of a parsed tool)`,
      );
    }
  }
  const guard = pyGetItem(policy, "guard");
  const tools = pyGetItem(guard, "deny_tools");
  // Devin がまだ書いてよい Write の deny の下: 自分の state と skill (自分の skill と文脈を良くするため)
  const got = pyDictGet(guard, "allow_write");
  const allowRaw = got === undefined ? [] : got;
  // deny と同じく確かめる。相対の entry は deny を外せない
  if (!Array.isArray(allowRaw) || !allowRaw.every((x) => allowEntryOk(g, x))) {
    throw new PyError("ValueError", "guard.allow_write in policy.json must be a list of absolute globs of the form <dir>/<name>* or <dir>/**");
  }
  const allowWrite = expandGlobs(g, allowRaw as string[], homes);
  return { Exec, Read, Write, tools, allowWrite };
}
