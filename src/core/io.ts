// hook と statusline が共通で使う入出力。Claude Code は stdin に JSON を渡し、stdout と exit code を見る。

/** 1 回の実行に渡すもの。テストしやすいよう、process に直接触らずここから読む */
export type Ctx = {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  /** stdin をすべて読む (2 回目以降は同じ値) */
  stdin(): Promise<string>;
  /**
   * stdin をすべてバイト列のまま読む (壊れた UTF-8 や BOM を自分で扱いたい hook 用)。stdin() と同じ流れを読むので、
   * 1 回の実行ではどちらか片方だけを使う。無い Ctx (テストで組んだものなど) もある
   */
  stdinBytes?(): Promise<Uint8Array>;
  out(s: string): void;
  err(s: string): void;
};

/** hook / statusline の戻り値は exit code */
export type Handler = (ctx: Ctx) => Promise<number> | number;

export function processCtx(argv: readonly string[]): Ctx {
  let cached: Promise<string> | undefined;
  let cachedBytes: Promise<Uint8Array> | undefined;
  return {
    argv,
    env: process.env,
    stdin: () => (cached ??= readStdin()),
    stdinBytes: () => (cachedBytes ??= readStdinBytes()),
    out: (s) => void process.stdout.write(s),
    err: (s) => void process.stderr.write(s),
  };
}

async function readStdin(): Promise<string> {
  // stdin が端末なら待たない (手で叩いたとき)
  if (process.stdin.isTTY) return "";
  return await Bun.stdin.text();
}

async function readStdinBytes(): Promise<Uint8Array> {
  if (process.stdin.isTTY) return new Uint8Array();
  return await Bun.stdin.bytes();
}
