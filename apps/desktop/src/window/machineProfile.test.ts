import { expect, it } from "vitest";
import { APP_VIEWS_PER_WINDOW } from "../ipc/bridgeContract";
import {
  machineProfileFor,
  machineProfileFromArgv,
  machineProfilePreloadArguments,
} from "./machineProfile";

const GIB = 1024 ** 3;
const capable = {
  requestedTier: undefined,
  gpuCompositing: "enabled",
  cpuCount: 8,
  totalMemoryBytes: 16 * GIB,
};

it("renders full on a capable computer and lite on a small or GPU-less one", () => {
  expect(machineProfileFor(capable).renderTier).toBe("full");
  for (const gpuCompositing of ["disabled_software", "unavailable_software", "unavailable_off"])
    expect(machineProfileFor({ ...capable, gpuCompositing }).renderTier).toBe("lite");
  expect(machineProfileFor({ ...capable, cpuCount: 2 }).renderTier).toBe("lite");
  expect(machineProfileFor({ ...capable, totalMemoryBytes: 4 * GIB }).renderTier).toBe("lite");
  expect(machineProfileFor({ ...capable, gpuCompositing: undefined }).renderTier).toBe("full");
});

it("follows DOHC_RENDER_TIER over the measurement", () => {
  expect(machineProfileFor({ ...capable, requestedTier: "lite" }).renderTier).toBe("lite");
  expect(machineProfileFor({ ...capable, cpuCount: 1, requestedTier: "full" }).renderTier).toBe(
    "full",
  );
  expect(machineProfileFor({ ...capable, requestedTier: "fast" }).renderTier).toBe("full");
});

it("keeps fewer apps loaded on a computer with less memory", () => {
  const kept = (gib: number) =>
    machineProfileFor({ ...capable, totalMemoryBytes: gib * GIB }).keptAppViews;
  expect([kept(4), kept(8), kept(16)]).toEqual([2, 4, APP_VIEWS_PER_WINDOW]);
});

it("reaches the preload unchanged, and an absent or odd argument reads as full", () => {
  const profile = { renderTier: "lite" as const, keptAppViews: 2 };
  expect(machineProfileFromArgv(["electron", ...machineProfilePreloadArguments(profile)])).toEqual(
    profile,
  );
  expect(machineProfileFromArgv(["electron"])).toEqual({
    renderTier: "full",
    keptAppViews: APP_VIEWS_PER_WINDOW,
  });
  expect(machineProfileFromArgv(["--dohc-kept-app-views=99"]).keptAppViews).toBe(
    APP_VIEWS_PER_WINDOW,
  );
});
