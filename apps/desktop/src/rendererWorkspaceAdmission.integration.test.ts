import { describe, expect, it, vi } from "vitest";
import { workspaceSearchHandlers } from "./ipc/workspaceSearchIpc";
import { createEngineYDocSessionIpc } from "./workspaces/engineYDocSessionIpc";
import { PresenceMutationOwner } from "./collab/presenceMutationOwner";
import { RendererWorkspaceSessionOwner } from "./window/rendererWorkspaceSessionOwner";

import { deferred } from "./testing/deferred";
function sender(id: number) {
  const destroyedListeners: Array<() => void> = [];
  return {
    id,
    isDestroyed: () => false,
    send: vi.fn(),
    once(event: "destroyed", listener: () => void) {
      expect(event).toBe("destroyed");
      destroyedListeners.push(listener);
      return this;
    },
  };
}

const attachments = new Map<string, symbol>();
function physical(workspaceId: string) {
  let attachmentId = attachments.get(workspaceId);
  if (!attachmentId) {
    attachmentId = Symbol(workspaceId);
    attachments.set(workspaceId, attachmentId);
  }
  return { workspaceId, attachmentId };
}

describe("renderer reload admission", () => {
  it("denies fresh work and displaced search and presence cancels", async () => {
    const senderDrain = deferred();
    const workspaceDrain = deferred();
    const sessions = new RendererWorkspaceSessionOwner<ReturnType<typeof sender>>({
      retirement: {
        retireSender: () => ({
          requiredForAdmission: senderDrain.promise,
          detachedFromAdmission: Promise.resolve(),
        }),
        retireWorkspace: () => workspaceDrain.promise,
      },
    });
    const renderer = sender(7);
    const workspace = {
      ...physical("workspace-1"),
      rootPath: "C:/workspace-1",
    };
    await sessions.open(renderer, workspace, "document-1");

    const openYDocSession = vi.fn();
    const yDoc = createEngineYDocSessionIpc({
      localPersonId: () => "person-local",
      sessionFor: (requestSender) => sessions.current(requestSender as typeof renderer),
      authorities: { isCurrentAttachment: () => true },
      acquireWorkspace: () => ({
        workspace,
        assertCurrent: () => undefined,
        release: () => undefined,
      }),
      captureFor: () => ({ openYDocSession }),
      ensureCaptureFor: vi.fn(async () => undefined),
      isSharedView: () => false,
      resolveDocumentPath: async (_workspace, path) => path,
      onError: vi.fn(),
    });

    const searchStart = vi.fn(async () => ({ settled: Promise.resolve() }));
    const searchCancel = vi.fn();
    const search = workspaceSearchHandlers<{ sender: typeof renderer }, typeof workspace>({
      withWorkspaceOperation: async (event, workspaceId, work) => {
        const session = sessions.current(event.sender);
        if (!session || session.workspaceId !== workspaceId) {
          throw new Error("Search has no active lease.");
        }
        return work({
          workspace,
          attachmentId: session.attachmentId,
          signal: new AbortController().signal,
          isCurrent: () => session.isCurrent(),
        });
      },
      authorizeCancel: (event) => {
        return sessions.current(event.sender) !== undefined;
      },
      owner: { start: searchStart, cancel: searchCancel },
      onActivityError: vi.fn(),
    });

    const reload = sessions.retireForReload(renderer, "document-1");

    await expect(
      yDoc.open(renderer, {
        workspaceId: workspace.workspaceId,
        sessionId: "renderer-doc-1",
        path: "notes/a.md",
      }),
    ).resolves.toEqual({ available: false });
    await expect(
      search.searchWorkspace(
        {
          workspaceId: workspace.workspaceId,
          searchId: "search-after-reload",
          query: "needle",
        },
        { event: { sender: renderer } },
      ),
    ).rejects.toThrow("no active lease");

    expect(openYDocSession).not.toHaveBeenCalled();
    expect(searchStart).not.toHaveBeenCalled();

    senderDrain.resolve();
    workspaceDrain.resolve();
    await reload;

    const replacement = sender(renderer.id);
    await sessions.open(replacement, physical(workspace.workspaceId), "document-2");
    await search.cancelWorkspaceSearch(
      { searchId: "reused-search-id" },
      { event: { sender: renderer } },
    );
    expect(searchCancel).not.toHaveBeenCalled();

    await search.cancelWorkspaceSearch(
      { searchId: "reused-search-id" },
      { event: { sender: replacement } },
    );
    expect(searchCancel).toHaveBeenCalledWith(replacement.id, "reused-search-id");
  });
});

describe("presence mutation admission", () => {
  it("rejects an old-document presence invoke before successor ownership", async () => {
    const renderer = sender(7);
    const mutations = new PresenceMutationOwner<ReturnType<typeof sender>>();
    const sessions = new RendererWorkspaceSessionOwner<ReturnType<typeof sender>>({
      retirement: {
        retireSender: (session) => ({
          requiredForAdmission: Promise.resolve(),
          detachedFromAdmission: mutations.retireSender(session),
        }),
        retireWorkspace: async () => undefined,
      },
    });
    await sessions.open(renderer, physical("workspace-a"), "document-1");
    await sessions.retireForReload(renderer, "document-1");
    const successor = await sessions.open(renderer, physical("workspace-a"), "document-2");

    expect(sessions.currentForDocument(renderer, "document-1")).toBeUndefined();
    expect(sessions.currentForDocument(renderer, "document-2")).toBe(successor);
  });
});
