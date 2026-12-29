// Claude Code が hook に渡す JSON。壊れていても落ちず、読めた分だけ返す。

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** JSON として読めなければ undefined */
export function parseJson(text: string): Json | undefined {
  if (text.trim() === "") return undefined;
  try {
    return JSON.parse(text) as Json;
  } catch {
    return undefined;
  }
}

/** object の文字列の項目。無い・null・空文字・文字列以外は undefined (jq の `.x // empty` に合わせる) */
export function str(obj: Json | undefined, key: string): string | undefined {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return undefined;
  const v = obj[key];
  if (typeof v === "string") return v === "" ? undefined : v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return undefined;
}
