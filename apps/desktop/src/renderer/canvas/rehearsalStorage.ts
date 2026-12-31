import { sha256 } from "../sha256";
import type { Piece } from "./rehearsal";
import type { Rehearsal } from "./rehearsalLink";
import type { RowPair } from "./rehearsalModel";

type Pair = Rehearsal["pairs"][number];
type RowMap = { data: Uint8Array<ArrayBuffer>; digest: string };
const storeName = "rows";
const bytesPerRow = 2 * 32; // Two full SHA-256 identities, in source order.
const hex = Array.from({ length: 256 }, (_, n) => n.toString(16).padStart(2, "0"));
const digit = new Uint8Array(128);
for (let i = 0; i < 16; i++) digit[i.toString(16).charCodeAt(0)] = i;

function pack(rows: RowPair[]) {
  const data = new Uint8Array(rows.length * bytesPerRow);
  let offset = 0;
  for (const row of rows) {
    for (const key of row) {
      for (let i = 0; i < 64; i += 2)
        data[offset++] = digit[key.charCodeAt(i)]! * 16 + digit[key.charCodeAt(i + 1)]!;
    }
  }
  return data;
}

function unpack(data: Uint8Array) {
  const rows: RowPair[] = [];
  // Join once per hash. Repeated concatenation retains millions of short
  // intermediate strings while a large comparison is open.
  const parts = new Array<string>(32);
  function key(offset: number) {
    for (let i = 0; i < 32; i++) parts[i] = hex[data[offset + i]!]!;
    return parts.join("");
  }
  for (let i = 0; i < data.length; i += bytesPerRow) rows.push([key(i), key(i + 32)]);
  return rows;
}

function openRows() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("dohc-rehearsals", 1);
    let blocked = false;
    request.onblocked = () => {
      blocked = true;
      reject(Error("Close other dohc windows and try again."));
    };
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else resolve(request.result);
    };
  });
}

// A request can succeed and the containing transaction still abort at commit.
async function transaction<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T> | void,
) {
  const db = await openRows();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      tx.onabort = () => reject(tx.error);
      try {
        const request = run(tx.objectStore(storeName));
        tx.oncomplete = () => resolve(request ? request.result : undefined);
      } catch (cause) {
        tx.abort();
        reject(cause);
      }
    });
  } finally {
    db.close();
  }
}

async function storageEstimate() {
  try {
    return await navigator.storage?.estimate();
  } catch {
    // The estimate is optional. The database itself must accept writes.
    return undefined;
  }
}

function storageError(count: number, estimate?: StorageEstimate) {
  const { usage, quota } = estimate ?? {};
  const measured =
    usage !== undefined && quota !== undefined
      ? ` This device reports ${usage} bytes used of ${quota} bytes.`
      : "";
  return Error(
    `Can’t save the comparison for ${count} rows (${count * bytesPerRow} bytes) on this device.` +
      measured +
      " Check local storage or select fewer lists.",
  );
}

export async function checkRehearsalRows(chosen: Piece[], signal: AbortSignal) {
  signal.throwIfAborted();
  const counts = chosen.flatMap(({ material }) =>
    material.kind === "list" && material.sheet.rows.length ? [material.sheet.rows.length] : [],
  );
  if (!counts.length) return;
  const count = counts.reduce((sum, n) => sum + n, 0);
  const estimate = await storageEstimate();
  signal.throwIfAborted();
  if (
    estimate?.usage !== undefined &&
    estimate.quota !== undefined &&
    estimate.usage + count * bytesPerRow > estimate.quota
  )
    throw storageError(count, estimate);
  try {
    // Exercise the actual store and record sizes. Do not leave a reservation
    // or any source identity behind if the window closes during preflight.
    await transaction("readwrite", (store) => {
      const probes = counts.map((n) => {
        const probe = crypto.randomUUID();
        store.put({ data: new Uint8Array(n * bytesPerRow), digest: "0".repeat(64) }, probe);
        return probe;
      });
      for (const probe of probes) store.delete(probe);
    });
  } catch {
    signal.throwIfAborted();
    throw storageError(count, estimate);
  }
  signal.throwIfAborted();
}

// Never look up a map by a stored file name, dataset id or arbitrary pointer.
// All addresses are scoped to this device, home, draft and confirmed pair.
function address(workspaceId: string, draftId: string, origin: string, pair: Pair) {
  return [workspaceId, draftId, origin, pair.from, pair.to, pair.base];
}

export async function saveRehearsalRows(
  workspaceId: string,
  draftId: string,
  origin: string,
  pair: Pair,
  rows: RowPair[],
) {
  if (!rows.length) return;
  const data = pack(rows);
  const digest = await sha256(data);
  const key = address(workspaceId, draftId, origin, pair);
  try {
    await transaction("readwrite", (store) => store.put({ data, digest }, key));
  } catch {
    throw storageError(rows.length, await storageEstimate());
  }
}

export async function rehearsalRows(
  workspaceId: string,
  draftId: string,
  origin: string,
  pair: Pair,
): Promise<RowPair[] | undefined> {
  if (pair.rowCount === undefined) return pair.rows;
  if (pair.rowCount === 0) return [];
  try {
    const key = address(workspaceId, draftId, origin, pair);
    const record = await transaction<RowMap>("readonly", (store) => store.get(key));
    if (
      record?.data instanceof Uint8Array &&
      record.data.length === pair.rowCount * bytesPerRow &&
      (await sha256(record.data)) === record.digest
    )
      return unpack(record.data);
  } catch {
    // The caller marks this list unavailable. Other copies still compare.
  }
  return undefined;
}
