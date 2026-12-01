import { expect, it, vi } from "vitest";
import { EngineRequestError, type EngineClient } from "@dohc/workspace-engine-client/daemon";
import { reconcileOwnerLiveStops, releaseRetiredOwnerNotes } from "./ownerLiveStop";
import { liveStopError } from "../ipc/liveEditingStop";
import { OwnerJournalPending } from "./ownerJournal";
import { pendingStopHarness } from "../testing/ownerLiveStop.test-helper";
const withDocument = <
  T extends { binding: { mainVersionId: string; objectId: string; currentPath: string } },
>(
  row: T,
) => ({
  ...row,
  document: {
    mainVersionId: row.binding.mainVersionId,
    objectId: row.binding.objectId,
    currentPath: row.binding.currentPath,
  },
  retirementOwed: true,
});

const engineRelease =
  (client: EngineClient) =>
  (
    binding: Parameters<EngineClient["ownerYDocRelease"]>[1],
    acceptedCursor: number,
    signal: AbortSignal,
  ) =>
    client.ownerYDocRelease(
      { id: 0, workspace: "handle", deadlineMs: 30_000 },
      binding,
      "person",
      { acceptedCursor },
      signal,
    );

it("finishes a Stop the server answered from its journal and never asks the server again", async () => {
  const binding = {
    workspaceId: "workspace",
    mainVersionId: "main",
    objectId: "object",
    lineageClaimId: "a".repeat(64),
    currentPath: "a.md",
    selectorPaths: ["a.md"],
    restoreFenceGeneration: 0,
  };
  const row = {
    ...withDocument({ binding, relayDatabaseNamespace: "relay" }),
    state: "requested",
    retirementOwed: false,
    answered: true,
  };
  const client = {
    ownerYDocStopList: vi.fn(async () => [row]),
    ownerYDocStopRequest: vi.fn(async () => row),
    ownerYDocListDrafts: vi.fn(async () => ({
      drafts: [{ binding, relayDatabaseNamespace: "relay" }],
      next: null,
    })),
    ownerYDocReadState: vi.fn(async () => ({
      revision: 1,
      acceptedCursor: 4,
      nativeHeadSequence: 1,
      stateVector: Buffer.of(0),
    })),
    ownerYDocApplyAcceptedFrame: vi.fn(async (_request, input) => ({
      revision: input.expectedRevision + 1,
      acceptedCursor: input.journalCursor,
      nativeHeadSequence: input.expectedNativeHeadSequence,
    })),
  } as unknown as EngineClient;
  const retire = vi.fn();
  await reconcileOwnerLiveStops({
    client,
    workspaceHandle: "handle",
    release: vi.fn(),
    workspaceId: "workspace",
    signal: new AbortController().signal,
    assertCurrent() {},
    retire,
  });
  expect(retire).not.toHaveBeenCalled();
  const release = vi.fn(async () => ({ ...row, state: "released" }));
  await releaseRetiredOwnerNotes({
    client,
    workspaceHandle: "handle",
    workspaceId: "workspace",
    signal: new AbortController().signal,
    listed: new Set(["object"]),
    journal: async () => ({
      ok: true,
      acceptedCursor: 6,
      rows: [{ journalCursor: 6, update: Buffer.from("six").toString("base64") }],
      nextAfter: null,
    }),
    release,
    assertCurrent() {},
  });
  expect(client.ownerYDocApplyAcceptedFrame).toHaveBeenCalledTimes(1);
  expect(release).toHaveBeenCalledWith(binding, 6, expect.any(AbortSignal));
  expect(client.ownerYDocStopRequest).not.toHaveBeenCalled();
});

it("continues past a corrupt Stop and requests moved documents by their saved key", async () => {
  const binding = {
    workspaceId: "workspace",
    mainVersionId: "main",
    objectId: "broken",
    lineageClaimId: "a".repeat(64),
    currentPath: "old.md",
    selectorPaths: ["old.md"],
    restoreFenceGeneration: 7,
  };
  const rows = [binding, { ...binding, objectId: "working", currentPath: "other.md" }].map(
    (binding) => withDocument({ binding, relayDatabaseNamespace: "relay", state: "requested" }),
  );
  const release = vi.fn(async (_request, target) => {
    if (target.objectId === "broken")
      throw new EngineRequestError(1, { code: "INTERNAL", message: "corrupt", retry: "no" });
    return { ...rows[1], state: "released" };
  });
  const request = vi.fn(async (_request, target) =>
    rows.find((row) =>
      typeof target === "string"
        ? row.binding.currentPath === target
        : row.binding.objectId === target.objectId,
    )!,
  );
  const client = {
    ownerYDocStopList: vi.fn(async () => rows),
    ownerYDocStopRequest: request,
    ownerYDocRelease: release,
  } as unknown as EngineClient;
  await expect(
    reconcileOwnerLiveStops({
      client,
      workspaceHandle: "handle",
      release: engineRelease(client),
      workspaceId: "workspace",
      signal: new AbortController().signal,
      assertCurrent() {},
      retire: async () => 0,
    }),
  ).resolves.toBeUndefined();
  expect(request.mock.calls[0]![1]).toEqual(rows[0]!.document);
  expect(release).toHaveBeenCalledTimes(2);
});

it("retains a waiting Stop and retries with the engine's successor binding", async () => {
  let row = {
    binding: {
      workspaceId: "workspace",
      mainVersionId: "main",
      objectId: "object",
      lineageClaimId: "a".repeat(64),
      currentPath: "a.md",
      selectorPaths: ["a.md"],
      restoreFenceGeneration: 7,
    },
    relayDatabaseNamespace: "relay",
    state: "requested",
  };
  const release = vi.fn(async () => ({ ...row, state: "released" }));
  const client = {
    ownerYDocStopList: vi.fn(async () => [withDocument(row)]),
    ownerYDocStopRequest: vi.fn(async () => withDocument(row)),
    ownerYDocRelease: release,
  } as unknown as EngineClient;
  const retire = vi.fn<() => Promise<number | null>>(async () => null);
  const options = {
    client,
    workspaceHandle: "handle",
    release: engineRelease(client),
    workspaceId: "workspace",
    signal: new AbortController().signal,
    assertCurrent() {},
    retire,
  };
  await reconcileOwnerLiveStops(options);
  expect(release).not.toHaveBeenCalled();
  row = { ...row, binding: { ...row.binding, restoreFenceGeneration: 8 } };
  retire.mockResolvedValueOnce(17);
  await reconcileOwnerLiveStops(options);
  expect(retire.mock.calls).toHaveLength(2);
  expect(release).toHaveBeenCalledWith(
    { id: 0, workspace: "handle", deadlineMs: 30_000 },
    row.binding,
    "person",
    { acceptedCursor: 17 },
    options.signal,
  );
});

it("does not retire a Stop cancelled before its document transition runs", async () => {
  const row = {
    binding: {
      workspaceId: "workspace",
      mainVersionId: "main",
      objectId: "object",
      lineageClaimId: "a".repeat(64),
      currentPath: "a.md",
      selectorPaths: ["a.md"],
      restoreFenceGeneration: 7,
    },
    relayDatabaseNamespace: "relay",
    state: "requested",
  };
  const retire = vi.fn(async () => 0);
  const client = {
    ownerYDocStopList: vi
      .fn()
      .mockResolvedValueOnce([withDocument(row)])
      .mockResolvedValueOnce([]),
  } as unknown as EngineClient;
  await reconcileOwnerLiveStops({
    client,
    workspaceHandle: "handle",
    release: engineRelease(client),
    workspaceId: "workspace",
    signal: new AbortController().signal,
    assertCurrent() {},
    retire,
  });
  expect(retire).not.toHaveBeenCalled();
});

// Proves: a release the daemon refuses with a reason it retries leaves the Stop
// waiting, so the desktop neither reports it finished nor reports it failed.
it.each(["owner-stop-conflict", "owner-stop-restore-pending"])(
  "keeps the requested row waiting after the daemon refuses release with %s",
  async (message) => {
    const row = {
      binding: {
        workspaceId: "workspace",
        mainVersionId: "main",
        objectId: "object",
        lineageClaimId: "a".repeat(64),
        currentPath: "a.md",
        selectorPaths: ["a.md"],
        restoreFenceGeneration: 7,
      },
      relayDatabaseNamespace: "relay",
      state: "requested",
    };
    const client = {
      ownerYDocStopList: vi.fn(async () => [withDocument(row)]),
      ownerYDocStopRequest: vi.fn(async () => withDocument(row)),
      ownerYDocRelease: vi.fn(async () => {
        throw new EngineRequestError(1, { code: "CONFLICT", message, retry: "immediate" });
      }),
    } as unknown as EngineClient;
    const onComplete = vi.fn(),
      onError = vi.fn();
    await expect(
      reconcileOwnerLiveStops({
        client,
        workspaceHandle: "handle",
        release: engineRelease(client),
        workspaceId: "workspace",
        signal: new AbortController().signal,
        assertCurrent() {},
        retire: async () => 0,
        onComplete,
        onError,
      }),
    ).resolves.toBeUndefined();
    expect(
      await client.ownerYDocStopList({ id: 0, workspace: "handle", deadlineMs: 30_000 }),
    ).toEqual([withDocument(row)]);
    expect(onComplete).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  },
);

it("retries an unenrolled offline Stop by document key and acknowledges retirement once", async () => {
  const row = {
    binding: null,
    document: { mainVersionId: "main", objectId: "object", currentPath: "old.md" },
    retirementOwed: true,
    relayDatabaseNamespace: "",
    state: "released" as const,
  };
  let owed = true;
  const request = vi.fn(async () => row);
  const ack = vi.fn(async () => {
    owed = false;
  });
  const client = {
    ownerYDocStopList: vi.fn(async () => (owed ? [row] : [])),
    ownerYDocStopRequest: request,
    ownerYDocStopRetired: ack,
    ownerYDocRelease: vi.fn(),
  } as unknown as EngineClient;
  const retire = vi.fn<() => Promise<number | null>>(async () => null);
  const options = {
    client,
    workspaceHandle: "handle",
    release: engineRelease(client),
    workspaceId: "workspace",
    signal: new AbortController().signal,
    assertCurrent() {},
    retire,
  };
  await reconcileOwnerLiveStops(options);
  expect(ack).not.toHaveBeenCalled();
  retire.mockResolvedValue(0);
  await reconcileOwnerLiveStops(options);
  await reconcileOwnerLiveStops(options);
  expect(request).toHaveBeenCalledWith(
    { id: 0, workspace: "handle", deadlineMs: 30_000 },
    row.document,
    options.signal,
  );
  expect(retire).toHaveBeenCalledTimes(2);
  expect(ack).toHaveBeenCalledTimes(1);
  expect(client.ownerYDocRelease).not.toHaveBeenCalled();
});

it("finishes both Stops when the first release is held and only the safe peer materializes", async () => {
  const rows = ["held", "safe"].map((objectId) =>
    withDocument({
      binding: {
        workspaceId: "workspace",
        mainVersionId: "main",
        objectId,
        lineageClaimId: "a".repeat(64),
        currentPath: `${objectId}.md`,
        selectorPaths: [`${objectId}.md`],
        restoreFenceGeneration: 0,
      },
      relayDatabaseNamespace: "relay",
      state: "requested",
    }),
  );
  const retired: string[] = [];
  const released: Array<{ objectId: string; materialized: boolean }> = [];
  const client = {
    ownerYDocStopList: vi.fn(async () => rows),
    ownerYDocStopRequest: vi.fn(async (_request, target) =>
      rows.find((row) => row.document.objectId === target.objectId)!,
    ),
    ownerYDocRelease: vi.fn(async (_request, target) => {
      const result = { objectId: target.objectId, materialized: target.objectId === "safe" };
      released.push(result);
      return {
        ...rows.find((row) => row.document.objectId === target.objectId)!,
        state: "released",
        ...result,
      };
    }),
  } as unknown as EngineClient;
  const complete = vi.fn();
  await expect(
    reconcileOwnerLiveStops({
      client,
      workspaceHandle: "handle",
      release: engineRelease(client),
      workspaceId: "workspace",
      signal: new AbortController().signal,
      assertCurrent() {},
      onComplete: complete,
      retire: async (target) => {
        retired.push(target.objectId);
        return 2;
      },
    }),
  ).resolves.toBeUndefined();

  expect(retired).toEqual(["held", "safe"]);
  expect(released).toEqual([
    { objectId: "held", materialized: false },
    { objectId: "safe", materialized: true },
  ]);
  expect(complete.mock.calls.map(([row]) => row.document.objectId)).toEqual(["held", "safe"]);
});

// A page deleted outside dohc refuses the release's file write after the release committed.
it.each([true, false])(
  "ends a Stop whose release committed before its file write failed (committed: %s)",
  async (committed) => {
    const row = withDocument({
      binding: {
        workspaceId: "workspace",
        mainVersionId: "main",
        objectId: "object",
        lineageClaimId: "a".repeat(64),
        currentPath: "gone.md",
        selectorPaths: ["gone.md"],
        restoreFenceGeneration: 0,
      },
      relayDatabaseNamespace: "relay",
      state: "requested",
    });
    let owed = true;
    const client = {
      ownerYDocStopList: vi.fn(async () => [
        { ...row, retirementOwed: owed, state: owed ? "requested" : "released" },
      ]),
      ownerYDocStopRequest: vi.fn(async () => row),
    } as unknown as EngineClient;
    const release = vi.fn(async () => {
      if (committed) owed = false;
      throw new EngineRequestError(1, {
        code: "CONFLICT",
        message: "conflict-stale-target",
        retry: "no",
      });
    });
    const onError = vi.fn(),
      onComplete = vi.fn();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const options = {
      client,
      workspaceHandle: "handle",
      workspaceId: "workspace",
      signal: new AbortController().signal,
      assertCurrent() {},
      retire: async () => 3,
      release,
      onError,
      onComplete,
    };
    await reconcileOwnerLiveStops(options);
    await reconcileOwnerLiveStops(options);
    if (committed) {
      expect(onComplete).toHaveBeenCalledExactlyOnceWith(row);
      expect(onError).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledOnce();
    } else {
      expect(onComplete).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledTimes(2);
      expect(release).toHaveBeenCalledTimes(2);
    }
  },
);

it("finishes a Stop the server answered with edits-pending on a later pass, without another Stop", async () => {
  const h = pendingStopHarness("workspace", "live.md", "object");
  h.relay.mockImplementation(async (_credentials, _path, init) => {
    if (init?.method === "DELETE") throw liveStopError({ code: "edits-pending" });
    return { ok: true, documents: [{ path: "live.md", objectId: "object", status: "ready" }] };
  });
  await expect(
    h.actions.stop(
      { workspaceId: "workspace", path: "live.md" },
      { workspace: { workspaceId: "workspace" }, assertCurrent() {} },
    ),
  ).rejects.toMatchObject({ name: "LiveStopWaitingError" });
  let released = false;
  const client = {
    ownerYDocStopList: vi.fn(async () => (released || !h.recorded() ? [] : [h.recorded()!])),
    ownerYDocStopRequest: vi.fn(async () => h.recorded()!),
  } as unknown as EngineClient;
  // The server still applies the edits on the first pass and retires the activation on the next.
  const retire = vi
    .fn(async (): Promise<number | null> => 17)
    .mockRejectedValueOnce(new Error("dohc could not stop live editing. Try again."));
  const release = vi.fn(async () => {
    released = true;
  });
  const onError = vi.fn(),
    onComplete = vi.fn();
  const options = {
    client,
    workspaceHandle: "handle",
    workspaceId: "workspace",
    signal: new AbortController().signal,
    assertCurrent() {},
    retire,
    release,
    onError,
    onComplete,
  };
  await reconcileOwnerLiveStops(options);
  expect(onError).toHaveBeenCalledOnce();
  expect(release).not.toHaveBeenCalled();
  await reconcileOwnerLiveStops(options);
  await reconcileOwnerLiveStops(options);
  expect(retire).toHaveBeenCalledTimes(2);
  expect(release).toHaveBeenCalledExactlyOnceWith(h.recorded()!.binding, 17, options.signal);
  expect(onComplete).toHaveBeenCalledOnce();
  expect(h.ownerLiveStop.mock.calls.map((call) => call[1])).toEqual(["request"]);
});

it("brings a note whose hosting ended up to the server's last save, then releases it", async () => {
  const draft = (objectId: string) => ({
    binding: {
      workspaceId: "workspace",
      mainVersionId: "main",
      objectId,
      lineageClaimId: "a".repeat(64),
      currentPath: `${objectId}.md`,
      selectorPaths: [`${objectId}.md`],
      restoreFenceGeneration: 0,
    },
    relayDatabaseNamespace: "relay",
  });
  const [listed, hosted, ended, stopping] = ["listed", "hosted", "ended", "stopping"].map(draft);
  const update = (text: string) => Buffer.from(text).toString("base64");
  const pages: Record<number, unknown> = {
    10: {
      ok: true,
      acceptedCursor: 14,
      rows: [
        { journalCursor: 9, update: update("old") },
        { journalCursor: 12, update: update("twelve") },
      ],
      nextAfter: 12,
    },
    12: {
      ok: true,
      acceptedCursor: 14,
      rows: [{ journalCursor: 14, rowsThrough: 13, update: update("fourteen") }],
      nextAfter: null,
    },
  };
  const journal = vi.fn(async (binding: { objectId: string }, after: number) =>
    binding.objectId === "ended" ? (pages[after] as never) : ("not-retired" as const),
  );
  const applied: unknown[] = [];
  const client = {
    ownerYDocListDrafts: vi.fn(async () => ({
      drafts: [listed, hosted, ended, stopping],
      next: null,
    })),
    ownerYDocStopList: vi.fn(async () => [
      { ...withDocument(stopping!), state: "requested", retirementOwed: true },
    ]),
    ownerYDocReadState: vi.fn(async () => ({
      revision: 3,
      acceptedCursor: 10,
      nativeHeadSequence: 4,
      stateVector: Buffer.of(0),
    })),
    ownerYDocApplyAcceptedFrame: vi.fn(async (_request, input) => {
      applied.push({
        after: input.previousAcceptedCursor,
        cursor: input.journalCursor,
        rowsThrough: input.rowsThrough,
        text: Buffer.from(input.updateBytes).toString(),
      });
      return {
        revision: input.expectedRevision + 1,
        acceptedCursor: input.journalCursor,
        nativeHeadSequence: input.expectedNativeHeadSequence,
      };
    }),
    ownerYDocStopRequest: vi.fn(async (_request, document) => ({
      ...withDocument(ended!),
      document,
      state: "requested",
      retirementOwed: false,
    })),
  } as unknown as EngineClient;
  const release = vi.fn(async () => ({
    ...withDocument(ended!),
    state: "released",
    retirementOwed: false,
    materialized: true,
  }));
  await releaseRetiredOwnerNotes({
    client,
    workspaceHandle: "handle",
    workspaceId: "workspace",
    signal: new AbortController().signal,
    listed: new Set(["listed"]),
    journal,
    release,
    assertCurrent() {},
  });
  // Neither the listed note nor one this computer is stopping asks for its saves.
  expect(journal.mock.calls.map(([binding, after]) => [binding.objectId, after])).toEqual([
    ["hosted", 10],
    ["ended", 10],
    ["ended", 12],
  ]);
  expect(applied).toEqual([
    { after: 10, cursor: 12, rowsThrough: undefined, text: "twelve" },
    { after: 12, cursor: 14, rowsThrough: 13, text: "fourteen" },
  ]);
  // Only the ended note records a Stop, as one the server already retired.
  expect(client.ownerYDocStopRequest).toHaveBeenCalledTimes(1);
  expect(vi.mocked(client.ownerYDocStopRequest).mock.calls[0]!.slice(1)).toEqual([
    { mainVersionId: "main", objectId: "ended", currentPath: "ended.md" },
    expect.any(AbortSignal),
    { retired: true },
  ]);
  expect(release).toHaveBeenCalledTimes(1);
  expect(release).toHaveBeenCalledWith(ended!.binding, 14, expect.any(AbortSignal));
});

it("waits for the next pass while the server is still retiring a stopped note", async () => {
  const row = {
    ...withDocument({
      binding: {
        workspaceId: "workspace",
        mainVersionId: "main",
        objectId: "object",
        lineageClaimId: "a".repeat(64),
        currentPath: "a.md",
        selectorPaths: ["a.md"],
        restoreFenceGeneration: 0,
      },
    }),
    relayDatabaseNamespace: "relay",
    state: "requested",
  };
  const client = {
    ownerYDocStopList: vi.fn(async () => [row]),
    ownerYDocStopRequest: vi.fn(async () => row),
  } as unknown as EngineClient;
  const onError = vi.fn(),
    onComplete = vi.fn();
  await reconcileOwnerLiveStops({
    client,
    workspaceHandle: "handle",
    workspaceId: "workspace",
    signal: new AbortController().signal,
    assertCurrent() {},
    retire: async () => 14,
    release: async () => {
      throw new OwnerJournalPending();
    },
    onError,
    onComplete,
  });
  expect(onError).not.toHaveBeenCalled();
  expect(onComplete).not.toHaveBeenCalled();
});
