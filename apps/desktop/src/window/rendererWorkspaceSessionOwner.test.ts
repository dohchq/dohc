import { describe, expect, it, vi } from "vitest";
import {
  RendererWorkspaceOpenSupersededError,
  RendererWorkspaceSessionOwner,
  type RendererWorkspaceSession,
} from "./rendererWorkspaceSessionOwner";
import { deferred } from "../testing/deferred";

function sender(id: number) {
  let destroyed = false;
  const destroyedListeners: Array<() => void> = [];
  const value = {
    id,
    isDestroyed: () => destroyed,
    once(event: "destroyed", listener: () => void) {
      expect(event).toBe("destroyed");
      destroyedListeners.push(listener);
      return value;
    },
  };
  return {
    value,
    destroy() {
      destroyed = true;
      for (const listener of destroyedListeners) listener();
    },
    destroyedListenerCount: () => destroyedListeners.length,
  };
}

type TestRenderer = ReturnType<typeof sender>;
type TestSender = TestRenderer["value"];

const attachments = new Map<string, symbol>();
function physical(workspaceId: string) {
  let attachmentId = attachments.get(workspaceId);
  if (!attachmentId) {
    attachmentId = Symbol(workspaceId);
    attachments.set(workspaceId, attachmentId);
  }
  return { workspaceId, attachmentId };
}

function owner(input?: {
  retireSender?: (session: RendererWorkspaceSession<TestSender>) => Promise<void>;
  retireDetachedSender?: (session: RendererWorkspaceSession<TestSender>) => Promise<void>;
  retireWorkspace?: (workspace: { workspaceId: string; attachmentId: symbol }) => Promise<void>;
  onCleanupError?: (scope: unknown, error: unknown) => void;
}) {
  return new RendererWorkspaceSessionOwner<TestSender>({
    retirement: {
      retireSender: (session) => ({
        requiredForAdmission: input?.retireSender?.(session) ?? Promise.resolve(),
        detachedFromAdmission: input?.retireDetachedSender?.(session) ?? Promise.resolve(),
      }),
      retireWorkspace: input?.retireWorkspace ?? (async () => undefined),
    },
    onCleanupError: input?.onCleanupError,
  });
}

describe("RendererWorkspaceSessionOwner", () => {
  it("refuses a delayed reload from a retired document after its successor opens", async () => {
    const retireSender = vi.fn(async () => undefined);
    const sessions = owner({ retireSender });
    const renderer = sender(7);
    const first = await sessions.open(renderer.value, physical("workspace-a"), "document-1");
    await expect(sessions.retireForReload(renderer.value, "document-1")).resolves.toBe(true);
    const successor = await sessions.open(renderer.value, physical("workspace-b"), "document-2");

    await expect(sessions.retireForReload(renderer.value, "document-1")).resolves.toBe(false);
    expect(first.isCurrent()).toBe(false);
    expect(successor.isCurrent()).toBe(true);
    expect(sessions.current(renderer.value)).toBe(successor);
    expect(retireSender).toHaveBeenCalledOnce();
  });

  it("revokes admission synchronously before reload cleanup drains", async () => {
    const senderDrain = deferred();
    const workspaceDrain = deferred();
    const retireSender = vi.fn(() => senderDrain.promise);
    const retireWorkspace = vi.fn(() => workspaceDrain.promise);
    const sessions = owner({ retireSender, retireWorkspace });
    const renderer = sender(7);
    const first = await sessions.open(renderer.value, physical("workspace-a"), "document-1");

    const reload = sessions.retireForReload(renderer.value, "document-1");

    expect(first.isCurrent()).toBe(false);
    expect(sessions.current(renderer.value)).toBeUndefined();
    expect(retireSender).toHaveBeenCalledWith(first);
    expect(retireWorkspace).not.toHaveBeenCalled();

    const staleOpen = sessions
      .open(renderer.value, physical("workspace-b"), "document-1")
      .catch((error: unknown) => error);
    const replacement = sessions.open(renderer.value, physical("workspace-a"), "document-2");
    let replaced = false;
    void replacement.then(() => {
      replaced = true;
    });
    await Promise.resolve();
    expect(await staleOpen).toBeInstanceOf(RendererWorkspaceOpenSupersededError);
    expect(replaced).toBe(false);

    senderDrain.resolve();
    await vi.waitFor(() => expect(retireWorkspace).toHaveBeenCalledWith(physical("workspace-a")));
    expect(replaced).toBe(false);
    workspaceDrain.resolve();

    await reload;
    const next = await replacement;
    expect(next.generation).toBeGreaterThan(first.generation);
    expect(next.isCurrent()).toBe(true);
  });

  it("keeps a replacement safe when Electron reuses a numeric sender id", async () => {
    const senderDrain = deferred();
    const workspaceDrain = deferred();
    const sessions = owner({
      retireSender: () => senderDrain.promise,
      retireWorkspace: () => workspaceDrain.promise,
    });
    const oldRenderer = sender(7);
    const replacementRenderer = sender(7);
    const oldSession = await sessions.open(
      oldRenderer.value,
      physical("workspace-a"),
      "document-1",
    );

    const replacementOpen = sessions.open(
      replacementRenderer.value,
      physical("workspace-b"),
      "document-2",
    );
    expect(oldSession.isCurrent()).toBe(false);
    expect(sessions.current(replacementRenderer.value)).toBeUndefined();
    senderDrain.resolve();
    await vi.waitFor(() => expect(sessions.isAttachmentOpen(oldSession.attachmentId)).toBe(false));
    workspaceDrain.resolve();

    const replacement = await replacementOpen;
    oldRenderer.destroy();
    await Promise.resolve();

    expect(sessions.current(replacementRenderer.value)).toBe(replacement);
    expect(replacement.isCurrent()).toBe(true);
    expect(replacement.generation).toBeGreaterThan(oldSession.generation);
    expect(replacement.signal.aborted).toBe(false);
  });
});
