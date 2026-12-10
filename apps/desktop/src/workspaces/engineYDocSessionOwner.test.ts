import { describe, expect, it, vi } from "vitest";

import {
  EngineYDocSessionOwner,
  type EngineYDocSessionOutbound,
  type EngineYDocSessionSignals,
} from "./engineYDocSessionOwner";
import { deferred } from "../testing/deferred";

interface TestSender {
  readonly id: number;
  readonly label: string;
}

interface TestSession {
  close: (options?: { shuttingDown?: boolean }) => Promise<void>;
}

type TestOutbound = EngineYDocSessionOutbound<TestSender, string, string, string>;

interface TestOwnerOptions {
  onReleaseFailed?: (failure: { path: string; sessionId: string; error: unknown }) => void;
}

const AUTHORITY_A = Symbol("attachment-a");
const AUTHORITY_B = Symbol("attachment-b");

function createOwner(outbound: TestOutbound[] = [], options: TestOwnerOptions = {}) {
  return new EngineYDocSessionOwner<TestSender, TestSession, string, string, string>({
    ...options,
    onOutbound: (message) => outbound.push(message),
  });
}

function openInput(input: {
  sender: TestSender;
  generation: number;
  sessionId?: string;
  workspaceId?: string;
  authorityId?: symbol;
  path?: string;
  openSession: (
    signals: EngineYDocSessionSignals<string, string, string>,
  ) => Promise<{ session: TestSession; value: string }>;
}) {
  return {
    sender: input.sender,
    generation: input.generation,
    sessionId: input.sessionId ?? "renderer-session-1",
    workspaceId: input.workspaceId ?? "workspace-1",
    authorityId: input.authorityId ?? AUTHORITY_A,
    path: input.path ?? "notes/a.md",
    openSession: input.openSession,
  };
}

describe("EngineYDocSessionOwner", () => {
  it("admits only one writable session for a workspace path", async () => {
    const owner = createOwner();
    const sender = { id: 7, label: "window-a" };
    const firstOpen = deferred<{ session: TestSession; value: string }>();
    const competingOpen = vi.fn(async () => ({
      session: { close: async () => undefined },
      value: "competing",
    }));

    const first = owner.open(
      openInput({
        sender,
        generation: 1,
        sessionId: "first-session",
        openSession: () => firstOpen.promise,
      }),
    );

    for (const sessionId of ["while-opening", "while-open"]) {
      await expect(
        owner.open(
          openInput({
            sender,
            generation: 1,
            sessionId,
            openSession: competingOpen,
          }),
        ),
      ).resolves.toEqual({ kind: "refused", reason: "session-in-use" });
      if (sessionId === "while-opening") {
        firstOpen.resolve({
          session: { close: async () => undefined },
          value: "first",
        });
        await expect(first).resolves.toMatchObject({ kind: "opened" });
      }
    }
    expect(competingOpen).not.toHaveBeenCalled();
  });

  it("does not let a stale open clear the newer generation's winner", async () => {
    const owner = createOwner();
    const sender = { id: 7, label: "reused-web-contents" };
    const staleEngineOpen = deferred<{
      session: TestSession;
      value: string;
    }>();
    const staleOpenStarted = deferred<void>();
    const staleClose = vi.fn(async () => undefined);

    const stale = owner.open(
      openInput({
        sender,
        generation: 1,
        path: "notes/stale.md",
        openSession: () => {
          staleOpenStarted.resolve();
          return staleEngineOpen.promise;
        },
      }),
    );
    await staleOpenStarted.promise;
    const current = owner.open(
      openInput({
        sender,
        generation: 2,
        path: "notes/current.md",
        openSession: async () => ({
          session: { close: async () => undefined },
          value: "current",
        }),
      }),
    );

    await expect(current).resolves.toEqual({
      kind: "opened",
      value: "current",
      lineageGeneration: 1,
    });

    staleEngineOpen.resolve({
      session: { close: staleClose },
      value: "stale",
    });
    await expect(stale).resolves.toEqual({
      kind: "cancelled",
      reason: "superseded",
      release: { kind: "released" },
    });
    expect(staleClose).toHaveBeenCalledOnce();

    const delayedStaleOpen = vi.fn();
    await expect(
      owner.open(
        openInput({
          sender,
          generation: 1,
          path: "notes/delayed-stale.md",
          openSession: delayedStaleOpen,
        }),
      ),
    ).resolves.toEqual({
      kind: "cancelled",
      reason: "superseded",
      release: { kind: "released" },
    });
    expect(delayedStaleOpen).not.toHaveBeenCalled();

    const applied = owner.applyUpdate(
      {
        sender,
        generation: 2,
        sessionId: "renderer-session-1",
        lineageGeneration: 1,
      },
      () => "current still owns the slot",
    );
    expect(applied).toEqual({
      kind: "applied",
      value: "current still owns the slot",
    });
  });

  it("does not bind the same workspace path while a retired open is still pending", async () => {
    const owner = createOwner();
    const sender = { id: 7, label: "reused-web-contents" };
    const staleEngineOpen = deferred<{
      session: TestSession;
      value: string;
    }>();
    const staleOpenStarted = deferred<void>();
    const staleClose = vi.fn(async () => undefined);
    const currentEngineOpen = vi.fn(async () => ({
      session: { close: async () => undefined },
      value: "current",
    }));

    const stale = owner.open(
      openInput({
        sender,
        generation: 1,
        openSession: () => {
          staleOpenStarted.resolve();
          return staleEngineOpen.promise;
        },
      }),
    );
    await staleOpenStarted.promise;
    const retirement = owner.retireSender({ sender, generation: 1 });
    const current = owner.open(
      openInput({
        sender,
        generation: 2,
        openSession: currentEngineOpen,
      }),
    );

    expect(currentEngineOpen).not.toHaveBeenCalled();
    staleEngineOpen.resolve({
      session: { close: staleClose },
      value: "stale",
    });

    await expect(stale).resolves.toMatchObject({ kind: "cancelled" });
    await expect(retirement).resolves.toEqual([{ kind: "released" }]);
    await expect(current).resolves.toEqual({
      kind: "opened",
      value: "current",
      lineageGeneration: 1,
    });
    expect(staleClose).toHaveBeenCalledOnce();
    expect(currentEngineOpen).toHaveBeenCalledOnce();
  });

  it("requires the exact sender object and renderer generation", async () => {
    const owner = createOwner();
    const sender = { id: 7, label: "window-a" };
    const reusedId = { id: 7, label: "window-b" };
    const close = vi.fn(async () => undefined);

    await owner.open(
      openInput({
        sender,
        generation: 4,
        openSession: async () => ({ session: { close }, value: "opened" }),
      }),
    );

    for (const caller of [
      { sender: reusedId, generation: 4 },
      { sender, generation: 5 },
    ]) {
      expect(
        owner.applyUpdate(
          {
            ...caller,
            sessionId: "renderer-session-1",
            lineageGeneration: 1,
          },
          () => "should not run",
        ),
      ).toEqual({ kind: "refused", reason: "session-unavailable" });
      expect(
        owner.acknowledgeLineageReplacement({
          ...caller,
          sessionId: "renderer-session-1",
          lineageGeneration: 2,
        }),
      ).toEqual({ kind: "refused", reason: "session-unavailable" });
      await expect(
        owner.release({
          ...caller,
          sessionId: "renderer-session-1",
        }),
      ).resolves.toEqual({
        kind: "refused",
        reason: "session-unavailable",
      });
    }
    expect(close).not.toHaveBeenCalled();

    await expect(
      owner.release({ sender, generation: 4, sessionId: "renderer-session-1" }),
    ).resolves.toEqual({ kind: "released" });
    expect(close).toHaveBeenCalledOnce();
  });

  it("keeps exact-owner session access available through a failed release", async () => {
    const owner = createOwner();
    const sender = { id: 7, label: "window-a" };
    const foreign = { id: 7, label: "window-b" };
    let refuseRelease = true;

    await owner.open(
      openInput({
        sender,
        generation: 1,
        openSession: async () => ({
          session: {
            close: async () => {
              if (refuseRelease) throw new Error("still held");
            },
          },
          value: "opened",
        }),
      }),
    );

    expect(
      owner.accessSession(
        { sender, generation: 1, sessionId: "renderer-session-1" },
        () => "pinned asset",
      ),
    ).toEqual({ kind: "available", value: "pinned asset" });
    expect(
      owner.accessSession(
        { sender: foreign, generation: 1, sessionId: "renderer-session-1" },
        () => "foreign asset",
      ),
    ).toEqual({ kind: "refused", reason: "session-unavailable" });

    await owner.release({
      sender,
      generation: 1,
      sessionId: "renderer-session-1",
    });
    expect(
      owner.accessSession(
        { sender, generation: 1, sessionId: "renderer-session-1" },
        () => "recovery asset",
      ),
    ).toEqual({ kind: "available", value: "recovery asset" });

    refuseRelease = false;
    await owner.release({
      sender,
      generation: 1,
      sessionId: "renderer-session-1",
    });
    expect(
      owner.accessSession({ sender, generation: 1, sessionId: "renderer-session-1" }, () => "gone"),
    ).toEqual({ kind: "refused", reason: "session-unavailable" });
  });

  it("shuts down open and pending sessions with the quit-specific close", async () => {
    const owner = createOwner();
    const sender = { id: 7, label: "window-a" };
    const pendingOpen = deferred<{ session: TestSession; value: string }>();
    const openStarted = deferred<void>();
    const close = vi.fn(async () => undefined);
    const opening = owner.open(
      openInput({
        sender,
        generation: 1,
        openSession: () => {
          openStarted.resolve();
          return pendingOpen.promise;
        },
      }),
    );

    await openStarted.promise;
    const shutdown = owner.shutdown();
    pendingOpen.resolve({ session: { close }, value: "too late" });

    await expect(opening).resolves.toEqual({
      kind: "cancelled",
      reason: "shutting-down",
      release: { kind: "released" },
    });
    await expect(shutdown).resolves.toEqual([{ kind: "released" }]);
    expect(close).toHaveBeenCalledWith({ shuttingDown: true });

    const afterShutdown = vi.fn();
    await expect(
      owner.open(
        openInput({
          sender,
          generation: 2,
          openSession: afterShutdown,
        }),
      ),
    ).resolves.toEqual({
      kind: "cancelled",
      reason: "shutting-down",
      release: { kind: "released" },
    });
    expect(afterShutdown).not.toHaveBeenCalled();
  });

  it("refuses a second bind until a failed release of that workspace path succeeds", async () => {
    const onReleaseFailed = vi.fn();
    const owner = createOwner([], { onReleaseFailed });
    const sender = { id: 7, label: "window-a" };
    const releaseError = new Error("daemon retained the document");
    const close = vi.fn(async () => {
      throw releaseError;
    });
    const secondEngineOpen = vi.fn(async () => ({
      session: { close: async () => undefined },
      value: "must not open",
    }));

    await owner.open(
      openInput({
        sender,
        generation: 1,
        sessionId: "first",
        openSession: async () => ({ session: { close }, value: "first" }),
      }),
    );
    await owner.release({ sender, generation: 1, sessionId: "first" });
    expect(onReleaseFailed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        path: "notes/a.md",
        sessionId: "first",
        error: releaseError,
      }),
    );

    await expect(
      owner.open(
        openInput({
          sender,
          generation: 1,
          sessionId: "second",
          openSession: secondEngineOpen,
        }),
      ),
    ).resolves.toEqual({
      kind: "refused",
      reason: "session-unreleased",
      error: releaseError,
    });
    expect(close).toHaveBeenCalledTimes(2);
    expect(secondEngineOpen).not.toHaveBeenCalled();
  });

  it("scopes failed-release discharge to one workspace", async () => {
    const owner = createOwner();
    const sender = { id: 7, label: "window-a" };
    const releaseError = new Error("daemon retained workspace-a");
    const close = vi.fn(async () => {
      throw releaseError;
    });
    const otherWorkspaceOpen = vi.fn(async () => ({
      session: { close: async () => undefined },
      value: "workspace-b",
    }));

    await owner.open(
      openInput({
        sender,
        generation: 1,
        sessionId: "workspace-a-session",
        workspaceId: "workspace-a",
        path: "notes/shared-name.md",
        openSession: async () => ({
          session: { close },
          value: "workspace-a",
        }),
      }),
    );
    await owner.release({
      sender,
      generation: 1,
      sessionId: "workspace-a-session",
    });

    await expect(
      owner.open(
        openInput({
          sender,
          generation: 1,
          sessionId: "workspace-b-session",
          workspaceId: "workspace-b",
          authorityId: AUTHORITY_B,
          path: "notes/shared-name.md",
          openSession: otherWorkspaceOpen,
        }),
      ),
    ).resolves.toEqual({
      kind: "opened",
      value: "workspace-b",
      lineageGeneration: 1,
    });
    expect(close).toHaveBeenCalledOnce();
    expect(otherWorkspaceOpen).toHaveBeenCalledOnce();
  });
});
