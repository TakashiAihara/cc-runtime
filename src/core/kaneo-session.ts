// `kaneo session attach` が書くローカル記録 (<config>/kaneo/sessions/<sid>.json) を読む。主体に依らない。
// 置き場の解決は kaneo session 本体と同じ: primary の kaneo/sessions に無いときだけ、旧名の kn/sessions を読む。
// config の dir (XDG_CONFIG_HOME を見るか ~/.config 決め打ちか) は呼び手が決める。Devin の hook herdr は XDG_CONFIG_HOME を見る
// (書き込み側の kaneo session に合わせる)。Claude Code の statusline は ~/.config 決め打ちの shell 版の読み方 (jq の @tsv) を
// 写したまま自前で読んでいて、まだこれを使っていない (XDG_CONFIG_HOME を設定した環境では claude と devin で task の表示がずれうる)。
import { readFileSync } from "node:fs";
import { join } from "node:path";

export type KaneoRecord =
  /** どちらの置き場にも無い */
  | { readonly status: "missing" }
  /** あるのに読めない・JSON でない (そこで終わり。旧配置には落ちない) */
  | { readonly status: "broken" }
  | { readonly status: "ok"; readonly data: unknown };

/** sid の記録を引く。sid は呼び手が名前に使ってよい形か確かめてから渡す */
export function readKaneoRecord(configDir: string, sid: string): KaneoRecord {
  for (const sub of ["kaneo", "kn"]) {
    let text: string;
    try {
      text = readFileSync(join(configDir, sub, "sessions", `${sid}.json`), "utf8");
    } catch (e) {
      // 無いときだけ旧配置へ (kaneo session と同じ)
      if ((e as { code?: unknown }).code === "ENOENT") continue;
      return { status: "broken" };
    }
    try {
      return { status: "ok", data: JSON.parse(text) as unknown };
    } catch {
      return { status: "broken" };
    }
  }
  return { status: "missing" };
}
