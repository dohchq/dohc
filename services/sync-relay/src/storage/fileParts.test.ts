import { sha256Hex } from "@dohc/workspace-core/hash";
import { afterEach, expect, it, vi } from "vitest";
import { closeTestStorages, testStorage } from "../testing";
import type { StorageContext } from "./context";
import {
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

async function fixture() {
  const storage = (await testStorage({ blobGraceMs: 100 })) as StorageContext;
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
