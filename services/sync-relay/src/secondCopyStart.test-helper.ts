import { randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  cpSync,
  existsSync,
  ftruncateSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, vi } from "vitest";
import { initializeRelayDeployment, startRelayDeployment } from "./relayDeployment";
import { fakeS3, stopFakeS3 } from "./secondCopyBucket.test-helper";
import { applyRelayCommit, RelayCommitReader } from "./secondCopyCommits";
import { RelayFingerprint } from "./secondCopyFingerprint";
import {
  assertFollows,
  objectHash,
  openLogObject,
  openObject,
  type LogObject,
} from "./secondCopyFormat";
import { LOG_LIMITS, type LogEnd } from "./secondCopyLog";
import type { RelayWriteOwner } from "./storage/writeOwner";

export type S3 = Awaited<ReturnType<typeof fakeS3>>;
export type Started = Awaited<ReturnType<typeof startRelayDeployment>>;
export const KEY = randomBytes(32);
export const PAGE = 4_096;
/** The sender's own tests use the real one. */
export const RETRY_MS = (LOG_LIMITS.retryAfterMs = 100);

const cleanups: (() => void)[] = [];
export const later = (cleanup: () => void) => void cleanups.push(cleanup);
export async function cleanUp() {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  await stopFakeS3();
}

/** A relay that started and stopped once, and what its storage holds then. Copying it saves the slow first start. */
let first: { relay: Deployment; objects: Map<string, Buffer>; remove: (() => void)[] };
export async function startOnce() {
  const relay = deployment(),
    s3 = await fakeS3();
  await (await start(relay, s3)).close();
  await stopFakeS3();
  first = { relay, objects: s3.objects, remove: cleanups.splice(0) };
}
export function removeFirst() {
  // If the first start failed, its cleanup is still registered and its bucket may still be open.
  if (first) cleanups.push(...first.remove);
  return cleanUp();
}
export async function startedBefore() {
  return { relay: clone(first.relay), s3: await copyOf(first.objects) };
}
export async function copyOf(objects: Map<string, Buffer>) {
  const s3 = await fakeS3();
  for (const [name, body] of objects) s3.objects.set(name, body);
  return s3;
}

export const environment = (s3: S3) => ({
  DOHC_SECOND_COPY_S3_ENDPOINT: s3.endpoint.origin,
  DOHC_SECOND_COPY_S3_BUCKET: "copy",
  DOHC_SECOND_COPY_S3_ACCESS_KEY_ID: "id",
  DOHC_SECOND_COPY_S3_SECRET_ACCESS_KEY: "secret",
  DOHC_SECOND_COPY_KEY: KEY.toString("base64url"),
});
export function change(path: string, edit: (config: Record<string, unknown>) => void) {
  const config = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  edit(config);
  writeFileSync(path, JSON.stringify(config));
}
export const turnOff = ({ configPath }: Deployment) =>
  change(configPath, (config) => delete config.secondCopy);
export const turnOn = ({ configPath }: Deployment) =>
  change(configPath, (config) => (config.secondCopy = true));

function folder() {
  const root = mkdtempSync(join(tmpdir(), "relay-start-"));
  later(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}
export function deployment(secondCopy = true) {
  const root = folder();
  const relay = {
    root,
    configPath: join(root, "config", "deployment.json"),
    relayPath: join(root, "relay", "relay.sqlite"),
    continuityDirectory: join(root, "continuity"),
  };
  initializeRelayDeployment(relay);
  if (secondCopy) turnOn(relay);
  return relay;
}
export type Deployment = ReturnType<typeof deployment>;
/** Copies a relay's disk, as cloning a server would. While it runs, this is what a crash at that moment leaves. */
export function clone(original: Deployment): Deployment {
  const root = folder();
  const at = (path: string) => root + path.slice(original.root.length);
  // SQLite makes a full copy on another thread, so a file of it can go while this looks.
  cpSync(original.root, root, { recursive: true, filter: (path) => !path.includes("-copy-") });
  for (const name of leftCopies(original)) {
    const path = join(dirname(original.relayPath), name);
    try {
      cpSync(path, at(path));
    } catch (error) {
      if (existsSync(path)) throw error;
    }
  }
  const copy = {
    root,
    configPath: at(original.configPath),
    relayPath: at(original.relayPath),
    continuityDirectory: at(original.continuityDirectory),
  };
  change(copy.configPath, (config) => {
    config.relayPath = copy.relayPath;
    config.continuityDirectory = copy.continuityDirectory;
  });
  return copy;
}
/** The disk and the storage at one moment. */
export const moment = (relay: Deployment, s3: S3) => ({
  relay: clone(relay),
  objects: new Map(s3.objects),
});

export async function start(relay: Deployment, s3: S3, opened?: (part: string) => void) {
  const started = await startRelayDeployment(
    relay.configPath,
    { opened },
    undefined,
    environment(s3),
  );
  later(() => {
    if (!started.storage.unavailable.aborted) started.storage.close();
  });
  return started;
}
/** Starts, compares, stops, and returns the objects that this added. */
export async function startAgain(relay: Deployment, s3: S3) {
  const before = logNames(s3).length;
  const started = await start(relay, s3);
  const objects = await expectComplete(relay, s3);
  await started.close();
  return objects.slice(before);
}

export const ownerOf = ({ storage }: Pick<Started, "storage">) =>
  (storage as unknown as { owner: RelayWriteOwner }).owner;
/** Changes the database as the relay itself does. */
export const write = (started: Pick<Started, "storage">, sql: string) => {
  const owner = ownerOf(started);
  owner.write(() => owner.db.exec(sql));
};
export const claim = ({ storage }: Pick<Started, "storage">, id: string = randomUUID()) =>
  storage.workspaces.claim({ workspaceId: id, ownerUserId: "owner", createdAtMs: 1 });
/** Writes this many commits of about this many pages each. */
export function fill(started: Started, commits: number, pages: number) {
  write(started, "CREATE TABLE IF NOT EXISTS filler (id INTEGER PRIMARY KEY, body BLOB)");
  for (let n = 1; n < commits; n += 1)
    write(started, `REPLACE INTO filler VALUES (1, randomblob(${pages * PAGE}))`);
}
/** Another program with the relay's database open. Closing it early would let SQLite clear its log. */
export function another(relay: Deployment) {
  const db = new DatabaseSync(relay.relayPath);
  later(() => db.isOpen && db.close());
  return db;
}
/** Changes the database once from another connection, without raising the relay's commit number. */
let changes = 0;
export const outside = (db: DatabaseSync) => db.exec(`PRAGMA user_version = ${++changes}`);
export function outsideOnce(relay: Deployment, sql?: string) {
  const db = new DatabaseSync(relay.relayPath);
  if (sql) db.exec(sql);
  else outside(db);
  db.close();
}

export function notes(relay: Deployment, note: string): string[] {
  const record = new DatabaseSync(join(relay.continuityDirectory, "continuity.sqlite"));
  try {
    return record
      .prepare("SELECT value FROM second_copy WHERE note = ? ORDER BY value")
      .all(note)
      .map(({ value }) => String(value));
  } finally {
    record.close();
  }
}
export function addNotes(relay: Deployment, note: string, values: string[]) {
  const record = new DatabaseSync(join(relay.continuityDirectory, "continuity.sqlite"));
  for (const value of values)
    record.prepare("INSERT OR IGNORE INTO second_copy VALUES (?, ?)").run(note, value);
  record.close();
}
/** Full copies of the database that were left next to it. */
export const leftCopies = (relay: Deployment) =>
  readdirSync(dirname(relay.relayPath)).filter((name) => name.includes("-copy-"));

export const logNames = (s3: S3) =>
  [...s3.objects.keys()].filter((name) => name.startsWith("log/")).sort();
/** Fails every write to the log until `restore` is called. The storage still answers everything else. */
export function cutLog(s3: S3) {
  const cut = { refused: 0, restore: () => void (s3.behavior.fault = undefined) };
  s3.behavior.fault = ({ method, name }) => {
    if (method !== "PUT" || !name.startsWith("log/")) return;
    cut.refused += 1;
    return 503;
  };
  return cut;
}

export function marker(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare("SELECT namespace, stamp, nonce FROM sync_relay_continuity").get() as {
      namespace: string;
      stamp: number;
      nonce: string;
    };
  } finally {
    db.close();
  }
}
/** A copy of the database file with everything in it that SQLite's log holds. Looking changes nothing. */
export function wholeDatabase(relay: Deployment) {
  const path = join(relay.root, `whole-${randomUUID()}`);
  for (const suffix of ["", "-wal"])
    if (existsSync(relay.relayPath + suffix)) cpSync(relay.relayPath + suffix, path + suffix);
  const db = new DatabaseSync(path);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const pages = Number(db.prepare("PRAGMA page_count").get()!.page_count);
  db.close();
  return { path, pages };
}
function fingerprintOf({ path, pages }: { path: string; pages: number }) {
  const fingerprint = new RelayFingerprint(KEY, PAGE, pages);
  fingerprint.read(1, readFileSync(path).subarray(0, pages * PAGE));
  return fingerprint.value;
}
/** Every row of every table, and SQLite's own check. */
function contents(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    expect(db.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    const schema = db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY name").all();
    const rows = schema
      .filter(({ type, sql }) => type === "table" && !/^CREATE VIRTUAL/i.test(String(sql)))
      .map(({ name }) => [name, db.prepare(`SELECT * FROM "${String(name)}"`).all()]);
    const version = db.prepare("PRAGMA user_version").get();
    // A hash of each stored file is as strict as its bytes, and much shorter.
    return JSON.stringify({ version, schema, rows }, (_, value: unknown) =>
      value instanceof Uint8Array ? objectHash(value as Buffer) : value,
    );
  } finally {
    db.close();
  }
}

/** Every object of the log, each checked against the one before it. */
export async function openLog(s3: S3, namespace: string) {
  const objects: LogObject[] = [];
  let end: LogEnd | null = null;
  for (const name of logNames(s3)) {
    const sealed = s3.objects.get(name)!;
    const object = await openLogObject(KEY, 1, objects.length + 1, sealed);
    assertFollows(namespace, end, object);
    end = { place: object, hash: objectHash(sealed) };
    objects.push(object);
  }
  return objects;
}
/**
 * Rebuilds the database from the storage alone, and compares it with what is on the relay's disk right now: every row,
 * and the fingerprint of the rebuilt file, of the relay's own file and in the newest object.
 */
export async function expectComplete(relay: Deployment, s3: S3) {
  const now = wholeDatabase(relay);
  const { namespace, stamp, nonce } = marker(now.path);
  const objects = await openLog(s3, namespace);
  const end = objects.at(-1)!;
  const rebuilt = join(relay.root, `rebuilt-${randomUUID()}`);
  const file = openSync(rebuilt, "w+");
  for (const object of objects.slice(end.fullCopy - 1)) {
    if (object.kind === "commits")
      for (const commit of object.commits) applyRelayCommit(file, commit);
    else {
      let at = 0;
      ftruncateSync(file, 0);
      for (const { name, sha256 } of object.parts) {
        const sealed = s3.objects.get(name)!;
        expect(objectHash(sealed)).toBe(sha256);
        const content = await openObject(KEY, name, sealed);
        at += writeSync(file, content, 0, content.length, at);
      }
    }
  }
  closeSync(file);
  expect({ stamp: end.stamp, nonce: end.nonce }).toEqual({ stamp, nonce });
  expect(contents(rebuilt)).toBe(contents(now.path));
  const pages = readFileSync(rebuilt).length / PAGE;
  expect(fingerprintOf({ path: rebuilt, pages })).toBe(end.fingerprint);
  expect(fingerprintOf(now)).toBe(end.fingerprint);
  return objects;
}
export const kinds = (objects: LogObject[]) => objects.map(({ kind }) => kind);
export const fullCopies = (objects: LogObject[]) =>
  objects.filter(({ kind }) => kind === "full").length;

/** Moves both clocks that the limit for other programs uses. */
export function clock() {
  const { now } = Date,
    { performance } = globalThis;
  const steady = performance.now.bind(performance);
  let ahead = 0;
  vi.spyOn(Date, "now").mockImplementation(() => now() + ahead);
  vi.spyOn(performance, "now").mockImplementation(() => steady() + ahead);
  return { pass: (ms: number) => void (ahead += ms) };
}
/** What the relay writes to its own log. */
export function printed() {
  const lines: string[] = [];
  vi.spyOn(console, "error").mockImplementation((line) => void lines.push(String(line)));
  return lines;
}
/** Runs this once, straight after the first call of a method. */
export function after<T extends object>(target: T, name: keyof T & string, then: () => void) {
  const original = (target as Record<string, (...input: unknown[]) => unknown>)[name]!;
  const spy = vi.spyOn(target as never, name as never) as unknown as ReturnType<typeof vi.fn>;
  spy.mockImplementationOnce(function (this: unknown, ...input: unknown[]) {
    const result = original.apply(this, input);
    then();
    return result;
  });
}
/** Removes the next full copy when it is finished, before it can be sent. */
export const loseTheCopy = (relay: Deployment) =>
  after(RelayCommitReader.prototype, "flush", () => {
    for (const name of leftCopies(relay)) rmSync(join(dirname(relay.relayPath), name));
  });
