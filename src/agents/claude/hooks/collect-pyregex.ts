// redact/rules.json の正規表現は Python の re で書いてある (claude-config の hook / proxy / 収集が同じファイルを読む)。
// JS の RegExp とは意味が違うところがあるので、Python の意味に寄せて書き換えてから使う:
//   - \d \w \s \b: Python (str の pattern) は Unicode で数える。JS は u flag でも ASCII だけ
//   - . は Python では \n 以外。JS は \r や U+2028 も外す
//   - $ は Python では末尾か、末尾の \n の直前
//   - 先頭の (?i) は Python では pattern 全体の flag。JS は書けない
// 書き換えられない書き方 (\N{...} や (?x) など) に当たったら投げる。呼ぶ側はマスクできなかったとして送らない
// (送らずに捨てるほうが、意味の違う規則で秘密を素通りさせるより軽い)。

export class PyRegexError extends Error {}

const U_WORD = "\\p{L}\\p{N}_";
const U_SPACE = "\\t\\n\\v\\f\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const A_WORD = "A-Za-z0-9_";
const A_SPACE = " \\t\\n\\r\\f\\v";
// u flag の下で \ を付けてよい記号 (それ以外の記号は \u{..} で書く)
// [ ] の中の \S \D \W を charClass に知らせる印 (pattern に出てこない文字)
const NEG = "\u0000NEG\u0000";
const SYNTAX = new Set([..."^$\\.*+?()[]{}|/"]);

type Flags = {
  i: boolean;
  m: boolean;
  s: boolean;
  a: boolean;
};

function literal(ch: string): string {
  if (SYNTAX.has(ch)) return `\\${ch}`;
  return `\\u{${ch.codePointAt(0)!.toString(16)}}`;
}

/**
 * Python の pattern を JS の source と flag に書き換える。
 * 返す source は u flag 前提。g / y などは呼ぶ側が足す
 */
export function translatePy(src: string, initialFlags = ""): { source: string; flags: string } {
  const f: Flags = { i: false, m: false, s: false, a: false };
  const applyFlag = (c: string) => {
    if (c === "i" || c === "m" || c === "s" || c === "a") f[c] = true;
    else if (c === "u") return;
    else throw new PyRegexError(`unsupported flag (?${c})`);
  };
  for (const c of initialFlags) applyFlag(c);
  let i = 0;
  // 先頭の (?imsa) は pattern 全体の flag
  const head = /^\(\?([aiLmsux]+)\)/.exec(src);
  if (head) {
    for (const c of head[1]!) applyFlag(c);
    i = head[0].length;
  }
  const globalI = f.i;
  // (?s:...) などの中だけ flag が変わる。. ^ $ の書き換えは今の flag で決める
  const stack: Flags[] = [];
  let out = "";
  const word = () => (f.a ? A_WORD : U_WORD);
  const space = () => (f.a ? A_SPACE : U_SPACE);
  const digit = () => (f.a ? "0-9" : "\\p{Nd}");
  const wb = () => `(?:(?<=[${word()}])(?![${word()}])|(?<![${word()}])(?=[${word()}]))`;
  const nwb = () => `(?:(?<=[${word()}])(?=[${word()}])|(?<![${word()}])(?![${word()}]))`;

  /** \ の後ろ。inClass なら [ ] の中で使える形にする */
  const escape = (inClass: boolean): string => {
    const c = src[i + 1];
    if (c === undefined) throw new PyRegexError("trailing backslash");
    i += 2;
    switch (c) {
      case "d":
        return inClass ? digit() : `[${digit()}]`;
      case "w":
        return inClass ? word() : `[${word()}]`;
      case "s":
        return inClass ? space() : `[${space()}]`;
      case "D":
      case "W":
      case "S": {
        const body = c === "D" ? digit() : c === "W" ? word() : space();
        // [ ] の中の \S などは JS の [ ] に入れられない。印を付けて返し、charClass が組み立て直す
        return inClass ? `${NEG}${body}` : `[^${body}]`;
      }
      case "b":
        return inClass ? "\\x08" : wb();
      case "B":
        if (inClass) throw new PyRegexError("\\B inside a class");
        return nwb();
      case "A":
        if (inClass) throw new PyRegexError("\\A inside a class");
        return "(?<![\\s\\S])";
      case "Z":
        if (inClass) throw new PyRegexError("\\Z inside a class");
        return "(?![\\s\\S])";
      case "n":
      case "t":
      case "r":
      case "f":
      case "v":
        return `\\${c}`;
      case "a":
        return "\\x07";
      case "x": {
        const hex = src.slice(i, i + 2);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new PyRegexError("bad \\x escape");
        i += 2;
        return `\\x${hex}`;
      }
      case "u": {
        const hex = src.slice(i, i + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new PyRegexError("bad \\u escape");
        i += 4;
        return `\\u{${hex}}`;
      }
      case "U": {
        const hex = src.slice(i, i + 8);
        if (!/^[0-9a-fA-F]{8}$/.test(hex)) throw new PyRegexError("bad \\U escape");
        i += 8;
        return `\\u{${hex}}`;
      }
      default:
        break;
    }
    if (/[0-9]/.test(c)) {
      // \0 と 3 桁の 8 進は文字。それ以外の数字は group の参照
      const oct3 = /^[0-7]{3}/.exec(src.slice(i - 1));
      if (c === "0" || oct3) {
        const m = /^[0-7]{1,3}/.exec(src.slice(i - 1))!;
        i += m[0].length - 1;
        return `\\u{${Number.parseInt(m[0], 8).toString(16)}}`;
      }
      if (inClass) throw new PyRegexError("backreference inside a class");
      const m = /^[0-9]{1,2}/.exec(src.slice(i - 1))!;
      i += m[0].length - 1;
      return `(?:\\${m[0]})`;
    }
    // 英字の escape で上に無いもの (\N{...} を含む) は Python でも誤りか、書き換えられないもの
    if (/[A-Za-z]/.test(c)) throw new PyRegexError(`unsupported escape \\${c}`);
    return literal(c);
  };

  /**
   * [ ... ]。中に \S \D \W があれば、JS の [ ] 1 つでは書けないので選択に組み直す:
   *   [X\S]  → (?:[X]|[^空白])      [^X\S] → (?:(?![X])(?=[空白])[\s\S])
   */
  const charClass = (): string => {
    i++;
    let negated = false;
    if (src[i] === "^") {
      negated = true;
      i++;
    }
    let pos = "";
    const negBodies: string[] = [];
    // 先頭の ] は文字
    if (src[i] === "]") {
      pos += "\\]";
      i++;
    }
    for (;;) {
      const c = src[i];
      if (c === undefined) throw new PyRegexError("unterminated character set");
      if (c === "]") {
        i++;
        break;
      }
      if (c === "\\") {
        const e = escape(true);
        if (e.startsWith(NEG)) negBodies.push(e.slice(NEG.length));
        else pos += e;
        continue;
      }
      pos += c === "[" || c === "{" || c === "}" || c === "(" || c === ")" || c === "|" || c === "/" ? `\\${c}` : c;
      i++;
    }
    if (negBodies.length === 0) return `[${negated ? "^" : ""}${pos}]`;
    if (!negated) return `(?:${[...(pos ? [`[${pos}]`] : []), ...negBodies.map((b) => `[^${b}]`)].join("|")})`;
    return `(?:${pos ? `(?![${pos}])` : ""}${negBodies.map((b) => `(?=[${b}])`).join("")}[\\s\\S])`;
  };

  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "\\") {
      out += escape(false);
      continue;
    }
    if (ch === "[") {
      out += charClass();
      continue;
    }
    if (ch === "(") {
      if (src[i + 1] !== "?") {
        stack.push({ ...f });
        out += "(";
        i++;
        continue;
      }
      const rest = src.slice(i);
      const simple = /^\(\?(?::|=|!|<=|<!)/.exec(rest);
      if (simple) {
        stack.push({ ...f });
        out += simple[0];
        i += simple[0].length;
        continue;
      }
      const named = /^\(\?P<([A-Za-z_][A-Za-z0-9_]*)>/.exec(rest);
      if (named) {
        stack.push({ ...f });
        out += `(?<${named[1]}>`;
        i += named[0].length;
        continue;
      }
      const ref = /^\(\?P=([A-Za-z_][A-Za-z0-9_]*)\)/.exec(rest);
      if (ref) {
        out += `\\k<${ref[1]}>`;
        i += ref[0].length;
        continue;
      }
      const comment = /^\(\?#[^)]*\)/.exec(rest);
      if (comment) {
        i += comment[0].length;
        continue;
      }
      const scoped = /^\(\?([ims]*)(?:-([ims]+))?:/.exec(rest);
      if (scoped && (scoped[1] || scoped[2])) {
        stack.push({ ...f });
        for (const c of scoped[1] ?? "") f[c as "i" | "m" | "s"] = true;
        for (const c of scoped[2] ?? "") f[c as "i" | "m" | "s"] = false;
        // JS に渡すのは i だけ (m / s は . ^ $ を書き換えて済ませる)
        const on = (scoped[1] ?? "").replace(/[ms]/g, "");
        const off = (scoped[2] ?? "").replace(/[ms]/g, "");
        out += on || off ? `(?${on}${off ? `-${off}` : ""}:` : "(?:";
        i += scoped[0].length;
        continue;
      }
      throw new PyRegexError(`unsupported group ${rest.slice(0, 4)}`);
    }
    if (ch === ")") {
      const prev = stack.pop();
      if (prev === undefined) throw new PyRegexError("unbalanced parenthesis");
      Object.assign(f, prev);
      out += ")";
      i++;
      continue;
    }
    if (ch === ".") {
      out += f.s ? "[\\s\\S]" : "[^\\n]";
      i++;
      continue;
    }
    if (ch === "^") {
      out += f.m ? "(?:(?<![\\s\\S])|(?<=\\n))" : "(?<![\\s\\S])";
      i++;
      continue;
    }
    if (ch === "$") {
      out += f.m ? "(?=\\n|(?![\\s\\S]))" : "(?=\\n?(?![\\s\\S]))";
      i++;
      continue;
    }
    if (ch === "{") {
      const q = /^\{(\d*)(,?)(\d*)\}/.exec(src.slice(i));
      if (q && (q[1] !== "" || (q[2] === "," && q[3] !== ""))) {
        out += `{${q[1] || (q[2] ? "0" : "")}${q[2]}${q[3]}}`;
        i += q[0].length;
        continue;
      }
      // 量指定子として読めない { は Python では文字
      out += "\\{";
      i++;
      continue;
    }
    if (ch === "}" || ch === "]") {
      out += `\\${ch}`;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  if (stack.length > 0) throw new PyRegexError("missing )");
  return { source: out, flags: globalI ? "i" : "" };
}

/** re.compile(src) 相当。g と u を付ける (finditer 用) */
export function pyCompile(src: string, flags = ""): RegExp {
  const t = translatePy(src, flags);
  return new RegExp(t.source, `gu${t.flags}`);
}

/** re.fullmatch(src, s) が当たるか */
export function pyFullmatch(src: string, s: string, flags = ""): boolean {
  const t = translatePy(src, flags);
  return new RegExp(`^(?:${t.source})(?![\\s\\S])`, `u${t.flags}`).test(s);
}

/** re.match(src, s) (先頭から) が当たるか */
export function pyMatch(src: string, s: string, flags = ""): boolean {
  const t = translatePy(src, flags);
  return new RegExp(`^(?:${t.source})`, `u${t.flags}`).test(s);
}
