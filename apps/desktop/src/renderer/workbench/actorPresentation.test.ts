import { afterEach, expect, it, vi } from "vitest";
import {
  ownPresentation,
  presentationClasses,
  setOwnPresentation,
  bindOwnPresentation,
  bindAgentColorUpdates,
  clearAgentColorOverrides,
} from "./actorPresentation";
import { setChosenColors } from "./chosenColors";
import { DEFAULT_USER_SETTINGS } from "../../settings/userSettings";
afterEach(() => {
  clearAgentColorOverrides();
  setChosenColors(DEFAULT_USER_SETTINGS);
  setOwnPresentation(undefined);
});

it("loads the own hue before a workspace opens and retires stale account reads", async () => {
  const { deferred } = await import("../../testing/deferred");
  const stale = deferred<import("../../ipc/bridgeContract").CloudStatusResult>();
  const cloudStatus = vi
    .fn()
    .mockReturnValueOnce(stale.promise)
    .mockResolvedValue({
      connected: true,
      ownPresentation: { group: "own", hue: "rose", self: true },
    });
  let sessionChanged: Parameters<
    import("../../ipc/bridgeContract").DohcDesktopBridge["onCloudSessionChanged"]
  >[0];
  const unsubscribe = vi.fn();
  const stop = bindOwnPresentation({
    cloudStatus,
    onCloudSessionChanged: (listener) => {
      sessionChanged = listener;
      return unsubscribe;
    },
  });
  sessionChanged!({ sessionKey: null, phase: "changing", settled: false });
  expect(ownPresentation.hue).toBeNull();
  expect(cloudStatus).toHaveBeenCalledTimes(1);
  sessionChanged!({ sessionKey: "session", phase: "ready", settled: true });
  await vi.waitFor(() => expect(ownPresentation.hue).toBe("rose"));
  stale.resolve({
    connected: false,
    settled: true,
    ownPresentation: { group: "own", hue: "teal", self: true },
  });
  await stale.promise;
  expect(ownPresentation.hue).toBe("rose");
  stop();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it("keeps the new workspace's event when the previous workspace's passive cleanup runs", () => {
  let workspaceId = "before";
  let changed: Parameters<
    import("../../ipc/bridgeContract").DohcDesktopBridge["onAgentColorChanged"]
  >[0] = () => undefined;
  const stop = bindAgentColorUpdates(
    {
      onAgentColorChanged: (listener) => {
        changed = listener;
        return () => undefined;
      },
    },
    () => workspaceId,
  );
  changed({ workspaceId: "before", group: "old-agent", hue: "rose" });
  workspaceId = "after";
  changed({ workspaceId: "after", group: "new-agent", hue: "blue" });
  clearAgentColorOverrides("before");
  expect(presentationClasses({ group: "new-agent", hue: null, self: false }, "agent")).toContain(
    "text-hue-blue",
  );
  expect(presentationClasses({ group: "old-agent", hue: null, self: false }, "agent")).toContain(
    "text-agent",
  );
  stop();
});
