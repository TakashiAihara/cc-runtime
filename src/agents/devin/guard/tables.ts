// guard の表 (Python 版の LAUNCHERS / SUBCOMMAND_TOOLS / WRITERS などを移したもの。LAUNCHERS の zsh の 4 語だけは Python 版に無い)。
// 名前で引くので Set / Map にする (JS の object だと "constructor" のような名前が prototype から当たる)。

/**
 * 予約語・shell の組み込み・コマンドを起動する道具。中で何を動かすか guard から見えないので止める。
 * `repeat` / `noglob` / `nocorrect` / `-` は zsh の予約語と precommand modifier
 */
export const LAUNCHERS: ReadonlySet<string> = new Set([
  "if", "then", "elif", "else", "fi", "for", "while", "until", "do", "done", "case", "esac",
  "select", "function", "coproc", "time", "!", "[[", "}", "trap",
  "repeat", "noglob", "nocorrect", "-",
  "eval", "exec", "source", ".", "builtin", "command", "env", "timeout",
  "xargs", "parallel", "watch", "setsid", "nohup", "nice", "ionice", "taskset", "chrt", "stdbuf",
  "flock", "unshare", "nsenter", "chroot", "bwrap", "pkexec", "runuser", "setpriv",
  "systemd-run", "at", "batch", "script", "expect", "corepack",
]);

/** subcommand の前に置いてよい option: 道具 → [flag, 値を取る option] */
export const SUBCOMMAND_TOOLS: ReadonlyMap<string, readonly [ReadonlySet<string>, ReadonlySet<string>]> = new Map([
  ["npm", [new Set(["-g", "--global", "-s", "--silent", "--ignore-scripts"]), new Set(["--prefix", "--workspace", "-w", "--loglevel"])]],
  ["pnpm", [new Set(["-r", "--recursive", "-s", "--silent", "-w", "--workspace-root"]), new Set(["-C", "--dir", "--filter", "-F"])]],
  ["yarn", [new Set(["-s", "--silent"]), new Set(["--cwd"])]],
  ["bun", [new Set(["--silent"]), new Set(["--cwd"])]],
  ["cargo", [new Set(["-q", "--quiet", "-v", "--verbose", "--offline", "--locked", "--frozen"]), new Set(["-C", "-Z"])]],
]);

/** 引数のパスに書く道具 (Write の deny で見る) */
export const WRITERS: ReadonlySet<string> = new Set([
  "tee", "cp", "mv", "install", "ln", "rm", "rmdir", "truncate", "touch", "chmod", "chown",
  "chgrp", "dd", "sed", "mkdir", "unlink", "shred", "patch", "perl", "ruby", "awk", "gawk",
  "curl", "wget", "tar", "unzip", "rsync", "ed", "ex", "sort",
]);

/** 名指しのパスを作るだけの道具。オペランドの下にある deny のパスには触らない */
export const CREATORS: ReadonlySet<string> = new Set(["mkdir", "touch"]);

export const READ_TOOLS: ReadonlySet<string> = new Set(["read", "grep", "glob", "notebook_read"]);
export const WRITE_TOOLS: ReadonlySet<string> = new Set(["write", "edit", "apply_patch", "notebook_edit"]);
export const PATH_KEYS = ["file_path", "path", "notebook_path"] as const;
export const SHELLS: ReadonlySet<string> = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish", "csh", "tcsh"]);

/** find の、ファイルに手を下す (guard が数えられない) 動作 */
export const FIND_ACTIONS: ReadonlySet<string> = new Set([
  "-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls",
]);
