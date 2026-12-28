import { APP_VIEWS_PER_WINDOW } from "../ipc/contracts/appViews";

// What this computer can afford, decided once per window in main and handed
// to the preload. "lite" trims looping motion and costly paint effects; it
// drops no content.
export type RenderTier = "full" | "lite";
export type MachineProfile = { renderTier: RenderTier; keptAppViews: number };

const GIB = 1024 ** 3;
const RENDER_TIER_ARGUMENT = "--dohc-render-tier=";
const KEPT_APP_VIEWS_ARGUMENT = "--dohc-kept-app-views=";

export function machineProfileFor(input: {
  // DOHC_RENDER_TIER: "lite" or "full" decides; anything else measures.
  requestedTier: string | undefined;
  // app.getGPUFeatureStatus().gpu_compositing
  gpuCompositing: string | undefined;
  cpuCount: number;
  totalMemoryBytes: number;
}): MachineProfile {
  // Anything but "enabled…" composites in software or not at all:
  // "disabled_software", "unavailable_software", "unavailable_off".
  const measuredLite =
    (input.gpuCompositing !== undefined && !input.gpuCompositing.startsWith("enabled")) ||
    input.cpuCount <= 2 ||
    input.totalMemoryBytes <= 4 * GIB;
  const renderTier =
    input.requestedTier === "lite" || input.requestedTier === "full"
      ? input.requestedTier
      : measuredLite
        ? "lite"
        : "full";
  // Each kept app is a whole renderer process. A small machine keeps fewer
  // shown apps loaded; the app on screen is never the one let go.
  const keptAppViews =
    input.totalMemoryBytes <= 4 * GIB
      ? 2
      : input.totalMemoryBytes <= 8 * GIB
        ? 4
        : APP_VIEWS_PER_WINDOW;
  return { renderTier, keptAppViews };
}

export function machineProfilePreloadArguments(profile: MachineProfile): string[] {
  return [
    `${RENDER_TIER_ARGUMENT}${profile.renderTier}`,
    `${KEPT_APP_VIEWS_ARGUMENT}${profile.keptAppViews}`,
  ];
}

export function machineProfileFromArgv(argv: readonly string[]): MachineProfile {
  const kept = Number(
    argv
      .find((argument) => argument.startsWith(KEPT_APP_VIEWS_ARGUMENT))
      ?.slice(KEPT_APP_VIEWS_ARGUMENT.length),
  );
  return {
    renderTier: argv.includes(`${RENDER_TIER_ARGUMENT}lite`) ? "lite" : "full",
    keptAppViews:
      Number.isInteger(kept) && kept >= 1 && kept <= APP_VIEWS_PER_WINDOW
        ? kept
        : APP_VIEWS_PER_WINDOW,
  };
}
