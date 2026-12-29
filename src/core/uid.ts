// 自分の uid。/tmp の置き場の名前 (claude-<uid> / claude-cpu-sample-<uid>) に入れる。
// getuid の無い環境で 0 を埋めると、root の置き場を黙って指して他人のファイルに触りうる。
// なので値が取れなければ undefined を返し、呼ぶ側は uid に依る処理を飛ばす (当て推量をしない)。
// 対象の Linux / macOS では常に取れるので、普段の振る舞いは変わらない

/** 自分の uid。取れない環境では undefined */
export function currentUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}
