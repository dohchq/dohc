import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import {
  copyFile,
  mkdir,
  open,
  rename,
  rm,
  stat,
  statfs,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { datasetBlobPath } from "@dohc/app-backend-runtime/dataset-blobs";

/** One manifest for cold backups and sealed off-site snapshots. Every field comes from the completed copy. */
export interface RelaySnapshotManifest {
  version: 2;
  kind: "dohc-relay-snapshot";
  namespace: string;
  generation: number;
  stamp: number;
  nonce: string;
  schemaSha256: string;
  release: string;
  sha256: string;
  createdAt: string;
}

const manifestKeys =
  "createdAt,generation,kind,namespace,nonce,release,schemaSha256,sha256,stamp,version";
const packageMagic = Buffer.from("DOHCSNAP");
const packageFormat = "dohc-relay-snapshot-package";
const tagBytes = 16;
const headerLimit = 4096;
const manifestLimit = 64 * 1024;
/** The release image records its source commit; a source checkout reports unknown. */
export const relayRelease = () => process.env.DOHC_REVISION?.trim() || "unknown";

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    (error) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
}
export async function digest(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
export async function syncFile(path: string): Promise<void> {
  // Windows rejects fsync on a read-only descriptor.
  const handle = await open(path, process.platform === "win32" ? "r+" : "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
export async function syncDirectory(path: string): Promise<void> {
  // Windows cannot open directory handles for fsync through Node.
  if (process.platform !== "win32") await syncFile(path);
}
function u32(value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

/** Collection file bytes live beside the relay database. */
export const relayDatasetBlobDirectory = (relayPath: string) =>
  join(dirname(relayPath), "dataset-blobs");

export interface RelayBlobRef {
  workspaceId: string;
  sha256: string;
  byteLength: number;
}

/**
 * The bytes a relay database's rows name, once per workspace and hash. The manifest's checksum
 * covers these rows and each file is named by its own hash, so the manifest vouches for every
 * byte. A table that still keeps bytes inline names none: the relay moves them when it starts.
 */
export function relayDatabaseBlobs(db: DatabaseSync): RelayBlobRef[] {
  const refs = new Map<string, RelayBlobRef>();
  for (const table of ["sync_relay_dataset_files", "sync_relay_dataset_import_files"]) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!columns.length || columns.some((column) => column.name === "content")) continue;
    for (const row of db.prepare(`SELECT workspace_id,metadata FROM ${table}`).all()) {
      const { sha256, byteLength } = JSON.parse(String(row.metadata)) as RelayBlobRef;
      if (!/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(byteLength) || byteLength < 1)
        throw new Error("The relay database names a Collection file it does not describe.");
      const workspaceId = String(row.workspace_id);
      refs.set(`${workspaceId}\0${sha256}`, { workspaceId, sha256, byteLength });
    }
  }
  return [...refs.values()];
}
export function databaseBlobs(path: string): RelayBlobRef[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return relayDatabaseBlobs(db);
  } finally {
    db.close();
  }
}

/** A file's bytes, checked against the row that names them once the last chunk is read. */
export async function* relayBlobBytes(path: string, ref: RelayBlobRef): AsyncGenerator<Buffer> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) {
    size += (chunk as Buffer).length;
    if (size > ref.byteLength) break;
    hash.update(chunk as Buffer);
    yield chunk as Buffer;
  }
  if (size !== ref.byteLength || hash.digest("hex") !== ref.sha256)
    throw new Error("A Collection file does not match the row that names it.");
}

/** A write can take fewer bytes than it was given. */
async function writeAll(handle: FileHandle, bytes: Buffer): Promise<void> {
  for (let written = 0; written < bytes.length;)
    written += (await handle.write(bytes, written)).bytesWritten;
}

/** Copies one file's checked bytes to a new, synced file. */
export async function copyRelayBlob(from: string, to: string, ref: RelayBlobRef): Promise<void> {
  await mkdir(dirname(to), { recursive: true, mode: 0o700 });
  const output = await open(to, "wx", 0o600);
  try {
    for await (const chunk of relayBlobBytes(from, ref)) await writeAll(output, chunk);
    await output.sync();
  } catch (error) {
    await output.close();
    await rm(to, { force: true });
    throw error;
  }
  await output.close();
}

export function parseRelaySnapshotManifest(value: unknown): RelaySnapshotManifest {
  const manifest = value as RelaySnapshotManifest;
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).sort().join() !== manifestKeys ||
    manifest.version !== 2 ||
    manifest.kind !== "dohc-relay-snapshot" ||
    !/^[a-f0-9-]{36}$/.test(manifest.namespace) ||
    !Number.isSafeInteger(manifest.generation) ||
    manifest.generation < 1 ||
    !Number.isSafeInteger(manifest.stamp) ||
    manifest.stamp < 0 ||
    typeof manifest.nonce !== "string" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(manifest.nonce) ||
    !/^[a-f0-9]{64}$/.test(manifest.schemaSha256) ||
    !/^[a-f0-9]{64}$/.test(manifest.sha256) ||
    typeof manifest.release !== "string" ||
    !/^[\x21-\x7e]{1,128}$/.test(manifest.release) ||
    typeof manifest.createdAt !== "string" ||
    Number.isNaN(Date.parse(manifest.createdAt))
  ) {
    throw new Error("This is not a completed relay snapshot manifest.");
  }
  return manifest;
}

/** Integrity of a standalone copy. The caller decides which identity it must carry. */
export async function checkRelaySnapshotDatabase(path: string): Promise<void> {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (await exists(path + suffix))
      throw new Error("A completed relay snapshot must not have SQLite side files.");
  }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const checks = db.prepare("PRAGMA integrity_check").all();
    if (checks.length !== 1 || checks[0]?.integrity_check !== "ok")
      throw new Error("The relay snapshot failed SQLite integrity checks.");
  } finally {
    db.close();
  }
}

/** Reads identity, schema and checksum from the completed copy, never from live continuity. */
export async function describeRelaySnapshot(
  path: string,
  release: string,
): Promise<RelaySnapshotManifest> {
  const db = new DatabaseSync(path, { readOnly: true });
  let identity: Pick<RelaySnapshotManifest, "namespace" | "generation" | "stamp" | "nonce">,
    schemaSha256: string;
  try {
    const rows = db.prepare("SELECT * FROM sync_relay_continuity").all();
    const marker = rows[0];
    if (rows.length !== 1 || marker?.singleton !== 1)
      throw new Error("The relay snapshot has no deployment marker.");
    identity = {
      namespace: marker.namespace as string,
      generation: marker.generation as number,
      stamp: marker.stamp as number,
      nonce: marker.nonce as string,
    };
    const schema = db
      .prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name")
      .all();
    schemaSha256 = createHash("sha256").update(JSON.stringify(schema)).digest("hex");
  } finally {
    db.close();
  }
  return parseRelaySnapshotManifest({
    version: 2,
    kind: "dohc-relay-snapshot",
    ...identity,
    schemaSha256,
    release,
    sha256: await digest(path),
    createdAt: new Date().toISOString(),
  });
}

/** A read-only mount cannot create SQLite's WAL index; a stopped relay uses the cold backup instead. */
async function requireRunningRelay(relayPath: string) {
  if (!(await exists(relayPath + "-wal"))) {
    throw new Error("The relay must be running. While it is stopped, use backup instead.");
  }
}

/** A separate read-only connection to the running relay. */
export async function openRunningRelay(relayPath: string): Promise<DatabaseSync> {
  await requireRunningRelay(relayPath);
  const uri = pathToFileURL(relayPath);
  uri.searchParams.set("mode", "ro");
  const source = new DatabaseSync(uri.href, { readOnly: true });
  source.exec("PRAGMA busy_timeout=5000");
  return source;
}

/**
 * Copies a running relay through a separate read-only connection. VACUUM INTO reads one
 * transaction, so the marker in the copy matches the data beside it.
 */
export async function captureRelaySnapshot(
  relayPath: string,
  output: string,
  release: string,
): Promise<RelaySnapshotManifest> {
  const source = await openRunningRelay(relayPath);
  try {
    source.prepare("VACUUM INTO ?").run(output);
  } finally {
    source.close();
  }
  const copy = new DatabaseSync(output);
  try {
    copy.exec("PRAGMA journal_mode=DELETE");
  } finally {
    copy.close();
  }
  await checkRelaySnapshotDatabase(output);
  return describeRelaySnapshot(output, release);
}

export function relaySnapshotKey(value: string | undefined): Buffer {
  const key =
    value && /^[A-Za-z0-9_-]{43}$/.test(value) ? Buffer.from(value, "base64url") : undefined;
  if (key?.length !== 32)
    throw new Error("Set DOHC_SNAPSHOT_KEY to the 32-byte key that bootstrap generated.");
  return key;
}
const keyId = (key: Buffer) =>
  createHash("sha256").update("dohc-relay-snapshot-key\0").update(key).digest("hex").slice(0, 16);

/**
 * AES-256-GCM over the manifest, the Collection files the database names, and the database. The
 * plaintext header is authenticated data. Version 2 adds the files: a u32 count, then for each the
 * SHA-256 of its workspace, its own SHA-256 and a u64 length before its bytes. Version 1 packages
 * hold no files and still open.
 */
export async function sealRelaySnapshot(
  databasePath: string,
  manifest: RelaySnapshotManifest,
  key: Buffer,
  output: string,
  blobDirectory: string,
): Promise<void> {
  const blobs = databaseBlobs(databasePath);
  const iv = randomBytes(12);
  const header = Buffer.from(
    JSON.stringify({
      format: packageFormat,
      version: 2,
      cipher: "aes-256-gcm",
      iv: iv.toString("base64url"),
      key: keyId(key),
    }),
  );
  const prefix = Buffer.concat([packageMagic, u32(header.length), header]);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(prefix);
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  const handle = await open(output, "wx", 0o600);
  try {
    await writeAll(handle, prefix);
    await writeAll(
      handle,
      cipher.update(Buffer.concat([u32(manifestBytes.length), manifestBytes])),
    );
    await writeAll(handle, cipher.update(u32(blobs.length)));
    for (const blob of blobs) {
      const length = Buffer.alloc(8);
      length.writeBigUInt64BE(BigInt(blob.byteLength));
      const scope = createHash("sha256").update(blob.workspaceId).digest();
      await writeAll(
        handle,
        cipher.update(Buffer.concat([scope, Buffer.from(blob.sha256, "hex"), length])),
      );
      try {
        const path = datasetBlobPath(blobDirectory, blob.workspaceId, blob.sha256);
        for await (const chunk of relayBlobBytes(path, blob))
          await writeAll(handle, cipher.update(chunk));
      } catch (error) {
        // A delete that committed after the copy unlinks bytes only the copy still names.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        throw new Error(
          `Collection files in ${blobDirectory} changed during the snapshot, so no snapshot was taken. Try again.`,
        );
      }
    }
    for await (const chunk of createReadStream(databasePath, { highWaterMark: 1024 * 1024 }))
      await writeAll(handle, cipher.update(chunk));
    await writeAll(handle, cipher.final());
    await writeAll(handle, cipher.getAuthTag());
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Decrypts a package into a new directory as `relay.sqlite` and `manifest.json`, the layout that
 * check-backup, restore and salvage read. Nothing is kept unless every check passes.
 */
export async function openRelaySnapshot(
  packagePath: string,
  key: Buffer,
  outputDirectory: string,
): Promise<RelaySnapshotManifest> {
  const source = await open(packagePath, "r");
  let created = false;
  try {
    const { size } = await source.stat();
    const fixed = Buffer.alloc(12);
    await source.read(fixed, 0, 12, 0);
    const headerLength = fixed.readUInt32BE(8);
    if (
      size < 12 + tagBytes ||
      !fixed.subarray(0, 8).equals(packageMagic) ||
      headerLength > headerLimit ||
      size < 12 + headerLength + tagBytes
    ) {
      throw new Error("This file is not a dohc relay snapshot.");
    }
    const header = Buffer.alloc(headerLength);
    await source.read(header, 0, headerLength, 12);
    let fields: Record<string, unknown>;
    try {
      fields = JSON.parse(header.toString("utf8"));
    } catch {
      throw new Error("This file is not a dohc relay snapshot.");
    }
    if (
      Object.keys(fields).sort().join() !== "cipher,format,iv,key,version" ||
      fields.format !== packageFormat ||
      (fields.version !== 1 && fields.version !== 2) ||
      fields.cipher !== "aes-256-gcm" ||
      typeof fields.iv !== "string" ||
      Buffer.from(fields.iv, "base64url").length !== 12
    ) {
      throw new Error("This relay snapshot uses an unsupported format.");
    }
    if (fields.key !== keyId(key))
      throw new Error("This relay snapshot was sealed with a different snapshot key.");
    const prefix = Buffer.concat([fixed, header]);
    const tag = Buffer.alloc(tagBytes);
    await source.read(tag, 0, tagBytes, size - tagBytes);
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(fields.iv, "base64url"));
    decipher.setAAD(prefix);
    decipher.setAuthTag(tag);

    await mkdir(outputDirectory, { mode: 0o700 });
    created = true;
    const damaged = () =>
      new Error("The relay snapshot could not be decrypted. It is damaged or was changed.");
    async function* plaintext(): AsyncGenerator<Buffer> {
      for await (const chunk of source.createReadStream({
        start: prefix.length,
        end: size - tagBytes - 1,
        autoClose: false,
        highWaterMark: 1024 * 1024,
      }))
        yield decipher.update(chunk as Buffer);
      try {
        yield decipher.final();
      } catch {
        throw damaged();
      }
    }
    // Lengths come from bytes the tag has not checked yet: each is bounded, and nothing written
    // before the tag passes survives a failure.
    const read = byteReader(plaintext(), damaged);
    const manifestLength = (await read.take(4)).readUInt32BE(0);
    if (manifestLength > manifestLimit) throw damaged();
    const manifestBytes = await read.take(manifestLength);
    // The final names appear only after every check, so an interrupted run leaves no usable-looking copy.
    const blobsPath = join(outputDirectory, "dataset-blobs.partial");
    const count = fields.version === 1 ? 0 : (await read.take(4)).readUInt32BE(0),
      folders = new Set<string>();
    if (count * 72 > size) throw damaged();
    for (let index = 0; index < count; index++) {
      const head = await read.take(72);
      const length = head.readBigUInt64BE(64);
      if (length < 1n || length > BigInt(size)) throw damaged();
      const sha256 = head.subarray(32, 64).toString("hex");
      const path = join(
        blobsPath,
        head.subarray(0, 32).toString("hex"),
        sha256.slice(0, 2),
        sha256,
      );
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const blob = await open(path, "wx", 0o600).catch(() => {
        throw damaged();
      });
      const hash = createHash("sha256");
      try {
        for await (const chunk of read.bytes(Number(length))) {
          hash.update(chunk);
          await writeAll(blob, chunk);
        }
        await blob.sync();
      } finally {
        await blob.close();
      }
      if (hash.digest("hex") !== sha256) throw damaged();
      folders.add(dirname(path)).add(dirname(dirname(path)));
    }
    for (const folder of folders) await syncDirectory(folder);
    if (count) await syncDirectory(blobsPath);
    const databasePath = join(outputDirectory, "relay.sqlite.partial");
    const database = await open(databasePath, "wx", 0o600);
    try {
      for await (const chunk of read.bytes()) await writeAll(database, chunk);
      await database.sync();
    } finally {
      await database.close();
    }
    let manifestValue: unknown;
    try {
      manifestValue = JSON.parse(manifestBytes.toString("utf8"));
    } catch {
      throw new Error("The relay snapshot has no manifest.");
    }
    const manifest = parseRelaySnapshotManifest(manifestValue);
    if ((await digest(databasePath)) !== manifest.sha256)
      throw new Error("The relay snapshot checksum does not match its manifest.");
    await checkRelaySnapshotDatabase(databasePath);
    const actual = await describeRelaySnapshot(databasePath, manifest.release);
    if (
      actual.namespace !== manifest.namespace ||
      actual.generation !== manifest.generation ||
      actual.stamp !== manifest.stamp ||
      actual.nonce !== manifest.nonce ||
      actual.schemaSha256 !== manifest.schemaSha256
    ) {
      throw new Error("The relay snapshot database does not match its manifest.");
    }
    for (const blob of databaseBlobs(databasePath))
      if (!(await exists(datasetBlobPath(blobsPath, blob.workspaceId, blob.sha256))))
        throw new Error("The relay snapshot is missing Collection files its database names.");
    if (count) await rename(blobsPath, join(outputDirectory, "dataset-blobs"));
    await rename(databasePath, join(outputDirectory, "relay.sqlite"));
    await writeFile(
      join(outputDirectory, "manifest.json"),
      JSON.stringify(manifest, null, 2) + "\n",
      { flag: "wx", mode: 0o600, flush: true },
    );
    await syncDirectory(outputDirectory);
    return manifest;
  } catch (error) {
    // Unauthenticated plaintext must not outlive a failed check.
    if (created) await rm(outputDirectory, { recursive: true, force: true });
    throw error;
  } finally {
    await source.close();
  }
}

/** Exact-length reads from a stream of chunks. A stream that ends early is `damaged`. */
function byteReader(chunks: AsyncIterator<Buffer>, damaged: () => Error) {
  let held: Buffer = Buffer.alloc(0),
    done = false;
  const more = async () => {
    const next = await chunks.next();
    if (next.done) done = true;
    else held = held.length ? Buffer.concat([held, next.value]) : next.value;
  };
  return {
    async take(length: number): Promise<Buffer> {
      while (held.length < length && !done) await more();
      if (held.length < length) throw damaged();
      const taken = held.subarray(0, length);
      held = held.subarray(length);
      return taken;
    },
    /** `length` bytes, or every byte left when it is omitted. */
    async *bytes(length = Infinity): AsyncGenerator<Buffer> {
      while (length > 0) {
        if (!held.length) {
          if (done) break;
          await more();
          continue;
        }
        const chunk = held.subarray(0, Math.min(length, held.length));
        held = held.subarray(chunk.length);
        length -= chunk.length;
        yield chunk;
      }
      if (length > 0 && length !== Infinity) throw damaged();
    },
  };
}

export interface SealedRelaySnapshot {
  path: string;
  name: string;
  manifest: RelaySnapshotManifest;
}
export interface FilesystemSpace {
  free: number;
  total: number;
}

const gib = 1024 ** 3;
const gibText = (bytes: number) => `${(bytes / gib).toFixed(1)} GiB`;
export async function filesystemSpace(path: string): Promise<FilesystemSpace> {
  const { bavail, blocks, bsize } = await statfs(path);
  return { free: bavail * bsize, total: blocks * bsize };
}
const fileSize = (path: string) =>
  stat(path).then(
    (stats) => stats.size,
    (error) => {
      if (error.code === "ENOENT") return 0;
      throw error;
    },
  );

/**
 * At its peak a snapshot holds the copy and the sealed package, and the copy's read lock makes the
 * relay's WAL grow. The relay's commits get headroom of its own size, between 1 GiB and a tenth of the disk.
 * The snapshots folder's disk also holds the Collection files inside the package.
 */
export function relaySnapshotSpaceNeeded(databaseBytes: number, filesystemBytes: number): number {
  return (
    2 * databaseBytes + Math.max(gib, Math.min(Math.ceil(filesystemBytes / 10), databaseBytes))
  );
}

const sqliteBusy = 5;

/**
 * Captures and seals one snapshot in the state directory's staging folder, then removes it. One
 * snapshot runs at a time across processes and containers: an exclusive transaction on a lock
 * database holds SQLite's file lock, which the kernel drops when its process dies.
 */
export async function withRelaySnapshot<T>(
  options: {
    relayPath: string;
    stateDirectory: string;
    key: Buffer;
    release: string;
    space?: (path: string) => Promise<FilesystemSpace>;
  },
  deliver: (snapshot: SealedRelaySnapshot) => Promise<T>,
): Promise<T> {
  await mkdir(options.stateDirectory, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(join(options.stateDirectory, "snapshot.lock"));
  try {
    try {
      lock.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      if ((error as { errcode?: number }).errcode !== sqliteBusy) throw error;
      throw new Error(
        "Another snapshot is running, so no snapshot was taken. Try again after it finishes.",
      );
    }
    // Only an unfinished copy can be here, and an interrupted run leaves plaintext behind.
    const staging = join(options.stateDirectory, "staging");
    await rm(staging, { recursive: true, force: true });
    await mkdir(staging, { mode: 0o700 });
    try {
      await requireRunningRelay(options.relayPath);
      const databaseBytes =
        (await fileSize(options.relayPath)) + (await fileSize(`${options.relayPath}-wal`));
      const live = await openRunningRelay(options.relayPath);
      let blobBytes = 0;
      try {
        for (const blob of relayDatabaseBlobs(live)) blobBytes += blob.byteLength;
      } finally {
        live.close();
      }
      for (const [path, disk, files] of [
        [dirname(options.relayPath), "the relay's disk", 0],
        [staging, "the snapshots folder's disk", blobBytes],
      ] as const) {
        const { free, total } = await (options.space ?? filesystemSpace)(path);
        const needed = relaySnapshotSpaceNeeded(databaseBytes, total) + files;
        if (free < needed) {
          throw new Error(
            `A snapshot needs ${gibText(needed)} free on ${disk} and ${gibText(free)} is free. ` +
              "No snapshot was taken, so the relay keeps that space. Free space on that disk or move the data to a larger one.",
          );
        }
      }
      const plain = join(staging, "relay.sqlite");
      const manifest = await captureRelaySnapshot(options.relayPath, plain, options.release);
      const time = manifest.createdAt.replace(/[-:]|\.\d{3}/g, "");
      const name = `dohc-relay-${time}-${manifest.stamp}-${randomBytes(4).toString("hex")}.dohc-snapshot`;
      const path = join(staging, name);
      await sealRelaySnapshot(
        plain,
        manifest,
        options.key,
        path,
        relayDatasetBlobDirectory(options.relayPath),
      );
      await rm(plain);
      return await deliver({ path, name, manifest });
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  } finally {
    lock.close();
  }
}

/** Writes the sealed package under its unique name. A partial copy never carries that name. */
export async function saveRelaySnapshot(
  snapshot: SealedRelaySnapshot,
  directory: string,
): Promise<string> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const destination = join(directory, snapshot.name),
    partial = `${destination}.partial`;
  if (await exists(destination))
    throw new Error(
      "A snapshot with this name already exists. Existing snapshots are never replaced.",
    );
  await copyFile(snapshot.path, partial, constants.COPYFILE_EXCL);
  await syncFile(partial);
  await rename(partial, destination);
  await syncDirectory(directory);
  return destination;
}

export interface SnapshotStorage {
  endpoint: URL;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

const loopback = (host: string) =>
  ["localhost", "[::1]"].includes(host) || /^127\.\d+\.\d+\.\d+$/.test(host);

/** Off-site upload is opt-in. Returns undefined when no snapshot storage is configured. */
export const snapshotStorageFromEnv = (env: Record<string, string | undefined>) =>
  storageFromEnv(env, "DOHC_SNAPSHOT_S3", "Snapshot storage");

/** Reads the settings of an S3-compatible bucket that start with `prefix`. Undefined when none of them is set. */
export function storageFromEnv(
  env: Record<string, string | undefined>,
  prefix: string,
  label: string,
): SnapshotStorage | undefined {
  const names = ["ENDPOINT", "BUCKET", "ACCESS_KEY_ID", "SECRET_ACCESS_KEY"].map(
    (name) => `${prefix}_${name}`,
  );
  const values = names.map((name) => env[name]?.trim() || undefined);
  if (values.every((value) => value === undefined)) return undefined;
  const missing = names.filter((_, index) => values[index] === undefined);
  if (missing.length) throw new Error(`${label} is partly configured. Set ${missing.join(", ")}.`);
  const [endpointValue, bucket, accessKeyId, secretAccessKey] = values as string[];
  let endpoint: URL;
  try {
    endpoint = new URL(endpointValue!);
  } catch {
    throw new Error(`Set ${prefix}_ENDPOINT to the storage service's HTTPS origin.`);
  }
  if (
    endpoint.origin !== endpointValue ||
    endpoint.username ||
    endpoint.password ||
    !(
      endpoint.protocol === "https:" ||
      (endpoint.protocol === "http:" && loopback(endpoint.hostname))
    )
  ) {
    throw new Error(`Set ${prefix}_ENDPOINT to the storage service's HTTPS origin.`);
  }
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket!))
    throw new Error(`Set ${prefix}_BUCKET to a valid bucket name.`);
  return {
    endpoint,
    bucket: bucket!,
    region: env[`${prefix}_REGION`]?.trim() || "auto",
    accessKeyId: accessKeyId!,
    secretAccessKey: secretAccessKey!,
  };
}

const encodeSegment = (value: string) =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
const hmac = (key: Buffer | string, value: string) =>
  createHmac("sha256", key).update(value).digest();

/** SigV4 canonical query, which is also how the request URL carries it. Keys are unique. */
export const canonicalQuery = (query: Record<string, string>) =>
  Object.entries(query)
    .map(([key, value]) => [encodeSegment(key), encodeSegment(value)] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, value]) => `${key}=${value}`)
    .join("&");

/** AWS Signature Version 4 for one request. Header names must be lowercase. */
export function signS3Request(input: {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}): string {
  const amzDate = input.headers["x-amz-date"]!,
    payload = input.headers["x-amz-content-sha256"]!;
  const names = Object.keys(input.headers).sort();
  const canonical = [
    input.method,
    input.path,
    canonicalQuery(input.query),
    ...names.map((name) => `${name}:${input.headers[name]!.trim()}`),
    "",
    names.join(";"),
    payload,
  ].join("\n");
  const scope = `${amzDate.slice(0, 8)}/${input.region}/s3/aws4_request`;
  const signing = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    createHash("sha256").update(canonical).digest("hex"),
  ].join("\n");
  let key = hmac(`AWS4${input.secretAccessKey}`, amzDate.slice(0, 8));
  for (const part of [input.region, "s3", "aws4_request"]) key = hmac(key, part);
  return `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${hmac(key, signing).toString("hex")}`;
}

const refused = (status: number, body: string) => {
  const code = /<Code>([A-Za-z0-9]{1,64})<\/Code>/.exec(body)?.[1];
  return new Error(
    `Snapshot storage refused the upload (HTTP ${status}${code ? ` ${code}` : ""}). Check the bucket, credentials and endpoint.`,
  );
};

/** One signed request, dated when it is sent. A 2xx answer that holds an S3 error fails. */
function sendS3(
  storage: SnapshotStorage,
  method: string,
  path: string,
  query: Record<string, string>,
  body: Buffer,
  date: Date,
): Promise<{ etag?: string; body: string }> {
  const headers: Record<string, string> = {
    host: storage.endpoint.host,
    "x-amz-content-sha256": createHash("sha256").update(body).digest("hex"),
    "x-amz-date": date.toISOString().replace(/[-:]|\.\d{3}/g, ""),
  };
  // S3 refuses parts for a bucket with Object Lock retention without Content-MD5.
  if (body.length) headers["content-md5"] = createHash("md5").update(body).digest("base64");
  const authorization = signS3Request({ method, path, query, headers, ...storage });
  const send = storage.endpoint.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const request = send(
      new URL(`${path}?${canonicalQuery(query)}`, storage.endpoint),
      {
        method,
        timeout: 60_000,
        headers: { ...headers, authorization, "content-length": String(body.length) },
      },
      (response: IncomingMessage) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          // S3 sends whitespace to hold a slow completion open; only content counts.
          if (text.length < 4096) text = (text + chunk).trimStart();
        });
        response.on("error", reject);
        response.on("end", () => {
          const status = response.statusCode ?? 0;
          if (status >= 200 && status < 300 && !text.includes("<Error>"))
            return resolve({ etag: response.headers.etag || undefined, body: text });
          reject(refused(status, text));
        });
      },
    );
    request.on("timeout", () => request.destroy(new Error("The snapshot upload timed out.")));
    request.on("error", reject);
    request.end(body);
  });
}

async function readPart(file: FileHandle, buffer: Buffer): Promise<Buffer> {
  let filled = 0;
  for (let read = -1; read && filled < buffer.length; filled += read)
    ({ bytesRead: read } = await file.read(buffer, filled, buffer.length - filled));
  return buffer.subarray(0, filled);
}

/**
 * A multipart upload under a unique key, one part at a time. S3 stores the object only when the
 * completion lists every part, so a failed upload leaves nothing under the name; the abort frees
 * the parts it sent.
 */
export async function uploadRelaySnapshot(
  snapshot: SealedRelaySnapshot,
  storage: SnapshotStorage,
  prefix: "hourly" | "daily",
  { now = () => new Date(), partBytes = 64 * 1024 * 1024 } = {},
): Promise<string> {
  const objectKey = `${prefix}/${snapshot.manifest.namespace}/${snapshot.name}`;
  const path = `/${encodeSegment(storage.bucket)}/${objectKey.split("/").map(encodeSegment).join("/")}`;
  const s3 = (method: string, query: Record<string, string>, body: Buffer = Buffer.alloc(0)) =>
    sendS3(storage, method, path, query, body, now());
  const created = await s3("POST", { uploads: "" });
  const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(created.body)?.[1];
  if (!uploadId) throw refused(200, created.body);
  try {
    const etags: string[] = [];
    const file = await open(snapshot.path, "r");
    try {
      const buffer = Buffer.alloc(partBytes);
      for (
        let part = await readPart(file, buffer);
        part.length;
        part = await readPart(file, buffer)
      ) {
        const { etag } = await s3("PUT", { partNumber: String(etags.length + 1), uploadId }, part);
        if (!etag) throw refused(200, "");
        etags.push(etag);
      }
    } finally {
      await file.close();
    }
    const parts = etags.map(
      (etag, index) => `<Part><PartNumber>${index + 1}</PartNumber><ETag>${etag}</ETag></Part>`,
    );
    const completed = await s3(
      "POST",
      { uploadId },
      Buffer.from(`<CompleteMultipartUpload>${parts.join("")}</CompleteMultipartUpload>`),
    );
    if (!completed.body.includes("<CompleteMultipartUploadResult"))
      throw refused(200, completed.body);
  } catch (error) {
    await s3("DELETE", { uploadId }).catch(() => {});
    throw error;
  }
  return objectKey;
}
