// Bounds a silent renderer's acknowledgement, never the user's decision.
export const QUIT_ASK_TIMEOUT_MS = 3_000;
// Bounds will-quit teardown (Y.Doc settlement, dispatch stop, workspace close,
// and daemon shutdown) before the process exits.
export const WILL_QUIT_BUDGET_MS = 6_000;
// Covers the agent runners' kill grace. A run that is not marked stopped by
// then is marked interrupted at the next launch.
export const DISPATCH_STOP_LIMIT_MS = 3_000;

// Production quit keeps status 0 so downloaded updates can install.
export function resolveShutdownDeadlineExitCode(options: {
  desktopTest: string | undefined;
  isPackaged: boolean;
}): 0 | 1 {
  return options.desktopTest === "1" && !options.isPackaged ? 1 : 0;
}
