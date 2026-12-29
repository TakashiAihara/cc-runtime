// herdr の CLI (`herdr pane report-metadata` / `herdr workspace report-metadata` / `herdr pane get`) の argv と答えの読み方。
// Claude Code の hook / statusline と Devin の hook が同じ形で叩く。
//
// herdr の約束 (herdr 0.9.5 の隔離 server で実測、2026-12-07):
//   - 1 report の token の set + clear は合わせて 16 個まで (api_helpers.rs MAX_METADATA_TOKEN_KEYS_PER_REQUEST)。超える report は丸ごと拒否
//   - 1 つの pane が持てる token は 32 個まで。超える report は丸ごと拒否
//   - token は pane ごとに名前で持たれ、別の source の clear でも消える
//   - --seq を付けた report は、同じ source の前の seq 以下なら捨てられる (比較は source ごと)。seq の無い report は常に受理され、
//     基準値も進めない
//   - token は herdr のメモリ上にしか無く、server の再起動で消える

/** 1 report の token の set + clear の上限 */
export const MAX_TOKENS_PER_REPORT = 16;

/** 1 つの pane が持てる token の上限 */
export const MAX_TOKENS_PER_PANE = 32;

/** `herdr <scope> report-metadata <target> --source <source> [--agent <agent>]` */
export function reportHead(scope: "pane" | "workspace", target: string, source: string, agent?: string): string[] {
  const argv = ["herdr", scope, "report-metadata", target, "--source", source];
  if (agent !== undefined) argv.push("--agent", agent);
  return argv;
}

/** --token k=v */
export function tokenArgs(key: string, value: string): string[] {
  return ["--token", `${key}=${value}`];
}

/** --clear-token k */
export function clearArgs(key: string): string[] {
  return ["--clear-token", key];
}

/** --seq n。undefined なら付けない (herdr は seq の無い report を常に受理し、基準値も進めない) */
export function seqArgs(seq: bigint | undefined): string[] {
  return seq === undefined ? [] : ["--seq", String(seq)];
}

/**
 * 今の時刻の ns (Python の time.time_ns() と同じ桁の 19 桁)。--seq に使う。
 * 別のプロセス (Python 版の hook を含む) の seq と大小を比べられるよう、単調な時計ではなく壁時計から取る
 */
export function epochNs(): bigint {
  return BigInt(Math.round((performance.timeOrigin + performance.now()) * 1000)) * 1000n;
}

/**
 * `herdr pane get <pane>` の答えの result.pane.agent_session.value (その pane で動いている agent の session id)。
 * JSON でない・形が違う・その値が無いときは undefined
 */
export function paneAgentSession(stdout: string): unknown {
  let root: unknown;
  try {
    root = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  let cur: unknown = root;
  for (const k of ["result", "pane", "agent_session", "value"]) {
    if (cur === null || typeof cur !== "object" || Array.isArray(cur) || !Object.hasOwn(cur, k)) return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}
