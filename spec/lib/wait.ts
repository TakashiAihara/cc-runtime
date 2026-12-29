// 待ち合わせの道具。固定の sleep の代わりに、条件が立つまで期限つきで見る。
// proc-helpers / collect-helpers / repo-helpers の waitFor はここを呼ぶ (既定の期限だけがそれぞれ違う)。

/** pred が真になるまで intervalMs ごとに見る。timeoutMs 以内に真になれば true */
export async function waitFor(pred: () => boolean, timeoutMs = 3000, intervalMs = 50): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if (pred()) return true;
    if (performance.now() >= deadline) return false;
    await Bun.sleep(intervalMs);
  }
}
