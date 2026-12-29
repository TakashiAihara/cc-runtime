// パスと deny の glob の突き合わせ (Python 版の real_base / path_denied / denied_after_allow / resolve /
// check_paths / check_removed / link_hops / spellings)。パスの解き方は Python 版と同じく os.path.realpath (symlink を辿る。deny とは辿る前の綴りも比べる) で、
// 起点は tool_input.workdir → DEVIN_PROJECT_DIR → cwd の順。`~/` は HOME で展開する。
import { readlinkSync } from "node:fs";
import type { Json } from "../../../core/payload.ts";
import { PyError, pyTypeName } from "../../../core/py-error.ts";
import { fnmatchcase, pyGlob } from "../../../core/py-glob.ts";
import { basename, charge, dirname, expanduser, LINKS_MAX, fsDecode, fsEncode, GlobBudgetExceeded, getcwd, isabs, normpath, pathJoin, realpath } from "../../../core/py-os.ts";
import { pyTruthy } from "../../../core/text.ts";
import { block, type GuardCtx, origOf } from "./context.ts";

export type ToolInput = { [k: string]: Json };

/**
 * glob の字の部分の symlink を、対象のパスと同じく解く。
 * allow の `dir/**` の根 (followRoot=false) は辿らない: その dir 自体が symlink (`~/.config/devin -> gh`) のとき、
 * 辿ると allow が行き先まで広がるので
 */
export function realBase(g: GuardCtx, glob: string, followRoot = true): string {
  const key = `${followRoot ? 1 : 0}${glob}`;
  let v = g.realBases.get(key);
  if (v === undefined) {
    v = solveBase(g, glob, followRoot);
    g.realBases.set(key, v);
  }
  return v;
}

function solveBase(g: GuardCtx, glob: string, followRoot: boolean): string {
  const ex = expanduser(glob, g.env);
  if (!isabs(ex)) return glob;
  if (!followRoot && glob.endsWith("/**")) {
    const d = ex.slice(0, -3);
    return `${pathJoin(realpath(dirname(d)), basename(d))}/**`;
  }
  const star = ex.indexOf("*");
  if (star < 0) return realpath(ex);
  const head = ex.slice(0, star);
  return pathJoin(realpath(dirname(head)), basename(head)) + ex.slice(star);
}

/** path に当たる最初の glob。`dir/**` (他に * が無い) は dir 自身とその下、それ以外は fnmatch (`*` は / も越える) */
export function pathDenied(g: GuardCtx, path: string, globs: readonly string[], followRoot = true): string | undefined {
  for (const glob of globs) {
    const base = realBase(g, glob, followRoot);
    if (base.endsWith("/**") && !base.slice(0, -3).includes("*")) {
      if (path === base.slice(0, -3) || path.startsWith(base.slice(0, -2))) return glob;
    } else if (fnmatchcase(path, base)) return glob;
  }
  return undefined;
}

/**
 * allow_write を効かせた後の deny。allow_write の entry が外すのは、それを含む `dir/**` の deny (`~/.local/**`) だけで、
 * 他の当たる deny (どこでも当たる .env、ファイルや `*` の pattern) は allow の中でも効いたまま。clone 自身の deny は policy の
 * データではないので外さない
 */
export function deniedAfterAllow(g: GuardCtx, path: string, globs: readonly string[], allow: readonly string[]): string | undefined {
  // allow の根は書かれた綴りのままにする。根が symlink (委譲先の一時 HOME の ~/.local/share/devin) でも、辿る前の綴りの deny を外すため
  const bases = allow.filter((a) => pathDenied(g, path, [a], false) !== undefined).map((a) => realBase(g, a, false));
  const lifted = new Set(
    globs.filter((glob) => {
      if (glob === g.cloneDeny) return false;
      const rb = realBase(g, glob);
      if (!rb.endsWith("/**")) return false;
      const prefix = rb.slice(0, -2);
      return bases.some((b) => b.startsWith(prefix));
    }),
  );
  return pathDenied(
    g,
    path,
    globs.filter((glob) => !lifted.has(glob)),
  );
}

/** 相対パスの起点: tool_input.workdir (偽なら) → DEVIN_PROJECT_DIR (空なら) → cwd。workdir が文字列でない真の値ならそれを返す */
export function rootOf(g: GuardCtx, ti: ToolInput): Json {
  const w = Object.hasOwn(ti, "workdir") ? ti.workdir : undefined;
  if (pyTruthy(w)) return w as Json;
  const d = g.env.DEVIN_PROJECT_DIR;
  if (d !== undefined && d !== "") return d;
  return getcwd();
}

/** os.path.join(root_of(tool_input), os.path.expanduser(p))。文字列でなければ TypeError */
export function joinedPath(g: GuardCtx, p: Json | undefined, ti: ToolInput): string {
  const root = rootOf(g, ti);
  if (typeof p !== "string") {
    throw new PyError("TypeError", `expected str, bytes or os.PathLike object, not ${pyTypeName(p)}`);
  }
  const ex = expanduser(p, g.env);
  if (typeof root !== "string") throw new PyError("TypeError", `expected str, bytes or os.PathLike object, not ${pyTypeName(root)}`);
  return pathJoin(root, ex);
}

function resolvePath(g: GuardCtx, p: Json | undefined, ti: ToolInput): string {
  const path = joinedPath(g, p, ti);
  return within(g, () => realpath(path, getcwd, g.glob, g.links));
}

/** readlink。在るが symlink でなければ false (EINVAL)、無い・読めなければ null */
function readlinkCached(g: GuardCtx, here: string): string | false | null {
  let v = g.links.get(here);
  if (v === undefined) {
    try {
      v = fsDecode(readlinkSync(fsEncode(here), { encoding: "buffer" }));
    } catch (e) {
      v = (e as NodeJS.ErrnoException).code === "EINVAL" ? false : null;
    }
    // 無い要素は覚えない (realpath と同じ。長い無いパスのキーで表が膨らむ)
    if (v !== null && g.links.size < LINKS_MAX) g.links.set(here, v);
  }
  return v;
}

/**
 * 途中の symlink を辿る前の綴り。deny した dir の中の symlink が外を指していても (`~/.ssh/keys` -> 別の repo) 当てるため。
 * symlink より後ろの .. は畳まずに残すので、`~/.ssh/keys/../../x` のように deny の中の symlink を通ってから外へ出るパスも止まる
 * (止まる側に倒す)。symlink を通らずに .. で外へ出るだけのパスは綴りを作らないので止めない
 */
function linkHops(g: GuardCtx, path: string): string[] {
  const rest = pathJoin(getcwd(), path).split("/").reverse();
  const hops: string[] = [];
  let parent = "/";
  // realpath と同じ省き方: 無い要素より下に symlink は無いので、.. で上がるまで fs に聞かない (要素の多い無いパスで 2 乗になる)
  let missing = false;
  let asked = 0;
  // Linux のカーネルは symlink を 40 本より多く通るパスを開けない (自前で辿る道具 (readlink -f 等) にこの上限は無い)
  while (hops.length < 40) {
    const name = rest.pop();
    if (name === undefined) break;
    if (name === "" || name === ".") continue;
    if (name === "..") {
      parent = dirname(parent);
      missing = false;
      continue;
    }
    const here = pathJoin(parent, name);
    if (missing) {
      parent = here;
      continue;
    }
    if (++asked % 64 === 0) spend(g, 0);
    const target = readlinkCached(g, here);
    if (typeof target !== "string") {
      missing = target === null;
      parent = here;
      continue;
    }
    hops.push([here, ...rest.filter((c) => c !== "" && c !== ".").reverse()].join("/"));
    if (target.startsWith("/")) parent = "/";
    rest.push(...target.split("/").reverse());
  }
  return hops;
}

/**
 * 先頭は realpath。glob の一致と長い語の候補は非常に多くなりうるので、開ける symlink を通っていないと分かるものは 2 度歩かない
 * (この省き方と linkHops の無い要素の下を省くのは Python 版に無い。判定は同じで、速さのためだけ)。
 * .. があると、symlink を通っても字面で畳んだ形と同じになりうるので歩く
 */
export function spellings(g: GuardCtx, path: string): string[] {
  const real = within(g, () => realpath(path, getcwd, g.glob, g.links));
  return real === path || (!path.includes("..") && real === normpath(path)) ? [real] : [real, ...linkHops(g, path)];
}

/** Python の s.split(sep, 1)[-1] */
function afterFirst(s: string, sep: string): string {
  const k = s.indexOf(sep);
  return k < 0 ? s : s.slice(k + sep.length);
}

/** `-Lo/path` / `-dkey@path`: 値は flag の並びのどの字の後からでも始まりうる */
function attachedValues(tok: string): string[] {
  if (!/^-[A-Za-z]/.test(tok)) return [];
  const out: string[] = [];
  // 相対の値も含めてどの位置からの後ろも見る: 拒否するパスの後ろに長い文が続くことがある (`-c'open(".env.local") …'`)。
  // 多すぎれば checkPaths / checkRemoved が見る期限で止まる
  for (let k = 2; k < tok.length; k++) {
    // surrogate の後ろ半分から切ると fsEncode が投げてコマンドが止まる
    const c = tok.charCodeAt(k);
    if (c >= 0xdc00 && c <= 0xdfff) continue;
    // join せず slice にする (元の文字列とメモリを共有するので、長い語でもメモリが 2 乗にならない)
    out.push(tok.slice(k));
  }
  return out;
}

/** パスとして見る候補 (Python 版の集合。順は意味を持たない: どれか 1 つでも当たれば止める) */
function candidates(tok: string, withFileUrl: boolean): string[] {
  const parts = new Set<string>([tok, afterFirst(tok, "=")]);
  if (withFileUrl) parts.add(tok.startsWith("file://") ? tok.slice("file://".length) : tok);
  for (const a of attachedValues(tok)) parts.add(a);
  return [...parts];
}

/** 中を見終えられないまま通さないため止める */
function tooFar(g: GuardCtx): never {
  const { names, ms } = g.globLimit;
  const unit = names === 1 ? "expanded file name" : "expanded file names";
  block(`the guard could not inspect every path within its limit (${names.toLocaleString("en-US")} ${unit} or ${ms / 1000} s per call); use fewer paths, shorter words or narrower globs`);
}

/** fn が上限か期限を越えたら止める */
function within<T>(g: GuardCtx, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof GlobBudgetExceeded) tooFar(g);
    throw e;
  }
}

/** n 件を数え、上限か期限を越えていたら止める。checkPaths / checkRemoved も使う (書く道具は同じ一致を Read・Write・checkRemoved で 3 度照合する) */
function spend(g: GuardCtx, n: number): void {
  within(g, () => charge(g.glob, n));
}


/** p と、part に glob の記号があれば p を展開した先 (realpath した)。p は part に .. があれば解く前のパス。展開も realpath も上限と期限の内で行う */
function expansions(g: GuardCtx, part: string, p: string): readonly string[] {
  if (!/[*?[]/.test(part)) return [p];
  let found = g.expanded.get(p);
  if (found === undefined) {
    const names = within(g, () => pyGlob(p, g.glob));
    const hops: string[] = [];
    found = [
      p,
      ...names.map((x) => {
        spend(g, 0);
        const [real, ...before] = spellings(g, x);
        for (const hop of before) hops.push(hop);
        return real as string;
      }),
    ];
    g.matchHops.set(p, hops);
    g.expanded.set(p, found);
  }
  return found;
}

/** token のどれかが globs に当たれば止める (`=` の右、`@` の後、`file://` の後、flag に続けた値も見る) */
export function checkPaths(
  g: GuardCtx,
  tokens: readonly string[],
  globs: readonly string[],
  kind: string,
  ti: ToolInput,
  allow: readonly string[] = [],
): void {
  for (const tok of tokens) {
    const parts = candidates(tok, true);
    const all = new Set<string>(parts);
    for (const p of parts) all.add(afterFirst(p, "@"));
    for (const part of all) {
      if (part === "") continue;
      const path = joinedPath(g, part, ti);
      const own = spellings(g, path);
      // 先に解くと、glob の後ろの .. (`x*/../y`) が展開した先ではなく glob の字面と打ち消し合う
      const start = part.includes("..") ? path : (own[0] as string);
      const found = expansions(g, part, start);
      // found の先頭は展開の起点で、own が見ている。.. を含む起点は解く前なので、比べると外へ出るだけのパスも止まる
      for (const q of [...own, ...found.slice(1), ...(g.matchHops.get(start) ?? [])]) {
        spend(g, 0);
        const hit = deniedAfterAllow(g, q, globs, allow);
        if (hit !== undefined) block(`command touches ${q}, denied by ${kind}(${origOf(g, hit)})`);
      }
    }
  }
}

/**
 * 書く道具に allow の dir を渡すと、その下にも効く (rm -rf・mv・chmod -R・rsync --delete・cp -r x dir/・tar -C dir)。
 * なので allow_write の entry の中のオペランドが Write の deny のパスを含むなら止める (ファイル名まで書かせる)。
 * allow の外のオペランドは普通の deny の検査 (checkPaths) に任せる。option の値も checkPaths と同じく見る
 */
export function checkRemoved(g: GuardCtx, args: readonly string[], globs: readonly string[], allow: readonly string[], ti: ToolInput): void {
  for (const tok of args) {
    for (const part of candidates(tok, false)) {
      if (part === "") continue;
      const p = resolvePath(g, part, ti);
      for (const q of expansions(g, part, p)) {
        spend(g, 0);
        if (pathDenied(g, q, allow, false) === undefined) continue;
        const under = `${q.replace(/\/+$/, "")}/`;
        const hit = globs.find((glob) => realBase(g, glob).startsWith(under));
        if (hit !== undefined) {
          block(`command acts on ${q}, which holds a path denied by Write(${origOf(g, hit)}); name the file instead of the dir`);
        }
      }
    }
  }
}

/** grep / glob が祖先から辿って届く Read の deny (p の下に根がある glob) */
export function readDenyBelow(g: GuardCtx, p: string, globs: readonly string[]): string | undefined {
  const under = `${p.replace(/\/+$/, "")}/`;
  return globs.find((glob) => realBase(g, glob).startsWith(under));
}

