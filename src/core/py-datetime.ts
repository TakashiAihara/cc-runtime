// Python の datetime (C 実装 _datetimemodule.c, Python 3.13) のうち、datetime.fromisoformat と datetime.timestamp() を
// 同じ結果になるように移したもの。Python で書かれていた hook が transcript の時刻を読むところで使う。
//
// fromisoformat は pure Python 版 (_pydatetime) ではなく C 版の読み方に合わせる (python3 が実際に使うのは C 版)。
// C 版は UTF-8 のバイト列の位置で読み、時・分の後ろの小数 ("10.5")・区切りの無い時刻の続き ("1010101" を 10:10:10.1)・
// 秒の後ろの余分な 1 文字 (時差の前なら捨てる) などを受ける点が pure Python 版と違う。
// 振る舞いは python3.13 の datetime.fromisoformat と突き合わせて確かめた (区切りの位置・小数・時差の形を崩した数千の文字列)。
// timestamp() は tz の無い値を、その時点の TZ の現地時刻として読む (C 版の local_to_seconds と同じ手順で、
// 夏時間の重なりは早い方、飛んだ時刻は移る前の時差で読む)。現地時刻は JS の Date (TZ env を見る) で引く。

/** datetime の値。offsetUs は tz の時差 (µs)。tz の無い値は undefined */
export type PyDateTime = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  microsecond: number;
  offsetUs: number | undefined;
};

/** Python の ValueError (fromisoformat が受けない形・範囲外の値) */
export class PyValueError extends Error {
  override name = "ValueError";
}

const isDigit = (c: number | undefined): boolean => c !== undefined && c >= 0x30 && c <= 0x39;

/** C の parse_digits。n 桁の ASCII の数字を読み、次の位置を返す。読めなければ undefined (文字列の後ろは NUL として読む) */
function parseDigits(b: Uint8Array, at: number, n: number): [number, number] | undefined {
  let v = 0;
  for (let i = 0; i < n; i++) {
    const c = b[at + i];
    if (!isDigit(c)) return undefined;
    v = v * 10 + (c! - 0x30);
  }
  return [v, at + n];
}

/** UTF-8 の先頭バイトから、その文字のバイト数 */
function utf8CharLen(lead: number): number {
  if (lead >= 0xf0) return 4;
  if (lead >= 0xe0) return 3;
  if (lead >= 0xc0) return 2;
  return 1;
}

/** C の _find_isoformat_datetime_separator (バイトの位置) */
function findSeparator(b: Uint8Array): number {
  const len = b.length;
  if (len === 7) return 7;
  const DASH = 0x2d;
  const W = 0x57;
  if (b[4] === DASH) {
    if (b[5] === W) {
      if (len < 8) return -1;
      if (len > 8 && b[8] === DASH) {
        if (len === 9) return -1;
        if (len > 10 && isDigit(b[10])) return 8;
        return 10;
      }
      return 8;
    }
    return 10;
  }
  if (b[4] === W) {
    let idx = 7;
    for (; idx < len; idx++) if (!isDigit(b[idx])) break;
    if (idx < 9) return idx;
    return idx % 2 === 0 ? 7 : 8;
  }
  return 8;
}

// ── 暦 (proleptic Gregorian。序数は 0001-01-01 が 1) ─────────────────

const isLeap = (y: number): boolean => y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const daysInMonth = (y: number, m: number): number => (m === 2 && isLeap(y) ? 29 : DAYS_IN_MONTH[m]!);
const DAYS_BEFORE_MONTH = [0, 0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];

function daysBeforeYear(y: number): number {
  const z = y - 1;
  return z * 365 + Math.floor(z / 4) - Math.floor(z / 100) + Math.floor(z / 400);
}

function ymdToOrd(y: number, m: number, d: number): number {
  return daysBeforeYear(y) + DAYS_BEFORE_MONTH[m]! + (m > 2 && isLeap(y) ? 1 : 0) + d;
}

/** 序数 → [年, 月, 日] (C の ord_to_ymd) */
function ordToYmd(ord: number): [number, number, number] {
  let n = ord - 1;
  const n400 = Math.floor(n / 146097);
  n -= n400 * 146097;
  const n100 = Math.floor(n / 36524);
  n -= n100 * 36524;
  const n4 = Math.floor(n / 1461);
  n -= n4 * 1461;
  const n1 = Math.floor(n / 365);
  n -= n1 * 365;
  const year = n400 * 400 + 1 + n100 * 100 + n4 * 4 + n1;
  if (n1 === 4 || n100 === 4) return [year - 1, 12, 31];
  const leap = n1 === 3 && (n4 !== 24 || n100 === 3);
  let month = (n + 50) >> 5;
  let preceding = DAYS_BEFORE_MONTH[month]! + (month > 2 && leap ? 1 : 0);
  if (preceding > n) {
    month -= 1;
    preceding -= month === 2 && leap ? 29 : DAYS_IN_MONTH[month]!;
  }
  return [year, month, n - preceding + 1];
}

function isoWeek1Monday(year: number): number {
  const firstDay = ymdToOrd(year, 1, 1);
  const firstWeekday = (firstDay + 6) % 7;
  let monday = firstDay - firstWeekday;
  if (firstWeekday > 3) monday += 7;
  return monday;
}

/** C の iso_to_ymd。範囲外なら undefined */
function isoToYmd(isoYear: number, week: number, day: number): [number, number, number] | undefined {
  if (isoYear < 1 || isoYear > 9999) return undefined;
  if (week <= 0 || week >= 53) {
    let outOfRange = true;
    if (week === 53) {
      const firstWeekday = (ymdToOrd(isoYear, 1, 1) + 6) % 7;
      if (firstWeekday === 3 || (firstWeekday === 2 && isLeap(isoYear))) outOfRange = false;
    }
    if (outOfRange) return undefined;
  }
  if (day <= 0 || day >= 8) return undefined;
  return ordToYmd(isoWeek1Monday(isoYear) + (week - 1) * 7 + day - 1);
}

// ── fromisoformat ─────────────────────────────────

/** C の parse_isoformat_date (len は区切りまでのバイト数) */
function parseDate(b: Uint8Array, len: number): [number, number, number] | undefined {
  const y = parseDigits(b, 0, 4);
  if (!y) return undefined;
  let p = y[1];
  const usesSep = b[p] === 0x2d;
  if (usesSep) p++;
  if (b[p] === 0x57) {
    p++;
    const w = parseDigits(b, p, 2);
    if (!w) return undefined;
    p = w[1];
    let isoDay = 1;
    if (p < len) {
      if (usesSep && b[p++] !== 0x2d) return undefined;
      const d = parseDigits(b, p, 1);
      if (!d) return undefined;
      isoDay = d[0];
    }
    return isoToYmd(y[0], w[0], isoDay);
  }
  const m = parseDigits(b, p, 2);
  if (!m) return undefined;
  p = m[1];
  if (usesSep && b[p++] !== 0x2d) return undefined;
  const d = parseDigits(b, p, 2);
  if (!d) return undefined;
  return [y[0], m[0], d[0]];
}

const CORRECTION = [100000, 10000, 1000, 100, 10];

/**
 * C の parse_hh_mm_ss_ff。[start, end) を読む ([hour, minute, second, µs, 後ろに残りがあるか])。
 * 文字列の後ろ (end を超えた位置) も C と同じく読み、文字列の終わりは NUL として扱う。読めなければ undefined
 */
function parseHms(b: Uint8Array, start: number, end: number): [number, number, number, number, boolean] | undefined {
  const vals = [0, 0, 0];
  let p = start;
  let hasSep = true;
  let i = 0;
  for (; i < 3; i++) {
    const r = parseDigits(b, p, 2);
    if (!r) return undefined;
    vals[i] = r[0];
    p = r[1];
    const c = b[p] ?? 0;
    p++;
    if (i === 0) hasSep = c === 0x3a;
    // 小数点 (. か ,) は時・分・秒のどれの後ろでも小数の始まり。区切りより先に見る (python3.13 で確かめた振る舞い)
    if (c === 0x2e || c === 0x2c) break;
    if (p >= end) return [vals[0]!, vals[1]!, vals[2]!, 0, c !== 0];
    if (hasSep && c === 0x3a) continue;
    if (!hasSep) p--;
    else return undefined;
  }
  const remains = end - p;
  // 小数点の後ろに何も無い ("10:11:12." や "10.+05:00") は受けない
  if (remains <= 0) return undefined;
  const toParse = remains >= 6 ? 6 : remains;
  const f = parseDigits(b, p, toParse);
  if (!f) return undefined;
  let us = f[0];
  p = f[1];
  if (toParse < 6) us *= CORRECTION[toParse - 1]!;
  while (isDigit(b[p])) p++;
  return [vals[0]!, vals[1]!, vals[2]!, us, (b[p] ?? 0) !== 0];
}

/** C の parse_isoformat_time。[hour, minute, second, µs, tz の時差 (µs) か undefined] */
function parseTime(b: Uint8Array, start: number): [number, number, number, number, number | undefined] | undefined {
  const end = b.length;
  let tz = start;
  do {
    const c = b[tz];
    if (c === 0x5a || c === 0x2b || c === 0x2d) break;
  } while (++tz < end);
  const t = parseHms(b, start, tz);
  if (!t) return undefined;
  if (tz === end) return t[4] ? undefined : [t[0], t[1], t[2], t[3], undefined];
  if (b[tz] === 0x5a) return (b[tz + 1] ?? 0) !== 0 ? undefined : [t[0], t[1], t[2], t[3], 0];
  const sign = b[tz] === 0x2d ? -1 : 1;
  const z = parseHms(b, tz + 1, end);
  if (z === undefined) return undefined;
  const [zh, zm, zs, zus, more] = z;
  // 後ろに残りがあれば失敗。欄ごとの範囲は見ない ("+1075" は 10 時間 75 分)。全体が 24 時間未満かは呼ぶ側 (timezone) が見る
  if (more) return undefined;
  return [t[0], t[1], t[2], t[3], sign * ((zh * 3600 + zm * 60 + zs) * 1_000_000 + zus)];
}

/** Python の str を、C 版が読む UTF-8 のバイト列にする。区切りの位置 (7・8・10) の片割れの surrogate は 'T' に替える */
function sanitizedBytes(s: string): Uint8Array | undefined {
  const cps = Array.from(s);
  if (cps.length < 7) return undefined;
  for (const pos of [7, 8, 10]) {
    if (pos > cps.length) break;
    const ch = cps[pos];
    if (ch !== undefined && ch.length === 1 && /[\ud800-\udfff]/.test(ch)) {
      cps[pos] = "T";
      break;
    }
  }
  const out = cps.join("");
  // ほかの位置の片割れは UTF-8 にできず失敗
  if (!out.isWellFormed()) return undefined;
  return new TextEncoder().encode(out);
}

/** datetime.fromisoformat(s)。受けない形・範囲外は PyValueError */
export function fromIsoformat(s: string): PyDateTime {
  const invalid = () => new PyValueError(`Invalid isoformat string: ${s}`);
  const b = sanitizedBytes(s);
  if (b === undefined) throw invalid();
  const sep = findSeparator(b);
  if (sep < 0) throw invalid();
  const date = parseDate(b, sep);
  if (!date) throw invalid();
  let time: [number, number, number, number, number | undefined] = [0, 0, 0, 0, undefined];
  if (b.length > sep) {
    // 区切りは任意の 1 文字 (ASCII でなくてもよい)。UTF-8 の 1 文字分を飛ばす
    const t = parseTime(b, sep + utf8CharLen(b[sep]!));
    if (!t) throw invalid();
    time = t;
  }
  const [year, month, day] = date;
  const [hour, minute, second, microsecond, offsetUs] = time;
  // new_datetime の範囲の検査
  if (year < 1 || year > 9999) throw new PyValueError(`year ${year} is out of range`);
  if (month < 1 || month > 12) throw new PyValueError("month must be in 1..12");
  if (day < 1 || day > daysInMonth(year, month)) throw new PyValueError("day is out of range for month");
  if (hour > 23) throw new PyValueError("hour must be in 0..23");
  if (minute > 59) throw new PyValueError("minute must be in 0..59");
  if (second > 59) throw new PyValueError("second must be in 0..59");
  // timezone(offset) は 24 時間未満 (両端を含まない) だけを受ける
  if (offsetUs !== undefined && Math.abs(offsetUs) >= 86_400_000_000) {
    throw new PyValueError("offset must be a timedelta strictly between -timedelta(hours=24) and timedelta(hours=24)");
  }
  return { year, month, day, hour, minute, second, microsecond, offsetUs };
}

// ── timestamp ─────────────────────────────────

/** 0001-01-01 から 1970-01-01 までの秒 */
const EPOCH_SECONDS = 719163 * 86400;

function utcToSeconds(y: number, mo: number, d: number, h: number, mi: number, s: number): number {
  if (y < 1 || y > 9999) throw new PyValueError(`year ${y} is out of range`);
  return ((ymdToOrd(y, mo, d) * 24 + h) * 60 + mi) * 60 + s;
}

/** C の local(u): u (0001-01-01 起点の秒) を現地時刻にし、その壁時計を同じ起点の秒で返す */
function local(u: number): number {
  const t = new Date((u - EPOCH_SECONDS) * 1000);
  return utcToSeconds(t.getFullYear(), t.getMonth() + 1, t.getDate(), t.getHours(), t.getMinutes(), t.getSeconds());
}

/** C の local_to_seconds (fold=0) */
function localToSeconds(dt: PyDateTime): number {
  const MAX_FOLD = 24 * 3600;
  const t = utcToSeconds(dt.year, dt.month, dt.day, dt.hour, dt.minute, dt.second);
  const a = local(t) - t;
  const u1 = t - a;
  const t1 = local(u1);
  let b: number;
  if (t1 === t) {
    const u2 = u1 - MAX_FOLD;
    b = local(u2) - u2;
    if (a === b) return u1;
  } else {
    b = t1 - u1;
  }
  const u2 = t - b;
  if (local(u2) === t) return u2;
  if (t1 === t) return u1;
  // 飛んだ時刻 (どちらの時差でも解けない): fold=0 は大きい方
  return Math.max(u1, u2);
}

/** datetime.timestamp() (float の秒) */
export function timestamp(dt: PyDateTime): number {
  if (dt.offsetUs === undefined) {
    return localToSeconds(dt) - EPOCH_SECONDS + dt.microsecond / 1e6;
  }
  // (self - epoch).total_seconds(): µs の整数 (int) を 10**6 で割る。int / int は正しく丸めた float になるので、
  // 10 進の字面にして JS の Number に読ませる (Number の字面読みも正しく丸める。2^53 を超える µs でも同じ値になる)
  const secs = BigInt(((ymdToOrd(dt.year, dt.month, dt.day) * 24 + dt.hour) * 60 + dt.minute) * 60 + dt.second - EPOCH_SECONDS);
  const total = secs * 1_000_000n + BigInt(dt.microsecond) - BigInt(dt.offsetUs);
  const abs = total < 0n ? -total : total;
  const v = Number(`${abs / 1_000_000n}.${(abs % 1_000_000n).toString().padStart(6, "0")}`);
  return total < 0n ? -v : v;
}
