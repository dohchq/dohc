// @vitest-environment jsdom
import { cleanup, configure, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SitePackageInfo } from "../../ipc/bridgeContract";
import { pinnedAppInitial, usePinnedApps } from "./pinnedApps";

configure({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 20_000 });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("pinned apps", () => {
  const site = (root: string, title: string) => ({ root, title }) as SitePackageInfo;

  it("names each pin by its app's title, and marks a folder that holds no app", async () => {
    const getSitePackage = vi.fn(async ({ path }: { path: string }) =>
      path === "apps/trip"
        ? site("apps/trip", "Trip planner")
        : path === "apps/nested/inner"
          ? site("apps", "Outer")
          : null,
    );
    vi.stubGlobal("dohcDesktop", { getSitePackage });
    const roots = ["apps/trip", "apps/nested/inner", "gone"];
    const { result } = renderHook(() => usePinnedApps("ws-a", roots));
    expect(result.current.map((app) => app.label)).toEqual(["trip", "inner", "gone"]);
    await waitFor(() => expect(result.current[0]!.label).toBe("Trip planner"));
    expect(result.current).toEqual([
      { root: "apps/trip", label: "Trip planner", missing: false },
      { root: "apps/nested/inner", label: "inner", missing: true },
      { root: "gone", label: "gone", missing: true },
    ]);
    expect(getSitePackage).toHaveBeenCalledTimes(3);
  });

  it("answers the same list while the pins and titles stay the same", async () => {
    vi.stubGlobal("dohcDesktop", {
      getSitePackage: vi.fn(async () => site("apps/trip", "Trip planner")),
    });
    const { result, rerender } = renderHook(({ roots }) => usePinnedApps("ws-a", roots), {
      initialProps: { roots: ["apps/trip"] },
    });
    await waitFor(() => expect(result.current[0]!.label).toBe("Trip planner"));
    const first = result.current;
    // A new array with the same pins, as every settings change hands over.
    rerender({ roots: ["apps/trip"] });
    expect(result.current).toBe(first);
    rerender({ roots: ["apps/trip", "report"] });
    expect(result.current).not.toBe(first);
  });

  it("follows a rename in the Apps list without reading the app again", async () => {
    const getSitePackage = vi.fn(async () => site("apps/trip", "Trip planner"));
    vi.stubGlobal("dohcDesktop", { getSitePackage });
    const roots = ["apps/trip"];
    const { result, rerender } = renderHook(({ titles }) => usePinnedApps("ws-a", roots, titles), {
      initialProps: { titles: new Map<string, string>() },
    });
    await waitFor(() => expect(result.current[0]!.label).toBe("Trip planner"));
    rerender({ titles: new Map([["apps/trip", "Trip: Q3 ✈️"]]) });
    expect(result.current[0]!.label).toBe("Trip: Q3 ✈️");
    expect(getSitePackage).toHaveBeenCalledTimes(1);
  });

  it("never names an app at the workspace root by a dot", () => {
    vi.stubGlobal("dohcDesktop", { getSitePackage: vi.fn(() => new Promise(() => undefined)) });
    const { result } = renderHook(() => usePinnedApps("ws-a", ["."]));
    expect(result.current[0]!.label).toBe("App");
  });

  it("marks each app with the first letter of its name", () => {
    expect(pinnedAppInitial("trip planner")).toBe("T");
    expect(pinnedAppInitial("  élan")).toBe("É");
    expect(pinnedAppInitial("")).toBe("A");
  });
});
