import { collectionWords } from "@dohc/interface-words/collections";
import type { FieldDefinition } from "@dohc/workspace-contracts/collection";
import { validateFieldValue } from "@dohc/workspace-contracts/collection-values";
import { workspaceNameError } from "@dohc/workspace-contracts/workspace-paths";
import {
  DocumentCollectionSummary as Summary,
  PHONE_READS,
} from "@dohc/workspace-contracts/phone-reads";
import { valueOf, type Draft } from "../collections/collectionFields";
import type { z } from "zod";
import { each, isFields, okAnswer, parse, segment, text } from "./api";
import type { ServerClient } from "./client";
import { FILE_WRITE_TIMEOUT_MS } from "./fileWrites";
import type { RecordValue } from "./phoneCollections";
import { earlierCursor, isCursor, type Read } from "./workspaceReads";

export const DocumentCollectionSummary = Summary;
// Readonly only at the top: its fields go to readers of FieldDefinition, whose options are mutable.
export type DocumentCollectionSummary = Readonly<z.output<typeof DocumentCollectionSummary>>;

export interface DocumentCollectionRecord {
  readonly path: string;
  readonly objectId: string;
  readonly recordId: string | null;
  readonly title: string;
  readonly values: Readonly<Record<string, RecordValue>>;
}

export type DocumentCollectionRecordsPage =
  | {
      readonly kind: "ready";
      readonly collection: DocumentCollectionSummary;
      readonly records: readonly DocumentCollectionRecord[];
      readonly relationLabels: Readonly<Record<string, string>>;
      /** Each linked record's path, by record ID; empty from an older server. */
      readonly relationPaths: Readonly<Record<string, string>>;
      readonly nextPath: string | null;
      /** A search left records unread past the server's scan limit. */
      readonly truncated: boolean;
    }
  | { readonly kind: "missing" };

export type DocumentCollectionWriteRefusal =
  | "folder-occupied"
  | "path-exists"
  | "not-found"
  | "stale-object"
  | "live-active"
  | "edit-refused";

export type DocumentCollectionWriteResult =
  | {
      readonly ok: true;
      readonly path: string;
      readonly objectId: string;
      readonly recordId?: string;
    }
  | {
      readonly ok: false;
      readonly refusal: DocumentCollectionWriteRefusal;
      readonly reason: string;
    };

const REFUSALS = new Set([
  "folder-occupied",
  "path-exists",
  "not-found",
  "stale-object",
  "live-active",
  "edit-refused",
]);

function readRecord(item: unknown): DocumentCollectionRecord | null {
  if (
    !isFields(item) ||
    !text(item.path, 1024) ||
    !text(item.objectId, 256) ||
    (item.recordId !== null && !text(item.recordId, 64)) ||
    !text(item.title, 1024) ||
    !isFields(item.values)
  )
    return null;
  return {
    path: item.path,
    objectId: item.objectId,
    recordId: item.recordId,
    title: item.title,
    values: item.values as Readonly<Record<string, RecordValue>>,
  };
}

const opRead = <T>(
  client: ServerClient,
  workspaceId: string,
  operation: string,
  args: object,
  parse: (result: unknown) => T | null,
  signal: AbortSignal,
): Promise<Read<T>> =>
  client.send(
    "POST",
    `/sync/${segment(workspaceId)}/ops/${operation}`,
    (body) => {
      const answer = okAnswer(body);
      if (!answer || !isCursor(answer.cursor)) return null;
      const value = parse(answer.result);
      return value === null ? null : { value, cursor: answer.cursor };
    },
    args,
    { signal },
  );

export async function readDocumentCollections(
  client: ServerClient,
  workspaceId: string,
  signal: AbortSignal,
): Promise<Read<readonly DocumentCollectionSummary[]>> {
  const all: DocumentCollectionSummary[] = [];
  const seen = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor = "";
  let afterPath: string | undefined;
  while (true) {
    const prev = afterPath;
    const next = await opRead(
      client,
      workspaceId,
      "documentCollections",
      prev ? { afterPath: prev } : {},
      (result) => {
        const answer = parse(PHONE_READS.documentCollections, result);
        const nextPath = answer?.nextPath ?? null;
        if (
          !answer ||
          (nextPath !== null &&
            (seenCursors.has(nextPath) || (prev !== undefined && nextPath <= prev)))
        )
          return null;
        return { collections: answer.collections, nextPath };
      },
      signal,
    );
    cursor = cursor ? earlierCursor(cursor, next.cursor) : next.cursor;
    for (const item of next.value.collections) {
      if (!seen.has(item.path)) {
        seen.add(item.path);
        all.push(item);
      }
    }
    if (!next.value.nextPath) break;
    seenCursors.add(next.value.nextPath);
    afterPath = next.value.nextPath;
  }
  return { value: all, cursor };
}

export function readDocumentCollectionRecords(
  client: ServerClient,
  workspaceId: string,
  input: {
    readonly collectionPath: string;
    readonly afterPath?: string;
    readonly limit?: number;
    readonly search?: string;
  },
  signal: AbortSignal,
): Promise<Read<DocumentCollectionRecordsPage>> {
  const args: Record<string, unknown> = { collectionPath: input.collectionPath };
  if (input.afterPath !== undefined) args.afterPath = input.afterPath;
  if (input.limit !== undefined) args.limit = input.limit;
  if (input.search) args.search = input.search;
  return opRead(
    client,
    workspaceId,
    "documentCollectionRecords",
    args,
    (result) => {
      if (!isFields(result)) return null;
      if (result.ok === false && result.refusal === "not-found") return { kind: "missing" };
      if (result.ok !== true) return null;
      const collection = parse(DocumentCollectionSummary, result.collection);
      const records = each(result.records, readRecord);
      if (
        !collection ||
        !records ||
        !isFields(result.relationLabels) ||
        (result.nextPath !== null && !text(result.nextPath, 1024))
      )
        return null;
      const texts = (raw: unknown) =>
        isFields(raw)
          ? Object.fromEntries(
              Object.entries(raw).filter((entry): entry is [string, string] =>
                text(entry[1], 1024),
              ),
            )
          : {};
      return {
        kind: "ready",
        collection,
        records,
        relationLabels: texts(result.relationLabels),
        relationPaths: texts(result.relationPaths),
        nextPath: result.nextPath,
        truncated: result.truncated === true,
      };
    },
    signal,
  );
}

/** Where each record ID's record is, by ID, with its title; an ID with no record the server shows is left out. */
export function readDocumentRecordLinks(
  client: ServerClient,
  workspaceId: string,
  ids: readonly string[],
  signal: AbortSignal,
): Promise<Read<Readonly<Record<string, { readonly path: string; readonly title: string }>>>> {
  return opRead(
    client,
    workspaceId,
    "documentRecordLinks",
    { ids },
    (result) => parse(PHONE_READS.documentRecordLinks, result)?.links ?? null,
    signal,
  );
}

function readWriteResult(body: unknown): DocumentCollectionWriteResult | null {
  const answer = okAnswer(body);
  const result = answer && isFields(answer.result) ? answer.result : null;
  if (!result || typeof result.ok !== "boolean") return null;
  if (result.ok) {
    if (
      !text(result.path, 1024) ||
      !text(result.objectId, 256) ||
      (result.recordId !== undefined && !text(result.recordId, 64))
    )
      return null;
    return {
      ok: true,
      path: result.path,
      objectId: result.objectId,
      ...(result.recordId !== undefined ? { recordId: result.recordId } : {}),
    };
  }
  return typeof result.refusal === "string" &&
    REFUSALS.has(result.refusal) &&
    text(result.reason, 512)
    ? {
        ok: false,
        refusal: result.refusal as DocumentCollectionWriteRefusal,
        reason: result.reason,
      }
    : null;
}

export function documentCollectionWrites(client: ServerClient, workspaceId: string) {
  const run = (operation: string, args: object, signal?: AbortSignal) =>
    client.send("POST", `/sync/${segment(workspaceId)}/ops/${operation}`, readWriteResult, args, {
      signal,
      timeoutMs: FILE_WRITE_TIMEOUT_MS,
    });
  return {
    createCollection: (
      input: { readonly folder: string; readonly name?: string; readonly requestId: string },
      signal?: AbortSignal,
    ) => run("createDocumentCollection", input, signal),
    createRecord: (
      input: { readonly collectionPath: string; readonly name: string; readonly requestId: string },
      signal?: AbortSignal,
    ) => run("createDocumentRecord", input, signal),
    editRecordFields: (
      input: {
        readonly path: string;
        readonly expectedObjectId: string;
        readonly fields: Readonly<Record<string, RecordValue>>;
        readonly requestId: string;
      },
      signal?: AbortSignal,
    ) => run("editDocumentRecordFields", input, signal),
  };
}

export function validateCollectionFolderName(
  entered: string,
): { readonly ok: true; readonly folder: string } | { readonly ok: false; readonly error: string } {
  const folder = entered.trim();
  if (!folder) return { ok: false, error: collectionWords.collectionNameRequired };
  if (
    folder.includes("/") ||
    folder.includes("\\") ||
    folder.startsWith(".") ||
    workspaceNameError(folder, "win32") !== null
  )
    return { ok: false, error: collectionWords.invalidCollectionName };
  return { ok: true, folder };
}

export function coerceDocumentFieldValue(
  field: FieldDefinition,
  draft: Draft,
):
  | { readonly ok: true; readonly value: RecordValue }
  | { readonly ok: false; readonly error: string } {
  if (field.type === "button") return { ok: false, error: collectionWords.propertyRefused };
  const parsed = valueOf(
    {
      type: field.type === "person" ? "text" : field.type,
      options: field.type === "select" || field.type === "multi-select" ? field.options : [],
      ...(field.type === "relation" ? { relation: { many: field.many } } : {}),
    },
    draft,
  );
  if (!parsed) return { ok: false, error: collectionWords.enterNumber };
  const value =
    field.type === "person" && typeof parsed.value === "string"
      ? parsed.value.trim() || null
      : parsed.value;
  const checked = validateFieldValue(field, value);
  if (checked.status === "flagged") {
    if (checked.reason.code === "invalid-url")
      return { ok: false, error: collectionWords.enterUrl };
    if (checked.reason.code === "expected-number" || checked.reason.code === "number-not-finite")
      return { ok: false, error: collectionWords.enterNumber };
    return { ok: false, error: collectionWords.propertyRefused };
  }
  return { ok: true, value };
}
