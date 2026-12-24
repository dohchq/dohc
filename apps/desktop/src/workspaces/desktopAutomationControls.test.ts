import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createDesktopAutomationControls } from "./desktopAutomationControls";
import type { RegistryEntry } from "./registryStore";
import type { WorkspaceAuthorityOperation } from "./workspaceAuthorityOwner";
import type { ShareViewFiles } from "./shareViewFiles";
import type { EngineWorkspaceSessions } from "@dohc/workspace-engine-client/daemon";

const text = "version: 1\nautomations: []\n",
  hash = createHash("sha256").update(text).digest("hex");

it("keeps pending saves pending after a downgrade and never pushes from a read", async () => {
  const workspace = {
    workspaceId: "w",
    rootPath: "/projection",
    attachmentId: Symbol(),
    shareView: {
      shareId: "s",
      ended: false,
      grantedSelector: {
        paths: ["Tasks"],
        versionId: null,
        access: "edit" as "edit" | "view" | "comment",
      },
    },
  };
  const operation = {
    workspace,
    state: {},
    assertCurrent: () => undefined,
  } as unknown as WorkspaceAuthorityOperation<RegistryEntry, Record<string, never>>;
  const edited = vi.fn();
  const controls = createDesktopAutomationControls({
    operation,
    files: {
      read: async () => ({ kind: "text", text, contentHash: hash, truncated: false }),
    } as unknown as ShareViewFiles,
    sessions: () =>
      ({
        run: async () => ({ contentHash: hash, state: "pending" }),
      }) as unknown as EngineWorkspaceSessions,
    canSwitch: async () => true,
    edited,
  });
  await expect(controls.list("Tasks")).resolves.toMatchObject({ sync: "pending", canSwitch: true });
  for (const access of ["view", "comment"] as const) {
    workspace.shareView.grantedSelector.access = access;
    await expect(controls.list("Tasks")).resolves.toMatchObject({
      sync: "pending",
      canSwitch: false,
    });
  }
  workspace.shareView.ended = true;
  await expect(controls.list("Tasks")).resolves.toMatchObject({
    sync: "pending",
    canSwitch: false,
  });
  expect(edited).not.toHaveBeenCalled();
});
