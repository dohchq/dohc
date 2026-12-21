import { sha256Hex } from "@dohc/workspace-core/hash";
import { afterEach, expect, it } from "vitest";
import { closeTestStorages, testStorage } from "../testing";
import type { StorageContext } from "./context";
import { SyncRelayQuotaExceededError } from "./errors";
import {
  FilePartsError,
  type FileParts,
  stageFilePartsInTransaction,
  verifyFilePartsInTransaction,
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
  const stage = (input: FileParts, at = 100) =>
    storage.tx(() => stageFilePartsInTransaction(storage.db, "w", input, at));
  const verify = (input: FileParts) =>
    storage.tx(() => verifyFilePartsInTransaction(storage.db, "w", input));
  const collect = (nowMs: number) => storage.collectUnreferencedBlobs("w", { nowMs });
  return { storage, put, stage, verify, collect };
}

it("inventory alone lets parts expire, staging renews grace only until the new deadline", async () => {
  const { storage, put, collect, stage, verify } = await fixture();
  const input = file(block, tail);
  put(block);
  put(tail);
  expect(storage.missingBlobs("w", input.partSha256s)).toEqual([]);
  expect((await collect(101)).removed).toBe(2);
  put(block);
  put(tail, "other");
  expect(stage(input)).toEqual([sha256Hex(tail)]);
  expect(() => verify(input)).toThrow(expect.objectContaining({ reason: "missing" }));
  put(tail);
  expect(stage(input)).toEqual([]);
  const changes = () => storage.db.prepare("SELECT total_changes() AS n").get()?.n;
  const before = changes();
  stage(input, 100);
  stage(input, 99);
  expect(changes()).toBe(before);
  expect((await collect(199)).removed).toBe(0);
  verify(input);
  expect((await collect(200)).removed).toBe(2);
  expect(() => verify(input)).toThrow(expect.objectContaining({ reason: "missing" }));
  expect((await storage.collectUnreferencedBlobs("other", { nowMs: 101 })).removed).toBe(1);
});

it("renews parts already selected by a running collection", async () => {
  const { storage, put, collect, stage, verify } = await fixture();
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
  expect(stage(input, 101)).toEqual([]);
  expect((await sweep).removed).toBe(200);
  verify(input);
});

it("allows repeated positions at quota without materializing or charging a raw file", async () => {
  const { storage, put, stage, verify } = await fixture(100, block.length);
  const input = file(block, block);
  expect(stage(input)).toEqual([sha256Hex(block)]);
  put(block);
  expect(put(block).alreadyHad).toBe(true);
  expect(stage(input)).toEqual([]);
  verify(input);
  expect(storage.getBlob("w", input.sha256)).toBeNull();
  expect(() => put(tail)).toThrow(SyncRelayQuotaExceededError);
  expect(workspaceUsageBytes(storage, "w")).toBe(block.length);
});

it("requires the actual ordered parts even when the raw whole file exists", async () => {
  const { put, verify, stage, storage } = await fixture();
  const second = Buffer.alloc(block.length, 2);
  const input = file(block, second);
  put(Buffer.concat([block, second]));
  expect(stage(input)).toEqual(input.partSha256s);
  expect(() => verify(input)).toThrow(expect.objectContaining({ reason: "missing" }));
  put(block);
  put(second);
  verify(input);
  expect(() => verify({ ...input, partSha256s: input.partSha256s.toReversed() })).toThrow(
    expect.objectContaining({ reason: "invalid" }),
  );
  storage.db
    .prepare("UPDATE sync_relay_blobs SET content=? WHERE sha256=?")
    .run(second, sha256Hex(block));
  expect(() => verify(input)).toThrow(expect.objectContaining({ reason: "corrupt" }));
  expect(sha256Hex(storage.getBlob("w", input.sha256)!)).toBe(input.sha256);
});

it("refuses damaged rows instead of asking for an upload that cannot repair them", async () => {
  const { storage, put, stage, verify, collect } = await fixture();
  const input = file(block, tail);
  put(block);
  put(tail);
  for (const [bytes, length, created] of [
    ["tail", 4, 1],
    [tail, 3, 1],
    [tail, "bad", 1],
    [tail, 4, "bad"],
    [block, 4, 1],
  ]) {
    storage.db
      .prepare("UPDATE sync_relay_blobs SET content=?,byte_length=?,created_at_ms=? WHERE sha256=?")
      .run(bytes, length, created, sha256Hex(tail));
    for (const check of [stage, verify])
      expect(() => check(input)).toThrow(expect.objectContaining({ reason: "corrupt" }));
  }
  expect((await collect(101)).removed).toBe(2);
});

it("rejects a valid stored part in a slot of the wrong size before renewing anything", async () => {
  const { put, stage, verify, collect } = await fixture();
  const input = file(block, tail);
  put(block);
  put(tail);
  const wrongSize = { ...input, byteLength: input.byteLength + 1 };
  for (const check of [stage, verify])
    expect(() => check(wrongSize)).toThrow(expect.objectContaining({ reason: "invalid" }));
  expect((await collect(101)).removed).toBe(2);
});

it("reports invalid coordinates consistently", async () => {
  const { storage, stage } = await fixture();
  const input = file(block, tail);
  const invalid = expect.objectContaining({ name: "FilePartsError", reason: "invalid" });
  for (const at of [-1, 1.5, NaN]) expect(() => stage(input, at)).toThrow(invalid);
  expect(() => storage.tx(() => verifyFilePartsInTransaction(storage.db, "", input))).toThrow(
    invalid,
  );
  expect(() => stage(JSON.parse("null"))).toThrow(FilePartsError);
});

it("rejects inconsistent geometry and unbounded work before refreshing any part", async () => {
  const { stage, verify, collect, put } = await fixture();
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
    for (const check of [stage, verify])
      expect(() => check(invalid)).toThrow(expect.objectContaining({ reason: "invalid" }));
  }
  expect(() => stage({ ...input, partSha256s: new Array<string>(65) })).toThrow(
    /65 parts.*64 parts/,
  );
  expect(() => stage({ ...input, byteLength: 67108865 })).toThrow(/67108865 bytes.*67108864 bytes/);
  expect((await collect(101)).removed).toBe(1);
});

it("keeps renewal and verification inside the caller's transaction", async () => {
  const { storage, put, collect } = await fixture();
  const input = file(block, tail);
  put(block);
  put(tail);
  const stage = () => stageFilePartsInTransaction(storage.db, "w", input, 100);
  const verify = () => verifyFilePartsInTransaction(storage.db, "w", input);
  expect(stage).toThrow(/transaction/);
  expect(verify).toThrow(/transaction/);
  expect(() =>
    storage.tx(() => {
      stage();
      verify();
      throw new Error("interrupted");
    }),
  ).toThrow("interrupted");
  expect((await collect(101)).removed).toBe(2);
});

it("cannot promise retention when grace is zero", async () => {
  const { put, stage, collect, verify } = await fixture(0);
  const input = file(block, tail);
  put(block);
  put(tail);
  expect(stage(input)).toEqual([]);
  expect((await collect(100)).removed).toBe(2);
  expect(() => verify(input)).toThrow(expect.objectContaining({ reason: "missing" }));
});
