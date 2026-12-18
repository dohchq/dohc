import { expect, it, vi } from "vitest";
import { type EngineClient } from "@dohc/workspace-engine-client/daemon";
import { reconcileOwnerLiveStops, releaseRetiredOwnerNotes } from "./ownerLiveStop";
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
