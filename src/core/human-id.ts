// session の短い id (session id の sha1 を base32 にした先頭 6 文字)。導き方はここの 1 つだけにする。
// 主体 (Claude Code / Devin) に依らない。置き場と読み方は主体ごとに agents/<主体>/ に置く
// (Claude Code は agents/claude/human-id-cache.ts)。
import { createHash } from "node:crypto";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** RFC 4648 の base32 (python の base64.b32encode と同じ。末尾の = も付ける) */
export function base32(bytes: Uint8Array): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  while (out.length % 8 !== 0) out += "=";
  return out;
}

/** session id から導く短い id */
export function computeHumanId(sessionId: string): string {
  return base32(createHash("sha1").update(sessionId, "utf8").digest()).slice(0, 6);
}
