import { sharingWords } from "@dohc/interface-words/sharing";
import { APP_BACKEND_REQUEST_BYTES } from "@dohc/security-contract/app-backend";
import { PHONE_READS } from "@dohc/workspace-contracts/phone-reads";
import { isFields, okAnswer, parse } from "./api";
import { ServerError, type ServerClient } from "./client";
import {
  readDescription,
  readPage,
  readChangeAnswer,
  readCreateAnswer,
  readDeleteAnswer,
  type ChangeAnswer,
  type CreateAnswer,
  type DeleteAnswer,
  type FieldChange,
  type RecordCreate,
  type RecordDelete,
  type RecordCursor,
} from "./phoneCollections";
import { receivedCanvasPath } from "./receivedCanvases";

function listOperation<T>(
  client: ServerClient,
  shareId: string,
  operation: string,
  args: object,
  read: (result: unknown) => T | null,
  signal?: AbortSignal,
  writeRevision?: string,
) {
  return client.send(
    "POST",
    receivedCanvasPath(shareId) + "/lists",
    (body) => {
      const answer = okAnswer(body);
      return answer ? read(answer.result) : null;
    },
    { operation, args, ...(writeRevision ? { writeRevision } : {}) },
    { signal },
  );
}

export type ListWrite = { writeRevision: string } & (
  | { operation: "collectionEdit"; args: FieldChange }
  | { operation: "collectionCreate"; args: RecordCreate }
  | { operation: "collectionDelete"; args: RecordDelete }
);

// Measure the full JSON envelope, including escaping, before locking a draft for retry.
export function listWriteProblem(write: ListWrite) {
  const bytes = new TextEncoder().encode(JSON.stringify(write)).byteLength;
  return bytes > APP_BACKEND_REQUEST_BYTES
    ? sharingWords.largeListChange(bytes, APP_BACKEND_REQUEST_BYTES)
    : null;
}

/** Takes no signal: only its sign-in's end cancels a change on its way. */
export function writeList(client: ServerClient, shareId: string, write: ListWrite) {
  const { operation, args, writeRevision } = write;
  return listOperation<ChangeAnswer | CreateAnswer | DeleteAnswer>(
    client,
    shareId,
    operation,
    args,
    (value) => {
      if (operation === "collectionEdit") return readChangeAnswer(value);
      if (operation === "collectionCreate") return readCreateAnswer(value);
      return readDeleteAnswer(value);
    },
    undefined,
    writeRevision,
  );
}

export type ListCursor = string | RecordCursor | null;

export async function readLists(
  client: ServerClient,
  shareId: string,
  datasetId: string | undefined,
  tableId: string | undefined,
  cursor: ListCursor,
  signal: AbortSignal,
) {
  if (!datasetId) {
    const page = await listOperation(
      client,
      shareId,
      "collections",
      cursor ? { cursor } : {},
      (value) => parse(PHONE_READS.collections, value),
      signal,
    );
    if (page.nextCursor && page.nextCursor === cursor) throw new ServerError("invalid");
    return { kind: "lists" as const, items: page.collections, next: page.nextCursor };
  }
  const description = await listOperation(
    client,
    shareId,
    "collection",
    { datasetId },
    (value) => {
      const parsed = readDescription(value, datasetId);
      if (!parsed || !isFields(value)) return null;
      const { writeRevision } = value;
      if (
        writeRevision !== undefined &&
        (typeof writeRevision !== "string" || !/^[a-f0-9]{64}$/u.test(writeRevision))
      )
        return null;
      return { ...parsed, writeRevision };
    },
    signal,
  );
  if (!tableId && description.tables.length !== 1)
    return { kind: "tables" as const, description, next: null };
  const table = tableId
    ? description.tables.find((t) => t.tableId === tableId)
    : description.tables[0];
  if (!table) throw new ServerError("not-found");
  const page = table.canRead
    ? await listOperation(
        client,
        shareId,
        "collectionRecords",
        { datasetId, tableId: table.tableId, ...(cursor ? { after: cursor } : {}) },
        (value) => readPage(value, table),
        signal,
      )
    : null;
  const next = page?.status === "ready" ? page.next : null;
  if (next && typeof cursor === "object" && next.id === cursor?.id)
    throw new ServerError("invalid");
  return { kind: "records" as const, description, table, page, next };
}
export type ListResult = Awaited<ReturnType<typeof readLists>>;
