import { createHash } from "node:crypto";
import { closeSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { createDatasetBlobStore, moveInlineDatasetFiles } from "./dataset-blobs.js";

vi.mock("node:fs", async (load) => {
  const fs = await load<typeof import("node:fs")>();
  return { ...fs, closeSync: vi.fn(fs.closeSync) };
});

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const read = async (chunks: AsyncIterable<Uint8Array>) => {
  const parts: Uint8Array[] = [];
  for await (const chunk of chunks) parts.push(chunk);
  return Buffer.concat(parts);
};
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 1, 2]);

async function store(refs = new Set<string>(), busy = { now: false }) {
  const root = await mkdtemp(join(tmpdir(), "dataset-blobs-"));
  roots.push(root);
  const blobs = createDatasetBlobStore({
    root,
    referenced: (workspaceId, sha256) => refs.has(`${workspaceId}/${sha256}`),
    workspaces: () => [...refs].map((ref) => ref.split("/")[0]!),
    busy: () => busy.now,
  });
  const path = (workspaceId: string, sha256: string) =>
    join(root, sha(workspaceId), sha256.slice(0, 2), sha256);
  const exists = (file: string) => statSync(file, { throwIfNoEntry: false }) !== undefined;
  return { root, blobs, refs, busy, path, exists };
}

it("names synced bytes by their hash under the workspace before the caller commits", async () => {
  const f = await store();
  const blob = await f.blobs.write("w", [PNG.subarray(0, 5), PNG.subarray(5)], {
    maxBytes: 64,
    contentType: "image/png",
  });
  expect(blob).toMatchObject({ sha256: sha(PNG), byteLength: PNG.byteLength });
  // The bytes are at their final name when write resolves, before any row names them.
  const file = f.path("w", blob.sha256);
  expect(f.exists(file)).toBe(true);
  if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readdirSync(join(f.root, "tmp"))).toEqual([]);
  expect(await read(f.blobs.open("w", blob))).toEqual(PNG);
  f.refs.add(`w/${blob.sha256}`);
  blob.release();
  expect(f.exists(file)).toBe(true);
});

it("refuses mismatched content from its first 16 bytes without reading the rest", async () => {
  const f = await store();
  let pulled = 0;
  function* source() {
    for (let n = 0; n < 8; n++) {
      pulled++;
      yield Buffer.alloc(1024, 1);
    }
  }
  await expect(
    f.blobs.write("w", source(), { maxBytes: 1 << 20, contentType: "image/png" }),
  ).rejects.toThrow("File content does not match its type.");
  expect(pulled).toBe(1);
  expect(readdirSync(join(f.root, "tmp"))).toEqual([]);
});

it("refuses bytes past the limit or unlike the expected file, leaving nothing behind", async () => {
  const f = await store();
  await expect(f.blobs.write("w", [Buffer.alloc(65)], { maxBytes: 64 })).rejects.toThrow("exceeds");
  await expect(
    f.blobs.write("w", [PNG], {
      maxBytes: 64,
      expected: { sha256: sha("other"), byteLength: PNG.byteLength },
    }),
  ).rejects.toThrow("integrity");
  expect(readdirSync(join(f.root, "tmp"))).toEqual([]);
  expect(readdirSync(f.root)).toEqual(["tmp"]);
});

it("keeps bytes between write and commit, then unlinks them only when no committed row names them", async () => {
  const f = await store();
  const blob = await f.blobs.write("w", [PNG], { maxBytes: 64 });
  const file = f.path("w", blob.sha256);
  // A concurrent delete's collection runs while the upload has not committed yet.
  await f.blobs.collect("w");
  expect(f.exists(file)).toBe(true);
  // The upload's transaction failed: release unlinks bytes no row names.
  blob.release();
  expect(f.exists(file)).toBe(false);
});

it("never unlinks during a transaction, whose deletes may still roll back", async () => {
  const f = await store();
  const kept = await f.blobs.write("w", [PNG], { maxBytes: 64 });
  f.busy.now = true;
  kept.release();
  f.blobs.unlinkUnreferenced("w", [kept.sha256]);
  await f.blobs.collect("w");
  expect(f.exists(f.path("w", kept.sha256))).toBe(true);
  f.busy.now = false;
  f.blobs.unlinkUnreferenced("w", [kept.sha256]);
  expect(f.exists(f.path("w", kept.sha256))).toBe(false);
});

it("scopes bytes to their workspace: one workspace's delete leaves another's copy", async () => {
  const f = await store();
  const a = await f.blobs.write("a", [PNG], { maxBytes: 64 });
  const b = await f.blobs.write("b", [PNG], { maxBytes: 64 });
  f.refs.add(`b/${b.sha256}`);
  a.release();
  b.release();
  expect(f.exists(f.path("a", a.sha256))).toBe(false);
  expect(f.exists(f.path("b", b.sha256))).toBe(true);
  expect(() => f.blobs.open("a", a)).toThrow("unavailable");
});

it("cleans only the workspace it names, so another's first upload committing meanwhile keeps its bytes", async () => {
  const f = await store();
  const other = await f.blobs.write("other", [PNG], { maxBytes: 64 });
  const cleaning = f.blobs.collect("w");
  f.refs.add(`other/${other.sha256}`);
  other.release();
  await cleaning;
  expect(f.exists(f.path("other", other.sha256))).toBe(true);
});

it("publishes identical bytes uploaded at once a single time, and every upload succeeds", async () => {
  const f = await store();
  for (let round = 0; round < 10; round++) {
    const bytes = Buffer.alloc(64 * 1024, round);
    const blobs = await Promise.all(
      Array.from({ length: 8 }, () => f.blobs.write("w", [bytes], { maxBytes: bytes.byteLength })),
    );
    expect(new Set(blobs.map((blob) => blob.sha256)).size).toBe(1);
    expect(f.exists(f.path("w", sha(bytes)))).toBe(true);
  }
  expect(readdirSync(join(f.root, "tmp"))).toEqual([]);
});

it("sweeps crash residue at startup: temp parts and bytes no row names", async () => {
  const f = await store();
  const kept = await f.blobs.write("w", [PNG], { maxBytes: 64 });
  f.refs.add(`w/${kept.sha256}`);
  kept.release();
  // A crash after rename and before commit, and one mid-write.
  const orphan = await f.blobs.write("w", [Buffer.from("orphan")], { maxBytes: 64 });
  const gone = await f.blobs.write("gone", [Buffer.from("gone")], { maxBytes: 64 });
  writeFileSync(join(f.root, "tmp", "crashed.part"), "partial");
  const restarted = createDatasetBlobStore({
    root: f.root,
    referenced: (workspaceId, sha256) => f.refs.has(`${workspaceId}/${sha256}`),
    workspaces: () => ["w"],
    busy: () => false,
  });
  await restarted.sweep();
  expect(f.exists(f.path("w", kept.sha256))).toBe(true);
  expect(f.exists(f.path("w", orphan.sha256))).toBe(false);
  expect(f.exists(f.path("gone", gone.sha256))).toBe(false);
  expect(f.exists(join(f.root, "tmp"))).toBe(false);
});

it("streams bytes in 1 MiB chunks and refuses changed bytes", async () => {
  const f = await store();
  const big = Buffer.alloc(3 * 1024 * 1024 + 5, 7);
  const blob = await f.blobs.write("w", [big], { maxBytes: big.byteLength });
  const chunks: number[] = [];
  for await (const chunk of f.blobs.open("w", blob)) chunks.push(chunk.byteLength);
  expect(Math.max(...chunks)).toBeLessThanOrEqual(1024 * 1024);
  expect(chunks.reduce((a, b) => a + b)).toBe(big.byteLength);
  writeFileSync(f.path("w", blob.sha256), Buffer.alloc(big.byteLength, 8));
  await expect(async () => {
    for await (const _ of f.blobs.open("w", blob));
  }).rejects.toThrow("integrity");
});

it("opens the bytes when called, so they stay readable after an unlink", async () => {
  const f = await store();
  const big = Buffer.alloc(2 * 1024 * 1024 + 3, 5);
  const blob = await f.blobs.write("w", [big], { maxBytes: big.byteLength });
  const opened = f.blobs.open("w", blob);
  unlinkSync(f.path("w", blob.sha256));
  const chunks: Uint8Array[] = [];
  for await (const chunk of opened) chunks.push(chunk);
  expect(Buffer.concat(chunks)).toEqual(big);
  expect(() => f.blobs.open("w", blob)).toThrow("This Collection file is unavailable.");
});

it("holds the last chunk back until the bytes match their hash", async () => {
  const f = await store();
  const big = Buffer.alloc(2 * 1024 * 1024 + 3, 5);
  const blob = await f.blobs.write("w", [big], { maxBytes: big.byteLength });
  big[big.byteLength - 1] = 6;
  writeFileSync(f.path("w", blob.sha256), big);
  let sent = 0;
  await expect(async () => {
    for await (const chunk of f.blobs.open("w", blob)) sent += chunk.byteLength;
  }).rejects.toThrow("integrity");
  expect(sent).toBe(2 * 1024 * 1024);
});

it("closes the file when the reader stops before the first chunk", async () => {
  const f = await store();
  const blob = await f.blobs.write("w", [PNG], { maxBytes: 64 });
  const closed = vi.mocked(closeSync).mock.calls.length;
  const opened = f.blobs.open("w", blob);
  await opened.return!();
  expect(vi.mocked(closeSync).mock.calls.length).toBe(closed + 1);
  expect(await opened.next()).toEqual({ done: true, value: undefined });
});

it("moves bytes an older store kept inline, then drops the column, once", async () => {
  const f = await store();
  const db = new DatabaseSync(":memory:");
  db.exec(
    "CREATE TABLE files(workspace_id TEXT NOT NULL,metadata TEXT NOT NULL,content BLOB NOT NULL) STRICT",
  );
  db.prepare("INSERT INTO files VALUES(?,?,?)").run(
    "w",
    JSON.stringify({ sha256: sha(PNG), byteLength: PNG.byteLength }),
    PNG,
  );
  f.refs.add(`w/${sha(PNG)}`);
  const transaction = (work: () => void) => {
    db.exec("BEGIN");
    work();
    db.exec("COMMIT");
  };
  await moveInlineDatasetFiles(db, "files", f.blobs, transaction);
  await moveInlineDatasetFiles(db, "files", f.blobs, transaction);
  expect(
    db
      .prepare("PRAGMA table_info(files)")
      .all()
      .map((column) => column.name),
  ).toEqual(["workspace_id", "metadata"]);
  expect(await read(f.blobs.open("w", { sha256: sha(PNG), byteLength: PNG.byteLength }))).toEqual(
    PNG,
  );
});
