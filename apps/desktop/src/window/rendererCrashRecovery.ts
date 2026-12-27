// Renderer-crash recovery (render-process-gone). Without a handler, a crashed
// renderer (OOM, GPU/native fault) leaves the window permanently blank — the
// BrowserWindow survives but nothing repaints and every click lands on a dead
// page. Recovery: reload the window so the app comes back on its own, with a
// small crash-loop guard so a renderer that dies immediately on every load
// doesn't spin reload-crash-reload forever.

export const CRASH_LOOP_WINDOW_MS = 30_000;
export const CRASH_LOOP_MAX_RELOADS = 3;

// Pure policy, unit-tested: given the timestamps of recent crashes (newest
// appended) decide whether reloading is still sane. Returns the pruned
// timestamp list alongside the decision so callers keep bounded state.
export function crashLoopPolicy(
  recentCrashesMs: readonly number[],
  nowMs: number,
): { reload: boolean; recentCrashesMs: number[] } {
  const pruned = recentCrashesMs.filter((at) => nowMs - at < CRASH_LOOP_WINDOW_MS);
  pruned.push(nowMs);
  return { reload: pruned.length <= CRASH_LOOP_MAX_RELOADS, recentCrashesMs: pruned };
}

// The minimal surface this needs from Electron — injectable for tests.
type RecoverableWebContents = {
  on(
    event: "render-process-gone",
    listener: (event: unknown, details: { reason: string; exitCode: number }) => void,
  ): unknown;
  reload(): void;
  isDestroyed(): boolean;
};

export function installRendererCrashRecovery(
  webContents: RecoverableWebContents,
  now: () => number = Date.now,
  beforeReload?: () => void | Promise<void>,
  // Runs when the guard stops reloading, so main can offer an update that
  // may fix a renderer that crashes on every load.
  afterCrashLoop?: () => void,
): void {
  let recentCrashesMs: number[] = [];
  webContents.on("render-process-gone", (_event, details) => {
    // An intentional teardown is clean. A killed renderer leaves a blank window.
    if (details.reason === "clean-exit") return;
    const decision = crashLoopPolicy(recentCrashesMs, now());
    recentCrashesMs = decision.recentCrashesMs;
    console.error(
      `[desktop] renderer process gone (reason: ${details.reason}, exitCode: ${details.exitCode}) — ${
        decision.reload
          ? "reloading the window"
          : "crash loop detected, leaving the window for manual reload"
      }`,
    );
    if (webContents.isDestroyed()) return;
    const reloadIfAllowed = () => {
      if (webContents.isDestroyed()) return;
      if (decision.reload) webContents.reload();
      else afterCrashLoop?.();
    };
    if (!beforeReload) {
      reloadIfAllowed();
      return;
    }
    // Main-owned resources outlive a renderer process. Close them before the
    // replacement renderer mounts so it cannot collide with stale Y.Doc
    // reservations or orphaned preview processes. Cleanup failure must still
    // recover the visible window; it is logged and reload proceeds.
    void Promise.resolve()
      .then(beforeReload)
      .catch((error) => {
        console.error("[desktop] renderer crash cleanup failed:", error);
      })
      .then(reloadIfAllowed);
  });
}
