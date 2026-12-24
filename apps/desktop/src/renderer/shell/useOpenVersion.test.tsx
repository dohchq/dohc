// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { useActiveVersion, useBackToMain, type ActiveVersion } from "./useOpenVersion";

const versions = [
  { id: "main", name: "Main", kind: "main" },
  { id: "draft", name: "Cheaper trip", kind: "named" },
];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function open(home: ActiveVersion | null = null) {
  const steps: string[] = [];
  let activeVersionId = "draft";
  const save = vi.fn(async () => {
    steps.push("save");
    return () => void steps.push("release");
  });
  const switchWorkspaceVersion = vi.fn(async ({ versionId }: { versionId: string }) => {
    steps.push("switch");
    activeVersionId = versionId;
    return { activeVersionId, changedFileCount: 1 };
  });
  const listWorkspaceVersions = vi.fn(async () => ({ versions, activeVersionId }));
  vi.stubGlobal("dohcDesktop", { listWorkspaceVersions, switchWorkspaceVersion });
  const reportError = vi.fn();
  const onMoved = vi.fn();
  const view = renderHook(
    ({ versionEpoch }: { versionEpoch: number }) => {
      const { version, changedTo } = useActiveVersion({
        workspaceId: "home",
        ready: true,
        versionEpoch,
        home,
        onMoved,
      });
      const back = useBackToMain({
        workspaceId: "home",
        beginLineageOperation: save,
        onWorkspaceStateChanged: (id) => {
          steps.push("reopen");
          if (id) changedTo(id);
        },
        reportError,
      });
      return { version, changedTo, ...back };
    },
    {
      initialProps: { versionEpoch: 0 },
      wrapper: ({ children }: PropsWithChildren) => (
        <WorkspaceSessionProvider workspaceId="home">{children}</WorkspaceSessionProvider>
      ),
    },
  );
  const named = (name: string) =>
    waitFor(() => expect(view.result.current.version?.name).toBe(name));
  const back = async () => {
    await named("Cheaper trip");
    await act(async () => view.result.current.backToMain());
    await waitFor(() => expect(view.result.current.switching).toBe(false));
  };
  return {
    ...view,
    steps,
    save,
    listWorkspaceVersions,
    switchWorkspaceVersion,
    reportError,
    onMoved,
    named,
    back,
  };
}

it("names the open version, saves before it goes back to Main, then says it is on Main", async () => {
  const { result, steps, switchWorkspaceVersion, back } = open();
  await back();
  expect(steps).toEqual(["save", "switch", "reopen", "release"]);
  expect(switchWorkspaceVersion).toHaveBeenCalledWith({ workspaceId: "home", versionId: "main" });
  expect(result.current.version?.id).toBe("main");
});

it("drops the last version's name at once, and asks again until it can read the new one", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const { result, rerender, listWorkspaceVersions, named } = open();
    await named("Cheaper trip");
    listWorkspaceVersions.mockRejectedValueOnce(new Error("The workspace engine is not running."));
    act(() => result.current.changedTo("later"));
    rerender({ versionEpoch: 1 });
    expect(result.current.version).toEqual({ id: "later" });
    await waitFor(() => expect(listWorkspaceVersions).toHaveBeenCalledTimes(2));
    expect(result.current.version).toEqual({ id: "later" });
    listWorkspaceVersions.mockResolvedValue({
      versions: [...versions, { id: "later", name: "Later trip", kind: "named" }],
      activeVersionId: "later",
    });
    await act(async () => void (await vi.advanceTimersByTimeAsync(2_000)));
    await named("Later trip");
  } finally {
    vi.useRealTimers();
  }
});

it("stays in the version and says why when an edit cannot be saved", async () => {
  const { steps, save, switchWorkspaceVersion, reportError, back } = open();
  const error = new Error("Open edits could not be saved before changing versions.");
  save.mockRejectedValue(error);
  await back();
  expect(switchWorkspaceVersion).not.toHaveBeenCalled();
  expect(steps).toEqual([]);
  expect(reportError).toHaveBeenCalledWith(error.message, error);
});

it("reopens documents and lets go of the edits when the switch fails", async () => {
  const { steps, switchWorkspaceVersion, reportError, back } = open();
  switchWorkspaceVersion.mockRejectedValue(new Error("Plan.md is in use."));
  await back();
  expect(steps).toEqual(["save", "reopen", "release"]);
  expect(reportError).toHaveBeenCalledOnce();
});

it("knows the version the canvases were read in at once, and says so when another one is open", async () => {
  const same = open({ id: "draft", name: "Cheaper trip" });
  expect(same.result.current.version).toEqual({ id: "draft", name: "Cheaper trip" });
  await waitFor(() => expect(same.listWorkspaceVersions).toHaveBeenCalled());
  await act(async () => undefined);
  expect(same.onMoved).not.toHaveBeenCalled();
  cleanup();
  // It changed while this window was still opening, so nobody asked it.
  const moved = open({ id: "main", name: "Main" });
  expect(moved.result.current.version?.id).toBe("main");
  await waitFor(() => expect(moved.onMoved).toHaveBeenCalledExactlyOnceWith("draft"));
  expect(moved.result.current.version?.name).toBe("Cheaper trip");
});
