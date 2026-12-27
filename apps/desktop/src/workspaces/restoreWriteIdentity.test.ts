import { expect, it, vi } from "vitest";
import type { VersionedTextMoment } from "@dohc/workspace-contracts/engine";
import { findRestoreReceipt, restoreReceiptOf, restoreRequestId } from "./restoreWriteIdentity";

it("finds a deleted binary's keyed restore on its new object without matching another session", async () => {
  const original: VersionedTextMoment = {
    id: "deleted",
    workspaceId: "workspace",
    versionId: "main",
    objectId: "old-object",
    path: "image.png",
    recordedAtMs: 1,
    operation: "delete",
    metadata: { origin: "api" },
    payload: {
      before: { path: "image.png", text: "", contentKind: "binary" },
      after: { path: "image.png", text: "" },
    },
  };
  const key = restoreRequestId("session", original.id);
  const saved = {
    ...original,
    id: "restored",
    objectId: "new-object",
    operation: "write" as const,
    metadata: { origin: "restore" as const, correlationId: key },
  };
  const engine = {
    publicationApplied: async () => true,
    readTextFile: async () => ({
      objectId: saved.objectId,
      versionId: "main",
      path: "image.png",
      text: "",
      updatedAtMs: 1,
      latestMomentId: saved.id,
      metadata: saved.metadata,
    }),
    listMoments: async (input: { objectId?: string }) => ({
      moments: (input.objectId === original.objectId ? [original] : [saved]).map((moment) => ({
        ...moment,
        momentOrder: 1,
      })),
      nextBeforeMomentOrder: null,
      latestMomentOrder: 1,
    }),
  };
  expect(await findRestoreReceipt(engine, original, key)).toMatchObject({
    restoredMomentId: "restored",
  });
  expect(
    restoreReceiptOf(saved, original, restoreRequestId("other-session", original.id)),
  ).toBeNull();
  expect(restoreReceiptOf({ ...saved, versionId: "other-version" }, original, key)).toBeNull();
  expect(
    restoreReceiptOf(
      saved,
      {
        ...original,
        operation: "write",
        payload: {
          ...original.payload,
          before: { ...original.payload.before!, contentKind: "text" },
        },
      },
      key,
    ),
  ).toBeNull();
});

it("adopts a keyed restore only once its publication is confirmed", async () => {
  const original: VersionedTextMoment = {
    id: "edited",
    workspaceId: "workspace",
    versionId: "main",
    objectId: "object",
    path: "note.txt",
    recordedAtMs: 1,
    operation: "write",
    metadata: { origin: "api" },
    payload: {
      before: { path: "note.txt", text: "original" },
      after: { path: "note.txt", text: "current" },
    },
  };
  const key = restoreRequestId("session", original.id);
  const saved = {
    ...original,
    id: "restored",
    metadata: { origin: "restore" as const, correlationId: key },
  };
  const publicationApplied = vi.fn(async () => false);
  const engine = {
    publicationApplied,
    readTextFile: async () => null,
    listMoments: async () => ({
      moments: [
        { ...saved, momentOrder: 2 },
        { ...original, momentOrder: 1 },
      ],
      nextBeforeMomentOrder: null,
      latestMomentOrder: 2,
    }),
  };
  expect(await findRestoreReceipt(engine, original, key)).toBeNull();
  const undo = { requireSettled: true };
  const withNewerRow = (syncRecordOnly: boolean) => ({
    ...engine,
    listMoments: async ({ beforeMomentOrder }: { beforeMomentOrder?: number }) =>
      beforeMomentOrder === undefined
        ? {
            moments: [{ ...original, id: "newer", momentOrder: 3, syncRecordOnly }],
            nextBeforeMomentOrder: 3,
            latestMomentOrder: 3,
          }
        : engine.listMoments(),
  });
  await expect(findRestoreReceipt(withNewerRow(true), original, key, undo)).rejects.toThrow(
    original.path,
  );
  expect(await findRestoreReceipt(withNewerRow(false), original, key, undo)).toBeNull();
  expect(await findRestoreReceipt(engine, original, "unwritten", undo)).toBeNull();
  expect(publicationApplied).toHaveBeenCalledWith({
    workspaceId: "workspace",
    requestId: key,
    momentId: "restored",
  });
  publicationApplied.mockResolvedValue(true);
  expect(await findRestoreReceipt(engine, original, key)).toEqual({
    path: "note.txt",
    restoredMomentId: "restored",
    restored: "text",
  });
});
