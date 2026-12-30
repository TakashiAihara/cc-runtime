// guard の 1 回の実行で持ち回るもの。Python 版のモジュールの大域 (CLONE・ORIG・os.environ) をここにまとめる。
import type { Ctx } from "../../../core/io.ts";
import type { GlobBudget } from "../../../core/py-os.ts";

export type Env = Ctx["env"];

/** glob の展開の上限: 名前の数とミリ秒 */
export type GlobLimit = { readonly names: number; readonly ms: number };

export type GuardCtx = {
  readonly env: Env;
  /** policy を持つ checkout の根 (`--clone` の値を normpath したもの。Python 版の CLONE) */
  readonly clone: string;
  /** policy に関わらず Write を止める `<clone>/**` */
  readonly cloneDeny: string;
  /** policy に関わらず Write を止める、この guard を動かしている実行ファイル (realpath)。Python 版は clone の中の guard.py で守られていたが、バイナリは clone の外にいる */
  readonly selfDeny: string;
  /** 展開した glob → policy に書いてあった形 (`~/.ssh/**`)。止めた理由に元の形を出すため (Python 版の ORIG) */
  readonly orig: Map<string, string>;
  /** realBase の結果 (followRoot と glob の組 → 解いた形)。1 回の hook の間は policy も fs も変わらない前提で、glob の展開の一致ごとに realpath を打ち直さない */
  readonly realBases: Map<string, string>;
  /** 1 回の hook の間の glob の展開の残り (全 token で分け合う)。越えたら止める */
  readonly glob: GlobBudget;
  /** 止めた理由に出す上限。env で下げたときもその値を出す */
  readonly globLimit: GlobLimit;
  /** 展開した glob の起点 (part に .. があれば解く前、無ければ解いたパス) → [その起点, realpath した一致...]。Read と Write と checkRemoved が同じ token を見るので、展開と数えるのは 1 度 */
  readonly expanded: Map<string, readonly string[]>;
  /** expanded と同じ起点 → 一致が辿った symlink の途中の綴り。checkPaths だけが見る */
  readonly matchHops: Map<string, readonly string[]>;
  /** 在る要素の readlink の結果 (行き先 / symlink でない false) を LINKS_MAX 件まで。realpath と linkHops が分け合う。glob の一致は同じ親を何度も通るので、覚えた要素は fs に聞き直さない。無い要素は覚えない */
  readonly links: Map<string, string | false | null>;

};

/** Python 版の `ORIG.get(hit, hit)` */
export function origOf(g: GuardCtx, hit: string): string {
  return g.orig.get(hit) ?? hit;
}

/** 止める。Python 版の block() は SystemExit を投げて外まで抜けるので、ここも例外で抜ける */
export class GuardBlock {
  constructor(readonly reason: string) {}
}

export function block(reason: string): never {
  throw new GuardBlock(reason);
}
