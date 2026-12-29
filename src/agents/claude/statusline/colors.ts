// 色の定数としきい値の色。値は shell 版と同じ SGR の並び (出力をバイト単位で揃えるため)。
import { idiv } from "./sh.ts";

// 地の色は純白に固定する。端末テーマの既定前景色は多くのダークテーマで薄いグレーなので、明示しないと全体がグレーがかる
export const C_BASE = "\x1b[38;2;255;255;255m";
export const C_OFF = "\x1b[0m";
// 色を閉じたら地の色へ戻す (素の \x1b[0m だけだとテーマ既定色に戻る)
export const C_RESET = C_OFF + C_BASE;
// 補助情報。今は地の色と同じ
export const C_AUX = C_BASE;
export const C_RED = "\x1b[31m";
export const C_RED_B = "\x1b[31m\x1b[1m";
export const C_GREEN = "\x1b[32m";
export const C_GREEN_B = "\x1b[32m\x1b[1m";
export const C_YELLOW = "\x1b[33m";
export const C_YELLOW_B = "\x1b[33m\x1b[1m";
export const C_BLUE = "\x1b[34m";
export const C_MAGENTA = "\x1b[35m";
export const C_CYAN = "\x1b[36m";
export const C_CYAN_B = "\x1b[36m\x1b[1m";
/** 取れなかった・古い印 (赤い ?) */
export const C_Q = `${C_RED}?${C_RESET}`;

/**
 * しきい値付きの値を 緑 → 黄 → 赤 の truecolor で塗る (grad_color)。
 * v は文字列のまま受け、小数点から後ろを落として整数として読む (整数でなければ 0)。
 * 0 = 緑 / y = 黄 / r 以上 = 赤 で補間する。bold は赤のときだけ太字を足す
 */
export function gradColor(value: string | number, y: number, r: number, bold = false): string {
  const s = String(value);
  const dot = s.lastIndexOf(".");
  const head = dot < 0 ? s : s.slice(0, dot);
  const v = /^-?[0-9]+$/.test(head) ? Number(head) : 0;
  if (v >= r) return `\x1b[38;2;239;68;68m${bold ? "\x1b[1m" : ""}`;
  let a: [number, number, number];
  let b: [number, number, number];
  let t: number;
  if (v < y) {
    a = [74, 222, 128];
    b = [250, 204, 21];
    t = v <= 0 ? 0 : idiv(v * 1000, y);
  } else {
    a = [250, 204, 21];
    b = [239, 68, 68];
    t = idiv((v - y) * 1000, r - y);
  }
  const ch = (k: 0 | 1 | 2) => a[k] + idiv((b[k] - a[k]) * t, 1000);
  return `\x1b[38;2;${ch(0)};${ch(1)};${ch(2)}m`;
}
