import { PHONE_READS } from "@dohc/workspace-contracts/phone-reads";
import { okAnswer, parse } from "./api";
import { ServerError, type ServerClient } from "./client";
import { readDescription, readPage, type RecordCursor } from "./phoneCollections";
import { receivedCanvasPath } from "./receivedCanvases";

function listOperation<T>(
  client: ServerClient,
  shareId: string,
  operation: string,
  args: object,
  read: (result: unknown) => T | null,
  signal: AbortSignal,
) {
  return client.send(
    "POST",
    receivedCanvasPath(shareId) + "/lists",
    (body) => {
      const answer = okAnswer(body);
      return answer ? read(answer.result) : null;
    },
    { operation, args },
    { signal },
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
    (value) => readDescription(value, datasetId),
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
