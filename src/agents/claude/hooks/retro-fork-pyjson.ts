// precompact-retro-fork が transcript (JSONL) を写すときに固有のもの。読み手は core/py-json-loads.ts、値の形は core/py-value.ts。
// 複製は python の json.dumps(d, ensure_ascii=False) の形 (", " と ": " の区切り、非 ASCII はそのまま) で書く
import { PyError } from "../../../core/py-error.ts";
import { pyDumpsVal } from "../../../core/py-json.ts";
import { hasLoneSurrogate, PyNum, type PyVal } from "../../../core/py-value.ts";

/** json.dumps(v, ensure_ascii=False) を UTF-8 に書けるもの */
export function pyDumps(v: PyVal): string {
  // python は対になっていない surrogate を UTF-8 に書けずに落ちる (複製の失敗になる)。同じにする
  if (hasLoneSurrogate(v)) throw new PyError("UnicodeEncodeError", "surrogates not allowed");
  return pyDumpsVal(v, false);
}

/** python の == で文字列と比べる (文字列どうしのときだけ等しくなりうる) */
export const eqStr = (v: PyVal | undefined, s: string): boolean => typeof v === "string" && v === s;

/**
 * dict の key として使う値 (python の hash 等価: True == 1、1 == 1.0)。list / dict は python では key にできず落ちる
 */
export function hashKey(v: PyVal | undefined | number): string {
  if (typeof v === "number") return `n:${v}`;
  if (v === undefined || v === null) return "None";
  if (v === true) return "n:1";
  if (v === false) return "n:0";
  if (typeof v === "string") return `s:${v}`;
  if (v instanceof PyNum) return `n:${v.value}`;
  throw new PyError("TypeError", "unhashable type");
}

/** bytes を python の readlines() と同じく \n ごとに切る (\n は行に残す。最後の行は \n が無くてもよい) */
export function readlines(buf: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) {
      out.push(buf.subarray(start, i + 1));
      start = i + 1;
    }
  }
  if (start < buf.length) out.push(buf.subarray(start));
  return out;
}
