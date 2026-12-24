// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { useOpenVersion } from "./useOpenVersion";

const versions = [
  { id: "main", name: "Main", kind: "main" },
  { id: "draft", name: "Cheaper trip", kind: "named" },
];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function open() {
  const steps: string[] = [];
  let activeVersionId = "draft";
  const save = vi.fn(async () => {
    steps.push("save");
    return () => void steps.push("release");
  });
  const switchWorkspaceVersion = vi.fn(async ({ versionId }: { versionId: string }) => {
    steps.push("switch");
    activeVersionId = versionId;
  });
  vi.stubGlobal("dohcDesktop", {
    listWorkspaceVersions: async () => ({ versions, activeVersionId }),
    switchWorkspaceVersion,
  });
  const reportError = vi.fn();
  const changed = vi.fn(() => void steps.push("reopen"));
  const view = renderHook(
    ({ versionEpoch }: { versionEpoch: number }) =>
      useOpenVersion({
        workspaceId: "home",
        ready: true,
        versionEpoch,
        beginLineageOperation: save,
        onWorkspaceStateChanged: changed,
        reportError,
      }),
    {
      initialProps: { versionEpoch: 0 },
      wrapper: ({ children }: PropsWithChildren) => (
        <WorkspaceSessionProvider workspaceId="home">{children}</WorkspaceSessionProvider>
      ),
    },
  );
  const back = async () => {
    await waitFor(() => expect(view.result.current?.name).toBe("Cheaper trip"));
    await act(async () => view.result.current!.backToMain());
    await waitFor(() => expect(view.result.current?.switching).toBe(false));
  };
  return { ...view, steps, save, switchWorkspaceVersion, reportError, back };
}

it("names the open version, saves before it goes back to Main, then names none", async () => {
  const { result, rerender, steps, switchWorkspaceVersion, back } = open();
  await back();
  expect(steps).toEqual(["save", "switch", "reopen", "release"]);
  expect(switchWorkspaceVersion).toHaveBeenCalledWith({ workspaceId: "home", versionId: "main" });
  rerender({ versionEpoch: 1 });
  await waitFor(() => expect(result.current).toBeNull());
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
