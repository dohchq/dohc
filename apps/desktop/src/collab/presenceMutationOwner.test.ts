import { describe, expect, it, vi } from "vitest";
import { PresenceMutationOwner } from "./presenceMutationOwner";
import {
  RendererWorkspaceOpenSupersededError,
  RendererWorkspaceSessionOwner,
} from "../window/rendererWorkspaceSessionOwner";

import { deferred } from "../testing/deferred";
function sender(id: number) {
  const listeners: Array<() => void> = [];
  const value = {
    id,
    isDestroyed: () => false,
    once(_event: "destroyed", listener: () => void) {
      listeners.push(listener);
      return value;
    },
  };
  return value;
}

type TestSender = ReturnType<typeof sender>;
const attachments = new Map<string, symbol>();
function physical(workspaceId: string) {
  let attachmentId = attachments.get(workspaceId);
  if (!attachmentId) {
    attachmentId = Symbol(workspaceId);
    attachments.set(workspaceId, attachmentId);
  }
  return { workspaceId, attachmentId };
}
const OLD_INCARNATION = "123e4567-e89b-42d3-a456-426614174001";
const NEW_INCARNATION = "123e4567-e89b-42d3-a456-426614174002";

function sessionOwner(presence: PresenceMutationOwner<TestSender>) {
  return new RendererWorkspaceSessionOwner<TestSender>({
    retirement: {
      retireSender: (session) => ({
        requiredForAdmission: Promise.resolve(),
        detachedFromAdmission: presence.retireSender(session),
      }),
      retireWorkspace: async () => undefined,
    },
  });
}

describe("PresenceMutationOwner", () => {
  it("binds a held share leave to the retired session before reload admission", async () => {
    const presence = new PresenceMutationOwner<TestSender>();
    const sessions = sessionOwner(presence);
    const webContents = sender(7);
    const first = await sessions.open(webContents, physical("workspace-a"), "document-1");
    const publishDrain = deferred();
    const leaveDrain = deferred();
    const oldLeave = vi.fn(async () => {
      await leaveDrain.promise;
    });
    const changedSourceLeave = vi.fn(async () => undefined);
    let source = { leave: oldLeave };
    const exactPublish = vi.fn(async () => {
      await publishDrain.promise;
      return "old-snapshot";
    });
    const oldResult = presence.publish(first, "workspace-a/share-1/topic/me", OLD_INCARNATION, {
      resolve: async () => {
        const exactSource = source;
        return {
          publish: exactPublish,
          leave: () => exactSource.leave(),
        };
      },
    });
    await vi.waitFor(() => expect(exactPublish).toHaveBeenCalledOnce());
    source = { leave: changedSourceLeave };

    const reload = sessions.retireForReload(webContents, "document-1");
    const staleOpen = sessions
      .open(webContents, physical("workspace-a"), "document-1")
      .catch((error: unknown) => error);
    const replacementOpen = sessions.open(webContents, physical("workspace-a"), "document-2");
    publishDrain.resolve();
    await expect(oldResult).resolves.toBeUndefined();
    await vi.waitFor(() => expect(oldLeave).toHaveBeenCalledOnce());
    expect(changedSourceLeave).not.toHaveBeenCalled();
    expect(await staleOpen).toBeInstanceOf(RendererWorkspaceOpenSupersededError);

    leaveDrain.resolve();
    await reload;
    const replacement = await replacementOpen;
    const successorLeave = vi.fn(async () => undefined);
    await expect(
      presence.publish(replacement, "workspace-a/share-1/topic/me", NEW_INCARNATION, {
        resolve: async () => ({
          publish: async () => "new-snapshot",
          leave: successorLeave,
        }),
      }),
    ).resolves.toBe("new-snapshot");

    await expect(
      presence.leave(
        first,
        "workspace-a/share-1/topic/me",
        OLD_INCARNATION,
        async () => successorLeave,
      ),
    ).resolves.toBe(false);
    expect(successorLeave).not.toHaveBeenCalled();
  });
});
