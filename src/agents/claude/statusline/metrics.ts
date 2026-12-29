// 🖥 の行のマシンの値: ⚙️ CPU / 📈 load / 💾 メモリ / 💿 disk / 🧺 tmp / 🐳 docker / 🔶 AWS。
// どれも /proc や statfs を自分で読む (shell 版の awk / cut / df / nproc はただの読み取りなので TS にした)。
import { readFileSync, renameSync, realpathSync, statfsSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname } from "node:path";
import { currentUid } from "../../../core/uid.ts";
import { isFile } from "../../../core/fsx.ts";
import { fileMtime, readFile, type CacheCtx } from "./cache.ts";
import { C_RESET, gradColor } from "./colors.ts";
import { capture, which, type Env } from "./proc.ts";
import { idiv, roundHalfEven, stripNl } from "./sh.ts";

function read(p: string): string | undefined {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * CPU 使用率。/proc/stat は起動からの累積なので、前回の描画のサンプルをファイルに残して差分から出す
 * (sleep を挟まない。区間 = 前回の描画からの経過)
 */
export function cpuPart(): string {
  const stat = read("/proc/stat");
  if (stat === undefined) return "";
  const line = stat.split("\n").find((l) => l.startsWith("cpu "));
  if (line === undefined) return "";
  const f = line.trim().split(/\s+/).slice(1).map(Number);
  const total = f.reduce((a, b) => a + b, 0);
  // idle と iowait を idle 扱いにする
  const idle = (f[3] ?? 0) + (f[4] ?? 0);
  // uid が取れなければ前回の標本の置き場を決められないので出さない (他人の標本を読み書きしない)
  const uid = currentUid();
  if (uid === undefined) return "";
  const sample = `/tmp/claude-cpu-sample-${uid}`;
  let pct: number | undefined;
  if (isFile(sample)) {
    const [pt = "", pi = ""] = (readFile(sample) ?? "").split("\n")[0]?.trim().split(/\s+/) ?? [];
    const dt = total - Number(pt);
    const di = idle - Number(pi);
    if (/^\d+$/.test(pt) && /^\d+$/.test(pi) && dt > 0) pct = idiv((dt - di) * 100, dt);
  }
  try {
    writeFileSync(sample, `${total} ${idle}`);
  } catch {
    // 書けなくても描画は止めない
  }
  if (pct === undefined) return "";
  return `⚙️ ${gradColor(pct, 60, 85, true)}${pct}%${C_RESET}`;
}

/** load average。色はコア数で正規化 (1.0 = 飽和)、表示は生の値 */
export function loadPart(): string {
  const la = read("/proc/loadavg");
  if (la === undefined) return "";
  const load1 = la.split(" ")[0] ?? "";
  if (load1 === "") return "";
  const ncpu = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
  if (!(ncpu > 0)) return "";
  // /proc/loadavg は常に小数 2 桁なので、点を抜けば 100 倍の整数になる
  const v = Number(load1.replace(".", ""));
  return `📈 ${gradColor(v, ncpu * 100, ncpu * 200, true)}${load1}${C_RESET}`;
}

/** メモリ使用率 (Linux は /proc/meminfo、macOS は sysctl と vm_stat) */
export async function memPct(env: Env): Promise<string> {
  const mi = read("/proc/meminfo");
  if (mi !== undefined) {
    const t = Number(/^MemTotal:\s+(\d+)/m.exec(mi)?.[1] ?? 0);
    const a = Number(/^MemAvailable:\s+(\d+)/m.exec(mi)?.[1] ?? 0);
    return t > 0 ? String(roundHalfEven(((t - a) * 100) / t)) : "";
  }
  if (process.platform !== "darwin") return "";
  // Activity Monitor の "Memory Used" = (active + wired + compressor) * page_size
  const [mem, vm] = await Promise.all([capture(["sysctl", "-n", "hw.memsize"], env), capture(["vm_stat"], env)]);
  const total = Number(mem.stdout.trim());
  const page = Number(/page size of (\d+)/.exec(vm.stdout)?.[1] ?? NaN);
  if (!(total > 0) || !(page > 0)) return "";
  const pages = (name: string) => Number(new RegExp(`${name}:\\s+(\\d+)`).exec(vm.stdout)?.[1] ?? 0);
  const used = (pages("Pages active") + pages("Pages wired down") + pages("Pages occupied by compressor")) * page;
  return String(roundHalfEven((used * 100) / total));
}

type StatfsCounts = { blocks: number; bfree: number; bavail: number };

/** df -P の Capacity と同じく切り上げた使用率。分母が 0 なら undefined */
function usedPct(s: StatfsCounts): number | undefined {
  const used = s.blocks - s.bfree;
  const denom = used + s.bavail;
  return denom > 0 ? Math.ceil((used * 100) / denom) : undefined;
}

/** cwd のパーティションの使用率 */
export function diskPart(): string {
  let pct: string;
  try {
    pct = String(usedPct(statfsSync(".")) ?? "-");
  } catch {
    return "";
  }
  return `💿 ${gradColor(pct, 75, 90, true)}${pct}%${C_RESET}`;
}

/** /tmp の使用率。マウントポイントでなければ statfs は /tmp を含む領域全体の値になるので出さない */
export function tmpPart(
  dir = "/tmp",
  statfs = (p: string): StatfsCounts => statfsSync(p),
  devOf = (p: string): number => statSync(p).dev,
): string {
  let pct: number | undefined;
  try {
    const real = realpathSync(dir);
    // `/` ではなく親と比べる。`/` と別の領域にある普通のディレクトリ (macOS の /private/tmp) も dev が `/` と違う
    if (devOf(real) === devOf(dirname(real))) return "";
    pct = usedPct(statfs(real));
  } catch {
    return "";
  }
  if (pct === undefined) return "";
  return `🧺 tmp ${gradColor(pct, 75, 90, true)}${pct}%${C_RESET}`;
}

/** docker の稼働コンテナ数。docker ps は重いので 30 秒のキャッシュを裏で更新する */
export function dockerPart(ctx: CacheCtx): string {
  try {
    if (!statSync("/var/run/docker.sock").isSocket()) return "";
  } catch {
    return "";
  }
  const cache = "/tmp/claude-docker-count";
  const age = isFile(cache) ? ctx.now - fileMtime(cache, ctx.now) : 999999;
  if (age >= 30) ctx.jobs.push({ kind: "docker", cache });
  if (!isFile(cache)) return "";
  const n = stripNl(readFile(cache) ?? "");
  return n !== "" && n !== "0" ? `🐳 ${n}` : "";
}

/** docker ps -q | wc -l を書く (裏で走る) */
export async function refreshDocker(cache: string, env: Env): Promise<void> {
  const bin = which("docker", env);
  const out = bin === undefined ? "" : (await capture([bin, "ps", "-q"], env)).stdout;
  const n = out.split("\n").length - 1;
  try {
    writeFileSync(`${cache}.tmp`, `${n}\n`);
    renameSync(`${cache}.tmp`, cache);
  } catch {
    // 書けなくても次で直る
  }
}

/** AWS のプロファイル。prod は赤の太字、stg は黄、それ以外は cyan */
export function awsPart(env: Env): string {
  const prof = env.AWS_PROFILE || env.AWS_DEFAULT_PROFILE || "";
  if (prof === "") return "";
  const color = prof.includes("prod") ? "\x1b[31m\x1b[1m" : prof.includes("stg") || prof.includes("staging") ? "\x1b[33m" : "\x1b[36m";
  return `🔶 ${color}${prof}${C_RESET}`;
}
