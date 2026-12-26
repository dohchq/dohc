import { describe, expect, it, vi } from "vitest";

import { EngineYDocSessionOwner, type EngineYDocSessionSignals } from "./engineYDocSessionOwner";
import { deferred } from "../testing/deferred";

interface TestSender {
  readonly id: number;
  readonly label: string;
}

interface TestSession {
  close: (options?: { shuttingDown?: boolean }) => Promise<void>;
}

interface TestOwnerOptions {
  onReleaseFailed?: (failure: { path: string; error: unknown }) => void;
}

const AUTHORITY_A = Symbol("attachment-a");

function createOwner(options: TestOwnerOptions = {}) {
  return new EngineYDocSessionOwner<TestSender, TestSession, string, string, string>({
    onReleaseFailed: () => undefined,
    ...options,
    onOutbound: () => undefined,
  });
}

function openInput(input: {
  sender: TestSender;
  generation: number;
  sessionId?: string;
  openSession: (signals: EngineYDocSessionSignals<string, string, string>) => Promise<TestSession>;
}) {
  return {
    sender: input.sender,
    generation: input.generation,
    sessionId: input.sessionId ?? "renderer-session-1",
    workspaceId: "workspace-1",
    authorityId: AUTHORITY_A,
    path: "notes/a.md",
    openSession: input.openSession,
  };
}

describe("EngineYDocSessionOwner", () => {
  it("admits only one writable session for a workspace path", async () => {
    const owner = createOwner();
    const sender = { id: 7, label: "window-a" };
    const firstOpen = deferred<TestSession>();
    const competingOpen = vi.fn(async () => ({
      close: async () => undefined,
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
          close: async () => undefined,
        });
        await expect(first).resolves.toMatchObject({ kind: "opened" });
      }
    }
    expect(competingOpen).not.toHaveBeenCalled();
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
        openSession: async () => ({ close }),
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

  it("refuses a second bind until a failed release of that workspace path succeeds", async () => {
    const onReleaseFailed = vi.fn();
    const owner = createOwner({ onReleaseFailed });
    const sender = { id: 7, label: "window-a" };
    const releaseError = new Error("daemon retained the document");
    const close = vi.fn(async () => {
      throw releaseError;
    });
    const secondEngineOpen = vi.fn(async () => ({
      close: async () => undefined,
    }));

    await owner.open(
      openInput({
        sender,
        generation: 1,
        sessionId: "first",
        openSession: async () => ({ close }),
      }),
    );
    await owner.release({ sender, generation: 1, sessionId: "first" });
    expect(onReleaseFailed).toHaveBeenCalledExactlyOnceWith({
      path: "notes/a.md",
      error: releaseError,
    });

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
});
