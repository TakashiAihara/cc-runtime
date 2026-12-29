// cc-runtime が自分自身を呼び直すときの argv の頭。
// detach した runner を「同じバイナリの別のサブコマンド」として起こすのに使う (shell 版は "$0" --run で自分を呼び直していた)。
//   compile 済み: process.execPath が cc-runtime 自身。Bun.main は埋め込みの仮想パス (/$bunfs/...) なので渡さない
//   ソースから (bun src/cli.ts): process.execPath は bun。script のパス (Bun.main) も渡さないと bun が何も走らせない

/** compile されたバイナリの中で走っているか */
export function isCompiled(): boolean {
  const main = Bun.main;
  return main.startsWith("/$bunfs/") || /^[A-Za-z]:[\\/]~BUN[\\/]/.test(main);
}

// Bun は execPath を最初に読んだ時に解決する。走っている間に install がバイナリを rename で入れ替えると、その後に初めて読んだ値は
// "<path> (deleted)" になって自分を起こせないので、読み込み時に読んでおく
const execPath = process.execPath;

/** cc-runtime を呼び直す argv の頭。続けて "hook", "<name>", ... を足す */
export function selfCommand(): string[] {
  return isCompiled() ? [execPath] : [execPath, Bun.main];
}
