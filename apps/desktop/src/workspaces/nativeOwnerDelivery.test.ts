import { LIVE_FRAME_DECLARED_SUBMIT_MAX_BYTES } from "@dohc/live-session-contract/live-frame";
import { resolve } from "node:path";
import { parseHostEpoch } from "@dohc/live-session-contract/host-control";
import { afterEach, expect, it, vi } from "vitest";
import { type EngineClient } from "@dohc/workspace-engine-client/daemon";
import { OwnerKnownRefusals } from "@dohc/workspace-engine-client/owner-ydoc-drainer";
import type { OwnerYDocFrameDeliveryOptions } from "./ownerYDocFrameDelivery";
import { runNativeOwnerDeliveryPass } from "./nativeOwnerDelivery";
import { parseDesktopOwnerDeliveryConfig } from "./desktopOwnerDelivery";

const mock = vi.hoisted(() => ({
  options: undefined as unknown,
  drain: vi.fn(),
  dispose: vi.fn(),
  authority: vi.fn(),
  synchronized: false,
}));
vi.mock("./ownerYDocFrameDelivery", () => ({
  OwnerYDocFrameDelivery: class {
    constructor(options: unknown) {
      mock.options = options;
    }
    dispose = mock.dispose;
    freshOwnerAuthority = mock.authority;
    get synchronized() {
      return mock.synchronized;
    }
  },
}));
vi.mock("./ownerYDocOutbox", () => ({
  OwnerYDocOutboxDrainer: class {
    drainOnce = mock.drain;
    dispose() {}
  },
}));
const binding = {
  workspaceId: "workspace",
  mainVersionId: "main",
  objectId: "object",
  lineageClaimId: "a".repeat(64),
  currentPath: "a.md",
  selectorPaths: ["a.md"],
  restoreFenceGeneration: 1,
};
const config = parseDesktopOwnerDeliveryConfig({
  version: 1,
  nativeConfigPath: resolve("native.json"),
  nativeClient: { aggregateBytes: 100_000_000, maxUploads: 2 },
  relayUrl: "https://relay.example.test",
  frames: {
    receive: {
      maxFrameBytes: LIVE_FRAME_DECLARED_SUBMIT_MAX_BYTES,
      maxStateVectorBytes: 1024,
      maxUpdateBytes: 4096,
      maxSyncBytes: 4096,
    },
    maxQueuedBytes: 4096,
    maxQueuedFrames: 32,
    maxControlBytes: 4096,
    maxControlFrames: 8,
    maxAssemblyBytes: 4096,
  },
  attemptTimeoutMs: 5000,
  retryDelayMs: 1000,
  documents: [{ binding, relayDatabaseNamespace: "namespace" }],
});
afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  mock.synchronized = false;
});

it("advances only from captured native positions and puts room rows on the owner's screen", async () => {
  const client = {
    ownerYDocPrepareEnrollment: vi.fn(async () => ({
      status: "observed",
      draft: { outboxId: "outbox" },
    })),
    ownerYDocReadState: vi.fn(async () => ({
      revision: 2,
      acceptedCursor: 3,
      nativeHeadSequence: 4,
      stateVector: Buffer.from([0]),
    })),
    ownerYDocApplyInitialSync: vi.fn(async () => ({
      revision: 5,
      acceptedCursor: 6,
      nativeHeadSequence: 7,
    })),
    ownerYDocApplyAcceptedFrame: vi.fn(async () => ({
      revision: 9,
      acceptedCursor: 8,
      nativeHeadSequence: 10,
    })),
    ownerYDocRestartCommittedRows: vi.fn(async () => undefined),
    ownerYDocPutCommittedRow: vi.fn(async () => "reconnect" as const),
  };
  mock.drain.mockImplementation(async () => {
    const { acceptedState: state } = mock.options as OwnerYDocFrameDeliveryOptions;
    expect(await state.readState(binding, new AbortController().signal)).toEqual({
      stateVector: Buffer.from([0]),
      journalCursor: 3,
    });
    await state.applyInitialSync(
      {
        binding,
        hostVector: new Uint8Array([0]),
        missingStateUpdate: new Uint8Array([1]),
        appliedThroughJournalCursor: 6,
      },
      new AbortController().signal,
    );
    expect(
      await state.applyAcceptedFrame(
        { binding, previousAcceptedCursor: 3, journalCursor: 8, updateBytes: new Uint8Array([2]) },
        new AbortController().signal,
      ),
    ).toBe("retry");
    expect(client.ownerYDocApplyAcceptedFrame).not.toHaveBeenCalled();
    await state.applyAcceptedFrame(
      { binding, previousAcceptedCursor: 6, journalCursor: 8, updateBytes: new Uint8Array([2]) },
      new AbortController().signal,
    );
    expect(
      await state.putRow(
        { binding, position: 9, updateBytes: new Uint8Array([3, 4]) },
        new AbortController().signal,
      ),
    ).toBe("reconnect");
    await expect(
      state.readState({ ...binding, objectId: "foreign" }, new AbortController().signal),
    ).rejects.toThrow("binding changed");
    return "retry";
  });
  await runNativeOwnerDeliveryPass({
    client: client as unknown as EngineClient,
    workspaceHandle: "handle",
    config,
    refusals: new OwnerKnownRefusals(),
    document: config.documents[0]!,
    signal: new AbortController().signal,
    bearer: "credential",
    accountId: "owner",
    assertCurrent() {},
  });
  expect(client.ownerYDocApplyInitialSync.mock.calls[0]).toEqual([
    expect.objectContaining({ workspace: "handle" }),
    expect.objectContaining({
      expectedRevision: 2,
      expectedNativeHeadSequence: 4,
      previousAcceptedCursor: 3,
    }),
    expect.any(AbortSignal),
  ]);
  expect(client.ownerYDocApplyAcceptedFrame.mock.calls[0]).toEqual([
    expect.anything(),
    expect.objectContaining({
      expectedRevision: 5,
      expectedNativeHeadSequence: 7,
      previousAcceptedCursor: 6,
    }),
    expect.any(AbortSignal),
  ]);
  // A sync drops the rows an earlier connection put, before it installs.
  expect(client.ownerYDocRestartCommittedRows.mock.invocationCallOrder[0]).toBeLessThan(
    client.ownerYDocApplyInitialSync.mock.invocationCallOrder[0]!,
  );
  expect(client.ownerYDocPutCommittedRow.mock.calls[0]).toEqual([
    expect.anything(),
    { binding, cursor: 9, updateBytes: new Uint8Array([3, 4]) },
    expect.any(AbortSignal),
  ]);
});

it("requests a complete host checkpoint before discovering the enrolled outbox", async () => {
  const onEnrolled = vi.fn(async () => undefined);
  const captured = { nativeHeadSequence: 2, localStateDigest: "c".repeat(64) };
  const draft = {
    binding,
    relayDatabaseNamespace: "namespace",
    revision: 1,
    acceptedCursor: 7,
    nativeHeadSequence: 3,
    nativeUnsettled: false,
    outboxId: "enrolled",
    pendingBytes: 2,
    state: "active",
  };
  const client = {
    ownerYDocPrepareEnrollment: vi
      .fn()
      .mockResolvedValueOnce({ status: "capture", captured })
      .mockResolvedValue({ status: "observed", draft }),
    ownerYDocEnroll: vi.fn().mockResolvedValue(draft),
    ownerYDocReadState: vi.fn(),
    ownerYDocRestartCommittedRows: vi.fn(async () => undefined),
  };
  mock.authority.mockImplementation(async () => {
    const state = (mock.options as OwnerYDocFrameDeliveryOptions).acceptedState;
    const signal = new AbortController().signal;
    expect(await state.readState(binding, signal)).toEqual({
      stateVector: Uint8Array.of(0),
      journalCursor: 0,
    });
    expect(client.ownerYDocReadState).not.toHaveBeenCalled();
    await state.applyInitialSync(
      {
        binding,
        hostVector: Uint8Array.of(1),
        missingStateUpdate: Uint8Array.of(2, 3),
        appliedThroughJournalCursor: 7,
      },
      signal,
    );
    return { kind: "authority", authority: { value: {}, hostEpoch: parseHostEpoch(1) } };
  });
  mock.drain.mockResolvedValue("acknowledged");
  expect(
    await runNativeOwnerDeliveryPass({
      client: client as unknown as EngineClient,
      workspaceHandle: "handle",
      config,
      refusals: new OwnerKnownRefusals(),
      document: config.documents[0]!,
      signal: new AbortController().signal,
      bearer: "credential",
      accountId: "owner",
      assertCurrent() {},
      onEnrolled,
    }),
  ).toBe("acknowledged");
  expect(client.ownerYDocEnroll).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      captured,
      journalCursor: 7,
      hostVector: Uint8Array.of(1),
      checkpoint: Uint8Array.of(2, 3),
    }),
    expect.any(AbortSignal),
  );
  expect(client.ownerYDocPrepareEnrollment).toHaveBeenCalledTimes(2);
  expect(onEnrolled).toHaveBeenCalledExactlyOnceWith();
});

// A move's owner sync never enrolls, and answers only after an opening sync installed.
const observedPass = (client: unknown) =>
  runNativeOwnerDeliveryPass({
    client: client as EngineClient,
    workspaceHandle: "handle",
    config,
    refusals: new OwnerKnownRefusals(),
    document: config.documents[0]!,
    signal: new AbortController().signal,
    bearer: "credential",
    accountId: "owner",
    assertCurrent() {},
    observedOnly: true,
  });

it("answers unbound for a page this device has not enrolled, without asking the host or enrolling", async () => {
  const client = {
    ownerYDocPrepareEnrollment: vi.fn(async () => ({
      status: "capture",
      captured: { nativeHeadSequence: 2, localStateDigest: "c".repeat(64) },
    })),
    ownerYDocEnroll: vi.fn(),
  };
  expect(await observedPass(client)).toBe("unbound");
  expect(mock.authority).not.toHaveBeenCalled();
  expect(client.ownerYDocEnroll).not.toHaveBeenCalled();
  expect(client.ownerYDocPrepareEnrollment).toHaveBeenCalledTimes(1);
});
