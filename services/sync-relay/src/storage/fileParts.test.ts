import { sha256Hex } from "@dohc/workspace-core/hash";
import { afterEach, expect, it, vi } from "vitest";
import { closeTestStorages, testStorage } from "../testing";
import type { StorageContext } from "./context";
import { SyncRelayQuotaExceededError } from "./errors";
import {
  FilePartsError,
  type FileParts,
  damagedFileParts,
  missingFileParts,
  renewFileParts,
  snapshotFileParts,
} from "./fileParts";
import { workspaceUsageBytes } from "./workspaces";

afterEach(closeTestStorages);

const block = Buffer.alloc(1024 * 1024, 1);
const tail = Buffer.from("tail");

function file(...parts: Buffer[]) {
  const bytes = Buffer.concat(parts);
  return { sha256: sha256Hex(bytes), byteLength: bytes.length, partSha256s: parts.map(sha256Hex) };
}

async function fixture(blobGraceMs = 100, workspaceQuotaBytes?: number) {
  const storage = (await testStorage({ blobGraceMs, workspaceQuotaBytes })) as StorageContext;
  for (const workspaceId of ["w", "other"])
    storage.workspaces.claim({ workspaceId, ownerUserId: "owner", createdAtMs: 0 });
  const put = (content: Buffer, workspaceId = "w") =>
    storage.putBlob({ workspaceId, sha256: sha256Hex(content), content, createdAtMs: 1 });
  const missing = (input: FileParts) =>
    missingFileParts(storage.db, "w", snapshotFileParts("w", input));
  const renew = (input: FileParts, at = 100) => renewFileParts(storage, "w", input.partSha256s, at);
  const collect = (nowMs: number) => storage.collectUnreferencedBlobs("w", { nowMs });
  const damaged = (input: FileParts) => damagedFileParts(storage.db, "w", input);
  return { storage, put, missing, renew, damaged, collect };
}

it("asking what is missing lets parts expire, renewal keeps them only until the new deadline", async () => {
  const { storage, put, collect, missing, renew } = await fixture();
  const input = file(block, tail);
  put(block);
  put(tail);
  expect(missing(input)).toEqual([]);
  expect((await collect(101)).removed).toBe(2);
  put(block);
  put(tail, "other");
  expect(missing(input)).toEqual([sha256Hex(tail)]);
  put(tail);
  expect(missing(input)).toEqual([]);
  const renewedAt = () =>
    storage.db
      .prepare("SELECT created_at_ms AS at FROM sync_relay_blobs WHERE workspace_id='w'")
      .all()
      .map((row) => row.at);
  // A renewal writes the whole part again, so one with half its grace left waits.
  // Each one goes through the write owner, so a reader of the file sees the change.
  const writes = vi.spyOn(storage, "quietTx");
  await renew(input, 51);
  expect(renewedAt()).toEqual([1, 1]);
  expect(writes).toHaveBeenCalledTimes(0);
  await renew(input, 100);
  expect(writes).toHaveBeenCalledTimes(2);
  await renew(input, 99);
  expect(renewedAt()).toEqual([100, 100]);
  expect((await collect(199)).removed).toBe(0);
  expect((await collect(200)).removed).toBe(2);
  expect(missing(input)).toEqual(input.partSha256s);
  expect((await storage.collectUnreferencedBlobs("other", { nowMs: 101 })).removed).toBe(1);
});

it("renews parts already selected by a running collection, or asks for them again", async () => {
  const { storage, put, collect, missing, renew } = await fixture();
  const input = file(block, tail);
  put(block);
  put(tail);
  // Sort a full batch of unrelated candidates before either part.
  storage.tx(() => {
    const insert = storage.db.prepare("INSERT INTO sync_relay_blobs VALUES ('w', ?, 1, x'00', 1)");
    for (let i = 0; i < 200; i++) insert.run(i.toString(16).padStart(64, "0"));
  });
  const sweep = collect(101);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(workspaceUsageBytes(storage, "w")).toBe(input.byteLength);
  await renew(input, 101);
  // The sweep may reach the second part between the two renewals.
  const { removedSha256s } = await sweep;
  const taken = input.partSha256s.filter((id) => removedSha256s.includes(id));
  expect(taken.length).toBeLessThan(2);
  expect(missing(input)).toEqual(taken);
});

it("allows repeated positions at quota without materializing or charging a raw file", async () => {
  const { storage, put, missing } = await fixture(100, block.length);
  const input = file(block, block);
  expect(missing(input)).toEqual([sha256Hex(block)]);
  put(block);
  expect(put(block).alreadyHad).toBe(true);
  expect(missing(input)).toEqual([]);
  expect(storage.getBlob("w", input.sha256)).toBeNull();
  expect(() => put(tail)).toThrow(SyncRelayQuotaExceededError);
  expect(workspaceUsageBytes(storage, "w")).toBe(block.length);
});

it("requires the actual ordered parts even when the raw whole file exists", async () => {
  const { put, missing, damaged, storage } = await fixture();
  const second = Buffer.alloc(block.length, 2);
  const input = file(block, second);
  put(Buffer.concat([block, second]));
  expect(missing(input)).toEqual(input.partSha256s);
  put(block);
  put(second);
  expect(missing(input)).toEqual([]);
  expect(await damaged(input)).toEqual([]);
  await expect(
    damaged({ ...input, partSha256s: input.partSha256s.toReversed() }),
  ).rejects.toMatchObject({ reason: "invalid" });
  storage.db
    .prepare("UPDATE sync_relay_blobs SET content=? WHERE sha256=?")
    .run(second, sha256Hex(block));
  expect(await damaged(input)).toEqual([sha256Hex(block)]);
  expect(sha256Hex(storage.getBlob("w", input.sha256)!)).toBe(input.sha256);
});

it("asks for a damaged part again and replaces its bytes", async () => {
  const { storage, put, missing, damaged } = await fixture();
  const input = file(block, tail);
  const usage = () => workspaceUsageBytes(storage, "w");
  put(block);
  put(tail);
  const before = usage();
  // Only bytes of the right length need reading to be found out.
  for (const bytes of ["tail", Buffer.from("tale"), Buffer.from("t"), block]) {
    storage.db
      .prepare("UPDATE sync_relay_blobs SET content=? WHERE sha256=?")
      .run(bytes, sha256Hex(tail));
    expect([...new Set([...missing(input), ...(await damaged(input))])]).toEqual([sha256Hex(tail)]);
    expect(put(tail)).toEqual({ byteLength: tail.length, alreadyHad: false });
    expect(missing(input)).toEqual([]);
    expect(await damaged(input)).toEqual([]);
    expect(storage.getBlob("w", sha256Hex(tail))).toEqual(tail);
    expect(usage()).toBe(before);
  }
  // The recorded length can be the damaged part of the row.
  storage.db
    .prepare("UPDATE sync_relay_blobs SET byte_length=99 WHERE sha256=?")
    .run(sha256Hex(tail));
  expect(missing(input)).toEqual([sha256Hex(tail)]);
  expect(put(tail).alreadyHad).toBe(false);
  expect(missing(input)).toEqual([]);
  expect((await storage.collectUnreferencedBlobs("w", { nowMs: 101 })).removed).toBe(2);
  expect(usage()).toBe(0);
});

it("rejects a valid stored part in a slot of the wrong size", async () => {
  const { put, missing, collect } = await fixture();
  const input = file(block, tail);
  put(block);
  put(tail);
  const wrongSize = { ...input, byteLength: input.byteLength + 1 };
  expect(() => missing(wrongSize)).toThrow(expect.objectContaining({ reason: "invalid" }));
  expect((await collect(101)).removed).toBe(2);
});

it("reports invalid coordinates consistently", async () => {
  const { missing } = await fixture();
  const input = file(block, tail);
  const invalid = expect.objectContaining({ name: "FilePartsError", reason: "invalid" });
  expect(() => snapshotFileParts("", input)).toThrow(invalid);
  expect(() => missing(JSON.parse("null"))).toThrow(FilePartsError);
});

it("rejects inconsistent geometry and unbounded work", async () => {
  const { missing, collect, put } = await fixture();
  const input = file(block, tail);
  const [first, last] = input.partSha256s;
  put(block);
  for (const invalid of [
    file(block),
    { ...input, sha256: input.sha256.toUpperCase() },
    { ...input, byteLength: 1.5 },
    { ...input, partSha256s: [first, first] },
    { ...input, partSha256s: [first, last.toUpperCase()] },
    { ...input, partSha256s: new Array<string>(2) },
    { ...input, partSha256s: [first] },
  ]) {
    expect(() => missing(invalid)).toThrow(expect.objectContaining({ reason: "invalid" }));
  }
  expect(() => missing({ ...input, partSha256s: new Array<string>(65) })).toThrow(
    /65 parts.*64 parts/,
  );
  expect(() => missing({ ...input, byteLength: 67108865 })).toThrow(
    /67108865 bytes.*67108864 bytes/,
  );
  expect((await collect(101)).removed).toBe(1);
});

it("cannot promise retention when grace is zero", async () => {
  const { put, missing, renew, collect } = await fixture(0);
  const input = file(block, tail);
  put(block);
  put(tail);
  await renew(input);
  expect(missing(input)).toEqual([]);
  expect((await collect(100)).removed).toBe(2);
  expect(missing(input)).toEqual(input.partSha256s);
});
