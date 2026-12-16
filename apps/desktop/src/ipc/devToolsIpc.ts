// Dev-only desktop shortcuts and settings. Double-gated like the test bridge:
// DOHC_DEV_TOOLS=1 and an unpackaged build. A packaged app launched with
// the env var set must never grow this surface.
export function devToolsEnabled(
  env: NodeJS.ProcessEnv,
  app: { readonly isPackaged: boolean },
): boolean {
  return env.DOHC_DEV_TOOLS === "1" && !app.isPackaged;
}

// Main's decision reaches the preload as a process argument. The preload
// never reads the env var: a packaged app with it set gets no dev tools.
const DEV_TOOLS_ARGUMENT = "--dohc-dev-tools";

export function devToolsPreloadArguments(enabled: boolean): string[] {
  return enabled ? [DEV_TOOLS_ARGUMENT] : [];
}

export function devToolsGranted(argv: readonly string[]): boolean {
  return argv.includes(DEV_TOOLS_ARGUMENT);
}
