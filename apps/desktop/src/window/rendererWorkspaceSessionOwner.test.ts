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
  it("keeps a same-workspace reopen on the same exact lease", async () => {
    const retireSender = vi.fn(async () => undefined);
    const retireWorkspace = vi.fn(async () => undefined);
    const sessions = owner({ retireSender, retireWorkspace });
    const renderer = sender(7);

    const first = await sessions.open(renderer.value, physical("workspace-a"), "document-1");
    const second = await sessions.open(renderer.value, physical("workspace-a"), "document-1");

    expect(second).toBe(first);
    expect(second.isCurrent()).toBe(true);
    expect(retireSender).not.toHaveBeenCalled();
    expect(retireWorkspace).not.toHaveBeenCalled();
    expect(renderer.destroyedListenerCount()).toBe(1);
  });

  it("replaces a renderer lease when the same workspace id has a new attachment", async () => {
    const retireWorkspace = vi.fn(async () => undefined);
    const sessions = owner({ retireWorkspace });
    const renderer = sender(7);
    const firstAttachment = physical("workspace-a");
    const replacementAttachment = {
      workspaceId: "workspace-a",
      attachmentId: Symbol("replacement"),
    };

    const first = await sessions.open(renderer.value, firstAttachment, "document-1");
    expect(
      sessions.current(renderer.value)?.attachmentId === replacementAttachment.attachmentId,
    ).toBe(false);
    const replacement = await sessions.open(renderer.value, replacementAttachment, "document-1");

    expect(replacement).not.toBe(first);
    expect(first.isCurrent()).toBe(false);
    expect(replacement).toMatchObject(replacementAttachment);
    expect(sessions.current(renderer.value)).toBe(replacement);
    expect(retireWorkspace).toHaveBeenCalledWith(firstAttachment);
  });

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

  it("does not retire a workspace while another exact sender holds it", async () => {
    const retireWorkspace = vi.fn(async () => undefined);
    const sessions = owner({ retireWorkspace });
    const first = sender(1);
    const second = sender(2);
    await sessions.open(first.value, physical("workspace-a"), "document-1");
    await sessions.open(second.value, physical("workspace-a"), "document-2");

    await sessions.retireForReload(first.value, "document-1");
    expect(retireWorkspace).not.toHaveBeenCalled();
    expect(sessions.isWorkspaceOpen("workspace-a")).toBe(true);

    await sessions.retireForReload(second.value, "document-2");
    expect(retireWorkspace).toHaveBeenCalledOnce();
    expect(retireWorkspace).toHaveBeenCalledWith(physical("workspace-a"));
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
    await vi.waitFor(() => expect(sessions.isWorkspaceOpen("workspace-a")).toBe(false));
    workspaceDrain.resolve();

    const replacement = await replacementOpen;
    oldRenderer.destroy();
    await Promise.resolve();

    expect(sessions.current(replacementRenderer.value)).toBe(replacement);
    expect(replacement.isCurrent()).toBe(true);
    expect(replacement.generation).toBeGreaterThan(oldSession.generation);
    expect(replacement.signal.aborted).toBe(false);
  });

  it("holds a displacing renderer until the displaced session drains, even when its abort listener reopens it", async () => {
    const senderDrain = deferred();
    const retireSender = vi.fn(() => senderDrain.promise);
    const retireWorkspace = vi.fn(async () => undefined);
    const sessions = owner({ retireSender, retireWorkspace });
    const oldRenderer = sender(7);
    const keeper = sender(8);
    const replacementRenderer = sender(7);
    const oldSession = await sessions.open(
      oldRenderer.value,
      physical("workspace-a"),
      "document-1",
    );
    const kept = await sessions.open(keeper.value, physical("workspace-a"), "document-keeper");
    const reentrant: Array<Promise<unknown>> = [];
    oldSession.signal.addEventListener(
      "abort",
      () => {
        reentrant.push(
          sessions
            .open(replacementRenderer.value, physical("workspace-b"), "document-2")
            .catch((error: unknown) => error),
        );
      },
      { once: true },
    );

    const outer = sessions.open(replacementRenderer.value, physical("workspace-b"), "document-2");
    let admitted = false;
    void outer.then(() => {
      admitted = true;
    });

    expect(oldSession.signal.aborted).toBe(true);
    expect(oldSession.isCurrent()).toBe(false);
    expect(reentrant).toHaveLength(1);
    expect(sessions.current(replacementRenderer.value)).toBeUndefined();
    await Promise.resolve();
    expect(admitted).toBe(false);
    expect(sessions.current(replacementRenderer.value)).toBeUndefined();

    senderDrain.resolve();
    const [reopening] = reentrant;
    expect(await reopening).toBeInstanceOf(RendererWorkspaceOpenSupersededError);
    const replacement = await outer;

    expect(replacement).toMatchObject({
      workspaceId: "workspace-b",
      rendererDocumentId: "document-2",
    });
    expect(replacement.isCurrent()).toBe(true);
    expect(replacement.signal.aborted).toBe(false);
    expect(replacement.signal).not.toBe(oldSession.signal);
    expect(replacement.generation).toBeGreaterThan(kept.generation);
    expect(sessions.current(replacementRenderer.value)).toBe(replacement);
    expect(retireSender).toHaveBeenCalledOnce();
    expect(retireSender).toHaveBeenCalledWith(oldSession);
    expect(kept.isCurrent()).toBe(true);
    expect(kept.signal.aborted).toBe(false);
    expect(retireWorkspace).not.toHaveBeenCalled();
  });
});
