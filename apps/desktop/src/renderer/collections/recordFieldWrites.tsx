import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { frontmatterEditsRefused } from "@dohc/ydoc-projection/frontmatter";
import {
  frontmatterMapValues,
  patchFrontmatter,
  setFrontmatterValue,
} from "@dohc/ydoc-projection/frontmatter-map";
import { PROPERTIES_READ_ONLY_REASON } from "../markdown/frontmatter";
import type { CollectionCellChange } from "@dohc/collection-views";
import type { TableCellStatus } from "@dohc/collection-views/table";
import type { CollectionRecord, CollectionValue } from "@dohc/workspace-contracts";
import { useEngineDoc } from "../collab/useEngineDoc";
import { useReopenKey } from "../documentVersionKey";
import { useBoundNoteCheck } from "../editor/lossyNote";
import { useRecordSourceCheck } from "./recordSourceCheck";
import { SecondaryButton } from "../ui/controls";
import { CopyButton } from "../ui/CopyButton";
import { OpenExternallyLink } from "../fileInspectorUi";
import { ShellErrorReporter } from "../shell/useShellError";
import { addSelectOption } from "./schemaAuthoring";
import { settleSharedMoves } from "../canvas/unsentSharedMoves";
import { settleTableSaves } from "../transactionalWriteQueue";
import { rewriteCollectionSchema } from "./schemaWrite";

// The global host keeps accepted edits alive when navigation unmounts a page.
// It writes through one live document at a time, preserving engine history.

// The live document field PropertiesPanel writes; one name for one thing.
const FRONTMATTER_FIELD = "frontmatter";

// Main's settle retries grow from 800 ms to a 10 s cap. Report a persistent
// lock after that retry window; the engine already holds the edit durably.
export const FILE_LOCKED_REPORT_MS = 15_000;

export const COLLECTION_WRITE_STALL_MS = 20_000;
const TABLE_SAVES_MS = 2_000;

export const RECORD_ADMISSION_WAIT_MS = 45_000;

const OWNER_WAITING_MESSAGE = "Waiting for the owner's dohc";

/**
 * Frontmatter values are what js-yaml round-trips. The one indexed shape it
 * cannot carry as-is is bigint (the engine's wire marker for big integers):
 * write it back as a number when exact, else as its decimal text.
 */
export function frontmatterWriteValue(value: CollectionValue): unknown {
  if (typeof value === "bigint") {
    const max = BigInt(Number.MAX_SAFE_INTEGER);
    return value <= max && value >= -max ? Number(value) : value.toString();
  }
  if (Array.isArray(value)) return value.map(frontmatterWriteValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, frontmatterWriteValue(entry)]),
    );
  }
  return value;
}

/**
 * Applies a cell edit and holds its lease until the asynchronous save settles.
 * A `createOption` edit first writes its option to the collection's schema —
 * under the queue's ownership, so lineage gates wait for the whole edit and a
 * preparation failure retains it whole. A persistent file lock releases the
 * queue once the engine owns the edit.
 */
export function CollectionRecordFieldWrite({
  workspaceId,
  collectionPath,
  change,
  createOption,
  newRecord = false,
  removesField = false,
  onPrepared,
  onPreparationStarted,
  onMutationStarted,
  onApplied,
  onDurabilityConfirmed,
  onSettled,
  onHeldDurably,
  onFailed,
  onWaiting,
}: {
  workspaceId: string;
  collectionPath: string;
  change: CollectionCellChange;
  // A select option the schema must contain before the cell value writes;
  // undefined for a plain edit or once the schema write landed.
  createOption?: string;
  newRecord?: boolean;
  // An undo of an edit to a field the record had none of: the field goes, rather than holding null.
  removesField?: boolean;
  // The option's schema write landed: the queue clears it from the entry so
  // a later failure's retry does not redo a landed schema write.
  onPrepared: () => void;
  onPreparationStarted?: (controller: AbortController) => () => void;
  onMutationStarted?: () => () => void;
  // The field's value just before the edit, read from the live record: undefined when it had none.
  onApplied?: (before: CollectionValue | undefined) => void;
  onDurabilityConfirmed?: (message: string) => void;
  // The engine confirmed the save settled: the change is on disk.
  onSettled: () => void;
  // The settle committed but the file is locked: the engine holds the write
  // durably and retries, so the queue reports and moves on — NOT a failure.
  onHeldDurably: (message: string) => void;
  // The change did NOT reach the engine: the queue must retain it. The full
  // state line to show, or null for the generic one.
  // `unanswered`: nothing was asked of the record, as with no connection, so nothing said no.
  onFailed: (message: string | null, recoveryOnly?: boolean, unanswered?: boolean) => void;
  onWaiting?: (message: string | null) => void;
}) {
  // The record's file is checked before its session opens, and the session's
  // own document again once it binds. A lossy note (CONTEXT.md) refuses.
  const source = useRecordSourceCheck(workspaceId, change.recordPath);
  // The key the record's open editor uses, so the edit lands in its session.
  const reopenKey = useReopenKey(workspaceId);
  const docState = useEngineDoc({
    workspaceId,
    path: change.recordPath,
    enabled: source.state === "clear",
    reopenKey,
  });
  const session = useBoundNoteCheck({
    open: change.recordPath,
    doc: docState.doc,
    headSha256: docState.headSha256,
  });
  const checkedClear = source.state === "clear" && session === "clear";
  useEffect(() => {
    if (source.state === "lossy" || session === "lossy") onFailed(LOSSY_RECORD_MESSAGE);
    else if (source.state === "unreadable") onFailed(UNREAD_RECORD_MESSAGE, false, true);
  }, [source.state, session, onFailed]);
  const applied = useRef(false);
  const sawSaving = useRef(false);
  // The session the edit went into. A session opened later never carried it.
  const appliedDoc = useRef<typeof docState.doc>(null);
  const prepStarted = useRef(false);
  const alive = useRef(true);
  const [preparationAbort] = useState(() => new AbortController());
  const releasePreparation = useRef<(() => void) | undefined>(undefined);
  const lockedReport = useRef<ReturnType<typeof setTimeout> | null>(null);
  const admissionWait = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [ownerWait, setOwnerWait] = useState<"none" | "waiting" | "expired">("none");
  useEffect(
    () => () => {
      alive.current = false;
      preparationAbort.abort();
      releasePreparation.current?.();
      if (lockedReport.current !== null) clearTimeout(lockedReport.current);
      if (admissionWait.current !== null) clearTimeout(admissionWait.current);
    },
    [],
  );

  const awaitsOwner =
    newRecord &&
    (docState.sharedWaiting?.relayNotReady === true || docState.sharedWaiting?.awaitsHost === true);
  useEffect(() => {
    if (!awaitsOwner || admissionWait.current !== null) return;
    setOwnerWait("waiting");
    admissionWait.current = setTimeout(() => setOwnerWait("expired"), RECORD_ADMISSION_WAIT_MS);
  }, [awaitsOwner]);
  const openWaiting =
    docState.sharedWaiting?.state === "pending" || (awaitsOwner && ownerWait !== "expired");

  useEffect(() => {
    onWaiting?.(
      docState.sharedWaiting?.state === "pending"
        ? docState.sharedWaiting.message
        : ownerWait === "waiting" && !docState.available
          ? OWNER_WAITING_MESSAGE
          : null,
    );
  }, [docState.sharedWaiting, docState.available, ownerWait, onWaiting]);

  useEffect(() => {
    if (accessRefusals.has(workspaceId) || !checkedClear) return;
    if (createOption === undefined || prepStarted.current || docState.opening) return;
    if (!docState.available || !docState.doc) {
      if (openWaiting) return;
      onFailed(docState.sharedWaiting?.message ?? null, false, true);
      return;
    }
    if (docState.doc.getMap(FRONTMATTER_FIELD).get("id") !== change.recordId) {
      onFailed("This file no longer contains the original record. Your change is still here.");
      return;
    }
    prepStarted.current = true;
    if (
      selectionChangedSinceEdit(
        docState.doc.getMap(FRONTMATTER_FIELD).get(change.field),
        change.previousValues,
        change.value,
      )
    ) {
      onFailed(CHANGED_SELECTION_MESSAGE, true);
      return;
    }
    releasePreparation.current = onPreparationStarted?.(preparationAbort);
    let selectionChanged = false;
    void rewriteCollectionSchema({
      workspaceId,
      collectionPath,
      mutate: (schema) => {
        if (accessRefusals.has(workspaceId)) throw new Error(WRITE_NOT_SAVED_MESSAGE);
        selectionChanged = selectionChangedSinceEdit(
          docState.doc?.getMap(FRONTMATTER_FIELD).get(change.field),
          change.previousValues,
          change.value,
        );
        if (selectionChanged) throw new Error(CHANGED_SELECTION_MESSAGE);
        const next = addSelectOption(schema, change.field, createOption);
        const field = next.fields.find((entry) => entry.name === change.field);
        const valueMatches =
          field?.type === "select"
            ? change.value === createOption
            : field?.type === "multi-select" &&
              Array.isArray(change.value) &&
              change.value.every((value) => typeof value === "string") &&
              change.value.includes(createOption);
        if (
          !field ||
          (field.type !== "select" && field.type !== "multi-select") ||
          !valueMatches ||
          !field.options.includes(createOption)
        ) {
          throw new Error(
            "This field changed. Copy your value, or retry after restoring the field.",
          );
        }
        return next;
      },
      signal: preparationAbort.signal,
      onMutationStarted,
    }).then((result) => {
      // An unmounted writer's result must not settle a write it no longer
      // owns. A retry belongs to a fresh writer.
      if (!alive.current) return;
      if (selectionChanged) {
        onFailed(CHANGED_SELECTION_MESSAGE, true);
        return;
      }
      if (result.status === "written") {
        onPrepared();
        return;
      }
      onFailed(
        result.status === "conflict"
          ? "This Collection changed while you were editing."
          : result.detail
            ? `dohc could not update this Collection. ${result.detail}`
            : null,
        false,
        result.status === "error" && result.unanswered,
      );
    });
  }, [
    checkedClear,
    workspaceId,
    collectionPath,
    change.field,
    change.recordId,
    change.value,
    docState.opening,
    docState.available,
    docState.sharedWaiting,
    openWaiting,
    docState.doc,
    createOption,
    onPrepared,
    onPreparationStarted,
    onMutationStarted,
    onFailed,
    preparationAbort,
    change.previousValues,
  ]);

  useEffect(() => {
    if (accessRefusals.has(workspaceId) || !checkedClear) return;
    // An unprepared option edit must not touch the record yet: its value is
    // valid only once the schema write lands.
    if (applied.current || createOption !== undefined || docState.opening) return;
    if (!docState.available || !docState.doc) {
      // The open settled without a session (conflict, deletion, engine off).
      if (openWaiting) return;
      onFailed(docState.sharedWaiting?.message ?? null, false, true);
      return;
    }
    const doc = docState.doc;
    if (doc.getMap(FRONTMATTER_FIELD).get("id") !== change.recordId) {
      onFailed("This file no longer contains the original record. Your change is still here.");
      return;
    }
    if (
      selectionChangedSinceEdit(
        doc.getMap(FRONTMATTER_FIELD).get(change.field),
        change.previousValues,
        change.value,
      )
    ) {
      onFailed(CHANGED_SELECTION_MESSAGE, true);
      return;
    }
    if (frontmatterEditsRefused(doc)) {
      onFailed(PROPERTIES_READ_ONLY_REASON);
      return;
    }
    const fields = frontmatterMapValues(doc.getMap(FRONTMATTER_FIELD));
    const before = Object.hasOwn(fields, change.field)
      ? (fields[change.field] as CollectionValue)
      : undefined;
    if (removesField && before === undefined) {
      // The field is already gone, so no save follows: the write is done here.
      applied.current = true;
      appliedDoc.current = doc;
      onApplied?.(undefined);
      onSettled();
      return;
    }
    try {
      if (removesField) patchFrontmatter(doc, new Map(), [change.field]);
      else setFrontmatterValue(doc, change.field, frontmatterWriteValue(change.value));
    } catch {
      onFailed(PROPERTIES_READ_ONLY_REASON);
      return;
    }
    applied.current = true;
    appliedDoc.current = doc;
    onApplied?.(before);
  }, [
    removesField,
    checkedClear,
    docState.opening,
    docState.available,
    docState.sharedWaiting,
    openWaiting,
    docState.doc,
    change,
    workspaceId,
    createOption,
    onFailed,
    onApplied,
    onSettled,
  ]);

  useEffect(() => {
    if (!applied.current) return;
    // A version key change can move this writer to a new session, whose save
    // state says nothing about the edit. Unless the engine already holds the
    // edit, fail it so Retry applies it again.
    if (docState.doc !== appliedDoc.current) {
      if (lockedReport.current === null) onFailed(null, false, true);
      return;
    }
    if (docState.deletedWhileEditing || docState.readOnlyWhileEditing) {
      onFailed(
        docState.saveError ? `${WRITE_NOT_SAVED_MESSAGE} ${docState.saveError}` : null,
        false,
        !docState.deletedWhileEditing &&
          (docState.readOnlyCause === "reconnecting" ||
            docState.readOnlyCause === "lineage-failure"),
      );
      return;
    }
    switch (docState.saveState.kind) {
      case "saving":
        sawSaving.current = true;
        return;
      case "saved-here":
        // Only a "saved" AFTER our own edit was staged counts: the session
        // opens in "saved", and releasing on that one would race the flush.
        if (sawSaving.current) onSettled();
        return;
      case "file-locked":
        // The engine journal owns this edit and keeps retrying the file.
        // Arm once so intermediate "saving" events cannot restart the window.
        {
          const file = change.recordPath.split("/").at(-1) ?? change.recordPath;
          const message = `dohc kept this change while another program had ${file} open. It applies when the file is free.`;
          onDurabilityConfirmed?.(message);
          if (lockedReport.current === null) {
            lockedReport.current = setTimeout(() => {
              onHeldDurably(message);
            }, FILE_LOCKED_REPORT_MS);
          }
        }
        return;
      case "saved-to-host":
        onHeldDurably("The host has this change. This device's file may still be updating.");
        return;
      case "pending-share":
        onHeldDurably(
          "This change is kept on this device. The shared file updates when the delivery completes.",
        );
        return;
      case "error":
      case "changed-on-disk":
      case "kept-in-history":
        onFailed(
          docState.saveError ? `${WRITE_NOT_SAVED_MESSAGE} ${docState.saveError}` : null,
          false,
          docState.saveUnanswered,
        );
        return;
      case "unknown":
        break;
    }
  }, [
    docState.doc,
    docState.saveState,
    docState.deletedWhileEditing,
    docState.readOnlyWhileEditing,
    docState.readOnlyCause,
    docState.saveError,
    docState.saveUnanswered,
    change.recordPath,
    onSettled,
    onHeldDurably,
    onDurabilityConfirmed,
    onFailed,
  ]);

  return null;
}

/** An undo puts the field's earlier value back, or takes the field out of a record that had none. */
export type CollectionFieldUndo = "put-back" | "remove-field";

export type CollectionFieldWrite = {
  id: number;
  workspaceId: string;
  collectionPath: string;
  change: CollectionCellChange;
  lineage: number;
  // Settlement committed the index; a query started after this callback can
  // acknowledge the edit. An already-running query cannot.
  // `before` holds the field's value just before this write, when it applied here: undefined when it had none.
  onIndexed?: (before?: { value: CollectionValue | undefined }) => void;
  onDiscarded?: () => void;
  // The write left the queue for the retained failures, where its value
  // waits with its retry and its copy. It can run again after a retry.
  onRetained?: () => void;
  // A select option the collection's schema must gain before the cell value
  // writes. Cleared when that schema write lands, so a retry after a later
  // failure replays only what did not land. Undefined for a plain edit.
  createOption?: string;
  opensNewRecord?: boolean;
  // An undo: finding its field changed since, it leaves the newer value and keeps nothing to retry.
  undo?: CollectionFieldUndo;
  // The answer was no, now or after a retry.
  onRefused?: () => void;
};

// A write that did NOT reach the engine, retained whole: the accepted value
// belongs to the user until a retry lands it or the user discards it. A
// file-locked settle is NOT one of these — the engine already holds that
// write durably.
export type CollectionWriteFailure = CollectionFieldWrite & {
  message: string;
  superseded?: boolean;
  recoveryOnly?: boolean;
  // What a person typed for a record dohc could not create, kept to copy.
  // It is no write of a record's file: `change` names the Collection, and
  // its value holds the typed values by field.
  newRecord?: boolean;
};

export type CollectionWriteStatus = {
  // The failure line the page's state slot shows, or null. A new write for
  // the collection clears it; a failed settle repaints it.
  error: string | null;
  waiting?: string | null;
  // Grows once per settled write. The engine's index updates when a settled
  // write applies, so a mounted page re-reads on change instead of waiting
  // for the activity event.
  settled: number;
};

const EMPTY_STATUS: CollectionWriteStatus = Object.freeze({
  error: null,
  settled: 0,
});

// A memory bound, not a UX target (MAX_COLLECTION_VIEWS posture): at the
// bound the oldest idle status gives way. Entries with a queued write or a
// visible failure stay.
export const MAX_COLLECTION_WRITE_STATUSES = 100;

type WriteTarget = Pick<
  CollectionFieldWrite,
  "id" | "workspaceId" | "collectionPath" | "lineage" | "change"
>;

// A write that left the queue shows until a read that started after it shows its record; a held one's receipt then waits for Dismiss.
type LandedWrite = WriteTarget & { landing: number; held: string | null; read: boolean };

let queue: readonly CollectionFieldWrite[] = [];
let failures: readonly CollectionWriteFailure[] = [];
let landed: readonly LandedWrite[] = [];
let landings = 0;
const dismissedFailures = new Set<number>();
let nextWriteId = 0;
let appliedWrite: {
  id: number;
  durableMessage: string | null;
  stalled: boolean;
  before: CollectionValue | undefined;
} | null = null;
const statuses = new Map<string, CollectionWriteStatus>();
// Workspaces whose cell edits a path/lineage operation paused, refcounted:
// Explorer's runChanges and a version restore can overlap, and editing
// resumes only when the LAST operation releases.
const pausedWorkspaces = new Map<string, number>();
const accessRefusals = new Map<string, string>();
const workspaceLineages = new Map<string, number>();
const schemaMutations = new Map<symbol, { workspaceId: string }>();
const schemaPreparations = new Map<number, AbortController>();
const listeners = new Set<() => void>();

function settleNewRecordWrites(write: CollectionFieldWrite): void {
  if (!write.opensNewRecord) return;
  queue = queue.map((later) =>
    later.opensNewRecord &&
    later.workspaceId === write.workspaceId &&
    later.change.recordId === write.change.recordId
      ? { ...later, opensNewRecord: false }
      : later,
  );
}

function retainSchemaMutation(workspaceId: string): () => void {
  const id = Symbol();
  schemaMutations.set(id, { workspaceId });
  notify();
  return () => {
    schemaMutations.delete(id);
    notify();
  };
}

// What an edit refused during a pause shows; the failure row's Retry is the
// next step once the operation finishes.
const PAUSED_REFUSAL_MESSAGE =
  "dohc did not save this change because a file operation was in progress.";
const WRITE_NOT_SAVED_MESSAGE = "dohc did not save this change.";
const STALE_LINEAGE_MESSAGE =
  "This workspace changed versions or restored earlier work. Copy your unsaved value before discarding it.";
const SUPERSEDED_MESSAGE =
  "A newer edit replaced this value. Copy your unsaved value before discarding it.";
const SAVE_UNCONFIRMED_MESSAGE =
  "dohc has not confirmed this save yet. Keep dohc open until saving finishes.";
const UNREAD_RECORD_MESSAGE =
  "dohc did not save this change because it could not read this record to check it.";
const LOSSY_RECORD_MESSAGE =
  "dohc did not save this change because it would rewrite parts of this record dohc cannot show. Open the record to edit it externally.";
const COPY_UNSAVED_RECORD = "Copy what you typed before discarding it.";
const CHANGED_SELECTION_MESSAGE =
  "This selection changed since your edit. Copy your unsaved value before discarding it.";
const UNDO_CHANGED_MESSAGE = "This field changed after your edit, so Undo left it as it is.";
export const EDITS_PAUSED_MESSAGE = "Editing is paused while dohc changes files in this workspace.";

function sameCollectionValue(left: unknown, right: CollectionValue): boolean {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object")
    return false;
  if (Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      left.length === right.length &&
      right.every((value, index) => sameCollectionValue(left[index], value))
    );
  }
  if (Array.isArray(left)) return false;
  const keys = Object.keys(right);
  return (
    keys.length === Object.keys(left).length &&
    keys.every(
      (key) =>
        Object.hasOwn(left, key) &&
        sameCollectionValue((left as Record<string, unknown>)[key], right[key]!),
    )
  );
}

function sameSelectionValue(left: unknown, right: CollectionValue): boolean {
  const a = left ?? [];
  const b = right ?? [];
  // Flagged values can still be repaired. An unchanged raw value is safe
  // to replace even when it is not a valid selection yet.
  if (sameCollectionValue(a, b)) return true;
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  const expected = new Set(b);
  return (
    a.length === b.length &&
    new Set(a).size === a.length &&
    expected.size === b.length &&
    a.every((value) => typeof value === "string" && expected.has(value))
  );
}

function selectionChangedSinceEdit(
  current: unknown,
  previousValues: readonly CollectionValue[] | undefined,
  desired: CollectionValue,
): boolean {
  return (
    previousValues !== undefined &&
    !previousValues.some((base) => sameSelectionValue(current, base)) &&
    !sameSelectionValue(current, desired)
  );
}

function sameField(left: WriteTarget, right: WriteTarget): boolean {
  return (
    left.workspaceId === right.workspaceId &&
    left.lineage === right.lineage &&
    left.change.recordId === right.change.recordId &&
    left.change.recordPath === right.change.recordPath &&
    left.change.field === right.change.field
  );
}

// Every retained or queued input takes the same ordering boundary, including
// callbacks refused during a pause. Keep the marker after newer work settles.
function recordWriteOrder(write: CollectionFieldWrite): boolean {
  const superseded =
    queue.some((later) => later.id > write.id && sameField(write, later)) ||
    failures.some((later) => later.id > write.id && sameField(write, later));
  failures = failures.map((failure) =>
    !failure.superseded && write.id > failure.id && sameField(failure, write)
      ? { ...failure, superseded: true }
      : failure,
  );
  return superseded;
}

/** Answers whether a newer edit of the same field took its place. */
function retainFailure(
  write: CollectionFieldWrite,
  message: string,
  recoveryOnly = false,
): boolean {
  const superseded = recordWriteOrder(write);
  failures = [...failures, { ...write, message, superseded, recoveryOnly }];
  write.onRetained?.();
  return superseded;
}

/**
 * Keeps what a person typed for a record dohc could not create, in the
 * retained list of its own workspace: the Collection, why, and the values
 * to copy. The list outlives the workspace's shell, so the entry is there
 * when the window shows another workspace. It has no retry, since no file
 * exists to write to: the person copies the values, then discards it.
 * Answers the entry's id.
 */
export function retainUnsavedCollectionRecord(
  workspaceId: string,
  collectionPath: string,
  values: Readonly<Record<string, CollectionValue>>,
  message: string,
): number {
  nextWriteId += 1;
  failures = [
    ...failures,
    {
      id: nextWriteId,
      workspaceId,
      collectionPath,
      lineage: collectionWriteLineage(workspaceId),
      message: `${message} ${COPY_UNSAVED_RECORD}`,
      recoveryOnly: true,
      newRecord: true,
      change: {
        recordId: "",
        recordPath: collectionPath,
        field: "New record",
        value: { ...values },
      },
    },
  ];
  notify();
  return nextWriteId;
}

/**
 * Keeps text a person typed in a record's field that dohc did not save, in
 * the retained list of its own workspace, when the workspace's shell is not
 * open to take a notice. It is never sent: the person copies it, then
 * discards it.
 */
export function retainUnsavedFieldText(
  workspaceId: string,
  collectionPath: string,
  change: Pick<CollectionCellChange, "recordId" | "recordPath" | "field">,
  text: string,
  message: string,
): void {
  nextWriteId += 1;
  failures = [
    ...failures,
    {
      id: nextWriteId,
      workspaceId,
      collectionPath,
      lineage: collectionWriteLineage(workspaceId),
      message: `${message} ${COPY_UNSAVED_RECORD}`,
      recoveryOnly: true,
      change: { ...change, value: text },
    },
  ];
  notify();
}

export function setCollectionFieldWriteAccess(workspaceId: string, refusal: string | null): void {
  if ((accessRefusals.get(workspaceId) ?? null) === refusal) return;
  if (refusal === null) accessRefusals.delete(workspaceId);
  else {
    accessRefusals.set(workspaceId, refusal);
    const blocked = queue.filter(
      (write) => write.workspaceId === workspaceId && write.id !== appliedWrite?.id,
    );
    for (const write of blocked) {
      schemaPreparations.get(write.id)?.abort();
      const superseded = retainFailure(write, WRITE_NOT_SAVED_MESSAGE);
      const key = keyFor(workspaceId, write.collectionPath);
      statuses.set(key, {
        ...(statuses.get(key) ?? EMPTY_STATUS),
        error: WRITE_NOT_SAVED_MESSAGE,
        waiting: null,
      });
      if (!superseded) write.onRefused?.();
    }
    queue = queue.filter(
      (write) => write.workspaceId !== workspaceId || write.id === appliedWrite?.id,
    );
  }
  notify();
}

function collectionWriteLineage(workspaceId: string): number {
  return workspaceLineages.get(workspaceId) ?? 0;
}

/** The workspace's lineage now, for a caller that checks a page's own before it starts work that ends in a field write. */
export function currentCollectionWriteLineage(workspaceId: string): number {
  return collectionWriteLineage(workspaceId);
}

// Called at the shell's confirmed version/restore boundary, before its
// operation releases the pause. A failed preflight never advances it.
export function advanceCollectionWriteLineage(workspaceId: string): void {
  workspaceLineages.set(workspaceId, collectionWriteLineage(workspaceId) + 1);
  notify();
}

export function useCollectionWriteLineage(workspaceId: string): number {
  return useSyncExternalStore(subscribe, () => collectionWriteLineage(workspaceId));
}

function keyFor(workspaceId: string, collectionPath: string): string {
  // JSON quotes each part, so two different keys cannot collide.
  return JSON.stringify([workspaceId, collectionPath]);
}

function notify(): void {
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function trimStatuses(): void {
  if (statuses.size <= MAX_COLLECTION_WRITE_STATUSES) return;
  for (const [key, status] of statuses) {
    if (statuses.size <= MAX_COLLECTION_WRITE_STATUSES) return;
    if (status.error !== null) continue;
    const queued = queue.some((write) => keyFor(write.workspaceId, write.collectionPath) === key);
    if (!queued) statuses.delete(key);
  }
}

/**
 * Queues an edit, or retains it as a failure if a file operation paused edits.
 * A callback already in flight can arrive after its control was disabled.
 * `createOption` hands the queue the whole option-create edit before any
 * schema IPC: a paused workspace refuses it without starting a schema write.
 */
export function enqueueCollectionFieldWrite(
  workspaceId: string,
  collectionPath: string,
  change: CollectionCellChange,
  createOption?: string,
  lineage = collectionWriteLineage(workspaceId),
  onIndexed?: (before?: { value: CollectionValue | undefined }) => void,
  onDiscarded?: () => void,
  onRetained?: () => void,
  opensNewRecord = false,
  undo?: CollectionFieldUndo,
  onRefused?: () => void,
): boolean {
  nextWriteId += 1;
  const key = keyFor(workspaceId, collectionPath);
  const current = statuses.get(key) ?? EMPTY_STATUS;
  const write = {
    id: nextWriteId,
    workspaceId,
    collectionPath,
    change,
    createOption,
    lineage,
    onIndexed,
    onDiscarded,
    onRetained,
    opensNewRecord,
    undo,
    onRefused,
  };
  if (
    accessRefusals.has(workspaceId) ||
    pausedWorkspaces.has(workspaceId) ||
    lineage !== collectionWriteLineage(workspaceId)
  ) {
    const message =
      lineage !== collectionWriteLineage(workspaceId)
        ? STALE_LINEAGE_MESSAGE
        : pausedWorkspaces.has(workspaceId)
          ? PAUSED_REFUSAL_MESSAGE
          : WRITE_NOT_SAVED_MESSAGE;
    retainFailure(write, message);
    statuses.set(key, { ...current, error: message });
    trimStatuses();
    notify();
    onRefused?.();
    return false;
  }
  // A new write is a new attempt: clear the stale failure.
  statuses.set(key, { ...current, error: null });
  recordWriteOrder(write);
  queue = [...queue, write];
  trimStatuses();
  notify();
  return true;
}

// The head's option landed in the schema: drop it from the entry, so a later
// failure's retry replays only the cell write. Late-callback safe: only the
// current head's own id may clear it.
function completeCollectionFieldWritePreparation(id: number): void {
  const head = queue[0];
  if (head?.id !== id || head.createOption === undefined) return;
  queue = [{ ...head, createOption: undefined }, ...queue.slice(1)];
  notify();
}

// The host's settle callbacks carry the head's id so a late or repeated
// callback from an unmounting writer cannot pop a write it does not own.
// `held` is the receipt of a write the engine keeps and retries, which completes, since nothing is lost.
function completeCollectionFieldWrite(id: number, held: string | null = null): void {
  const head = queue[0];
  if (head?.id !== id) return;
  const before = appliedWrite?.id === id ? { value: appliedWrite.before } : undefined;
  if (appliedWrite?.id === id) appliedWrite = null;
  queue = queue.slice(1);
  settleNewRecordWrites(head);
  const key = keyFor(head.workspaceId, head.collectionPath);
  landings += 1;
  const { workspaceId, collectionPath, lineage, change } = head;
  landed = [
    ...landed.filter((entry) => !sameField(entry, head)),
    { id, workspaceId, collectionPath, lineage, change, landing: landings, held, read: false },
  ];
  const current = statuses.get(key) ?? EMPTY_STATUS;
  statuses.set(key, { ...current, settled: current.settled + 1, waiting: null });
  head.onIndexed?.(before);
  notify();
}

// The write leaves the queue but NOT the app: it moves to the retained
// failures whole, so a retry can replay the exact accepted value and only an
// explicit discard may drop it. The collection's status line repaints too,
// for a page that is still mounted.
function failCollectionFieldWrite(
  id: number,
  message: string | null,
  recoveryOnly = false,
  unanswered = false,
): void {
  const head = queue[0];
  if (head?.id !== id) return;
  if (appliedWrite?.id === id) appliedWrite = null;
  queue = queue.slice(1);
  settleNewRecordWrites(head);
  const key = keyFor(head.workspaceId, head.collectionPath);
  const current = statuses.get(key) ?? EMPTY_STATUS;
  if (head.undo && message === CHANGED_SELECTION_MESSAGE) {
    statuses.set(key, { ...current, error: UNDO_CHANGED_MESSAGE, waiting: null });
    head.onRetained?.();
    notify();
    if (!queue.some((later) => sameField(head, later))) head.onRefused?.();
    return;
  }
  const line = message ?? WRITE_NOT_SAVED_MESSAGE;
  const superseded = retainFailure(head, line, recoveryOnly);
  statuses.set(key, { ...current, error: line, waiting: null });
  notify();
  if (!unanswered && !superseded) head.onRefused?.();
}

type FailureRetry = "ready" | "paused" | "refused" | "never";
function failureNow(failure: CollectionWriteFailure): { message: string; retry: FailureRetry } {
  const refusal = accessRefusals.get(failure.workspaceId);
  return failure.lineage !== collectionWriteLineage(failure.workspaceId)
    ? { message: STALE_LINEAGE_MESSAGE, retry: "never" }
    : failure.superseded
      ? { message: SUPERSEDED_MESSAGE, retry: "never" }
      : failure.recoveryOnly
        ? { message: failure.message, retry: "never" }
        : refusal !== undefined
          ? { message: refusal, retry: "refused" }
          : {
              message: failure.message,
              retry: pausedWorkspaces.has(failure.workspaceId) ? "paused" : "ready",
            };
}

/** Replays a retained failure with its original value: back onto the queue. */
export function retryCollectionFieldWrite(id: number): void {
  const failure = failures.find((entry) => entry.id === id);
  if (!failure || failureNow(failure).retry !== "ready") return;
  failures = failures.filter((entry) => entry.id !== id);
  enqueueCollectionFieldWrite(
    failure.workspaceId,
    failure.collectionPath,
    failure.change,
    failure.createOption,
    failure.lineage,
    failure.onIndexed,
    failure.onDiscarded,
    failure.onRetained,
    failure.opensNewRecord,
    failure.undo,
    failure.onRefused,
  );
}

/** The user's explicit decision to drop a retained failure's value. False when it was gone already. */
export function discardCollectionFieldWrite(id: number): boolean {
  const discarded = failures.find((entry) => entry.id === id);
  if (!discarded) return false;
  failures = failures.filter((entry) => entry.id !== id);
  discarded.onDiscarded?.();
  const key = keyFor(discarded.workspaceId, discarded.collectionPath);
  const current = statuses.get(key);
  if (current?.error === discarded.message) {
    const remaining = failures.find(
      (entry) => keyFor(entry.workspaceId, entry.collectionPath) === key,
    );
    statuses.set(key, { ...current, error: remaining?.message ?? null });
  }
  notify();
  return true;
}

/** True while an accepted cell edit has not reached its record's document. */
export function retainedCollectionFieldWritePaths(workspaceId: string): string[] {
  // A record that was never created has no file an edit could be waiting to reach.
  return [
    ...new Set(
      [...queue, ...failures.filter((failure) => !failure.newRecord)]
        .filter((write) => write.workspaceId === workspaceId)
        .map((write) => write.change.recordPath),
    ),
  ];
}

export function hasPendingCollectionFieldWrites(): boolean {
  return queue.length > 0 || schemaMutations.size > 0;
}

export function collectionFieldDelivery(workspaceId: string) {
  const here = (entry: { workspaceId: string }) => entry.workspaceId === workspaceId;
  if (failures.some(here)) return "attention";
  return queue.some(here) || [...schemaMutations.values()].some(here) ? "pending" : null;
}

/** The retained failures — writes that need a retry or an explicit discard. */
export function collectionWriteFailures(): readonly CollectionWriteFailure[] {
  return failures;
}

export function useCollectionWriteFailures(): readonly CollectionWriteFailure[] {
  return useSyncExternalStore(subscribe, collectionWriteFailures);
}

export const subscribeToCollectionFieldWrites = subscribe;

export function collectionFieldWritesAtRisk() {
  const risk = (write: CollectionFieldWrite, reason: string, settling: boolean) => ({
    key: `doc:${write.id}`,
    label: `${write.change.field} in ${write.change.recordPath.replace(/^.*\//, "")}`,
    reason,
    text: unsavedValueText(write.change.value),
    settling,
  });
  return [
    ...queue.map((write) =>
      appliedWrite?.id === write.id && appliedWrite.stalled
        ? risk(write, SAVE_UNCONFIRMED_MESSAGE, false)
        : risk(write, "dohc is still saving this change.", true),
    ),
    ...failures.map((failure) => ({
      ...risk(failure, failure.message, false),
      discard: () => discardCollectionFieldWrite(failure.id),
    })),
  ];
}

function unsavedValueText(value: unknown): string {
  return typeof value === "string"
    ? value
    : JSON.stringify(
        value,
        (_key, entry: unknown) => (typeof entry === "bigint" ? entry.toString() : entry),
        2,
      );
}

// Opening another workspace revokes the session its queued document edits and moved
// widgets still need.
export async function settlePreviousWorkspace(workspaceId: string, cancelled: () => boolean) {
  // A change to a table that has not reached this computer's file by then stays in this window, and is saved once its workspace opens again.
  await Promise.all([
    settleSharedMoves(COLLECTION_WRITE_STALL_MS),
    settleTableSaves(workspaceId, TABLE_SAVES_MS),
  ]);
  const settled = await settleCollectionFieldWrites(workspaceId, {
    stallMs: COLLECTION_WRITE_STALL_MS,
  });
  if (cancelled()) return;
  if (settled.stalled) {
    // Retain unapplied input for retry. Applied writes still need confirmation from the engine.
    abandonPendingCollectionFieldWrites(
      "dohc could not finish saving this change. Try again, or discard the unsaved change.",
      workspaceId,
    );
  }
  if (!settled.stalled && !settled.failed) return;
  const failures = collectionWriteFailures().filter(
    (failure) => failure.workspaceId !== workspaceId,
  ).length;
  return {
    message:
      failures === 0
        ? "dohc has not confirmed this save yet. Keep dohc open until saving finishes."
        : failures === 1
          ? "A Collection change in another workspace has not saved. Try again or discard it to continue."
          : "Collection changes in another workspace have not saved. Try again or discard them to continue.",
    blockedOnCollectionWrites: true as const,
  };
}

/** Admission waits for work owned by other workspaces, including retained input. */
export function useCollectionWritesBlockingAdmission(workspaceId: string): boolean {
  return useSyncExternalStore(subscribe, () => {
    const otherWorkspace = (entry: { workspaceId: string }) => entry.workspaceId !== workspaceId;
    return (
      queue.some(otherWorkspace) ||
      failures.some(otherWorkspace) ||
      [...schemaMutations.values()].some(otherWorkspace)
    );
  });
}

// Unapplied input can become a retained failure. An applied head stays under
// its writer until a real save result; a timeout cannot prove it is unsaved.
// The exclusion matches the workspace-admission drain.
export function abandonPendingCollectionFieldWrites(
  message: string,
  exceptWorkspaceId?: string,
): void {
  if (queue.length === 0) return;
  const abandoned = queue.filter(
    (write) => write.workspaceId !== exceptWorkspaceId && write.id !== appliedWrite?.id,
  );
  for (const write of abandoned) schemaPreparations.get(write.id)?.abort();
  for (const write of abandoned) retainFailure(write, message);
  const abandonedIds = new Set(abandoned.map((write) => write.id));
  queue = queue.filter((write) => !abandonedIds.has(write.id));
  for (const write of abandoned) {
    settleNewRecordWrites(write);
    const key = keyFor(write.workspaceId, write.collectionPath);
    const current = statuses.get(key);
    if (current?.waiting) statuses.set(key, { ...current, waiting: null });
  }
  if (appliedWrite && queue[0]?.workspaceId !== exceptWorkspaceId) {
    if (appliedWrite.durableMessage !== null) {
      completeCollectionFieldWrite(appliedWrite.id, appliedWrite.durableMessage);
      return;
    }
    appliedWrite.stalled = true;
  }
  notify();
}

/**
 * Rename/move remap (remapWorkbenchPaths precedent): queued and retained
 * writes name their record and collection by PATH, so they follow the same
 * projection as tabs — otherwise a write replays against the path the move
 * vacated. A null projection (deletion) keeps the original path: the write
 * then fails there and is retained for the user to discard.
 */
export function remapCollectionFieldWritePaths(
  workspaceId: string,
  project: (path: string) => string | null,
): void {
  const remap = <T extends WriteTarget>(write: T): T => {
    if (write.workspaceId !== workspaceId) return write;
    const recordPath = project(write.change.recordPath) ?? write.change.recordPath;
    const collectionPath = project(write.collectionPath) ?? write.collectionPath;
    if (recordPath === write.change.recordPath && collectionPath === write.collectionPath) {
      return write;
    }
    return { ...write, collectionPath, change: { ...write.change, recordPath } };
  };
  queue = queue.map(remap);
  failures = failures.map(remap);
  landed = landed.flatMap((entry) =>
    entry.workspaceId === workspaceId && project(entry.collectionPath) === null
      ? []
      : [remap(entry)],
  );
  const movedStatuses: Array<[string, CollectionWriteStatus]> = [];
  for (const [key, status] of statuses) {
    const [statusWorkspaceId, collectionPath] = JSON.parse(key) as [string, string];
    if (statusWorkspaceId !== workspaceId) continue;
    const projectedPath = project(collectionPath);
    if (projectedPath === collectionPath) continue;
    statuses.delete(key);
    if (projectedPath !== null) movedStatuses.push([keyFor(workspaceId, projectedPath), status]);
  }
  for (const [key, status] of movedStatuses) statuses.set(key, status);
  notify();
}

export type CollectionWriteSettleReport = {
  // EVERY retained failure in scope at resolution — including ones from
  // before the wait — so a boundary that must not continue over an
  // unresolved failure sees all of them, not only fresh ones.
  failed: number;
  // The queue stopped moving for `stallMs` with writes still queued; the
  // caller decides what a stuck queue means.
  stalled: boolean;
};

function settleWrites(
  inScope: (entry: { workspaceId: string }) => boolean,
  options?: { stallMs?: number },
): Promise<CollectionWriteSettleReport> {
  const queuePending = () => queue.some(inScope) || [...schemaMutations.values()].some(inScope);
  const failedCount = () => failures.filter(inScope).length;
  if (!queuePending()) {
    return Promise.resolve({ failed: failedCount(), stalled: false });
  }
  return new Promise((resolve) => {
    let lastQueue = queue;
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (stalled: boolean) => {
      if (stallTimer !== null) clearTimeout(stallTimer);
      unsubscribe();
      resolve({ failed: failedCount(), stalled });
    };
    const armStall = () => {
      if (options?.stallMs === undefined) return;
      if (stallTimer !== null) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => finish(true), options.stallMs);
    };
    const unsubscribe = subscribe(() => {
      if (!queuePending()) {
        finish(false);
        return;
      }
      // Any queue movement is progress; status-only notifies are not.
      if (queue !== lastQueue) {
        lastQueue = queue;
        armStall();
      }
    });
    armStall();
  });
}

/**
 * Resolves once every queued write has settled — or, with `exceptWorkspaceId`,
 * once no queued write needs a DIFFERENT workspace's renderer session (the
 * admission gate: `openWorkspace` revokes the previous workspace's session,
 * so that workspace's accepted writes must land first; the new workspace's
 * own writes settle fine after admission).
 */
export function settleCollectionFieldWrites(
  exceptWorkspaceId?: string,
  options?: { stallMs?: number },
): Promise<CollectionWriteSettleReport> {
  return settleWrites(
    (entry) => exceptWorkspaceId === undefined || entry.workspaceId !== exceptWorkspaceId,
    options,
  );
}

export type CollectionWriteOperationGuard = {
  // Resolves once no queued write targets the workspace; `failed` counts its
  // retained failures at that point, old and new. The caller reads it before
  // mutating paths.
  settled: Promise<CollectionWriteSettleReport>;
  // Resumes accepting the workspace's cell edits. Idempotent.
  release: () => void;
};

/**
 * Pauses new edits while queued edits settle before a path or version change.
 * Hold the pause through the operation and path projection, then release it.
 */
export function beginCollectionWriteOperation(
  workspaceId: string,
  options?: { stallMs?: number },
): CollectionWriteOperationGuard {
  pausedWorkspaces.set(workspaceId, (pausedWorkspaces.get(workspaceId) ?? 0) + 1);
  notify();
  let released = false;
  return {
    settled: settleWrites((entry) => entry.workspaceId === workspaceId, options),
    release: () => {
      if (released) return;
      released = true;
      const count = pausedWorkspaces.get(workspaceId) ?? 0;
      if (count <= 1) pausedWorkspaces.delete(workspaceId);
      else pausedWorkspaces.set(workspaceId, count - 1);
      notify();
    },
  };
}

/** True while an operation guard pauses the workspace's cell edits. */
export function collectionWritesPaused(workspaceId: string): boolean {
  return pausedWorkspaces.has(workspaceId);
}

/** The pause as page state: CollectionPage disables its cells and says why. */
export function useCollectionWritesPaused(workspaceId: string): boolean {
  return useSyncExternalStore(subscribe, () => collectionWritesPaused(workspaceId));
}

/** One collection's write status: the page's error line and settle count. */
export function useCollectionWriteStatus(
  workspaceId: string,
  collectionPath: string,
): CollectionWriteStatus {
  const status = useSyncExternalStore(
    subscribe,
    () => statuses.get(keyFor(workspaceId, collectionPath)) ?? EMPTY_STATUS,
  );
  const accessRefusal = useSyncExternalStore(
    subscribe,
    () => accessRefusals.get(workspaceId) ?? null,
  );
  const hasRetryableFailure = useSyncExternalStore(subscribe, () => {
    const error = statuses.get(keyFor(workspaceId, collectionPath))?.error ?? null;
    return (
      error !== null &&
      failures.some(
        (failure) =>
          failure.workspaceId === workspaceId &&
          failure.collectionPath === collectionPath &&
          failure.message === error &&
          failureNow(failure).retry !== "never",
      )
    );
  });
  return accessRefusal === null || status.error === null || !hasRetryableFailure
    ? status
    : { ...status, error: accessRefusal };
}

/** How many writes have landed. A read that started at this count shows each of them. */
export function collectionFieldWriteLandings(): number {
  return landings;
}

/** One Collection's cells as its edits stand. `readFrom` gives the landings a record's read started at; `read` takes each read's records. */
export function createCollectionCellStatuses(
  workspaceId: string,
  collectionPath: string,
  readFrom: (record: CollectionRecord) => number | undefined,
) {
  const listeners = new Set<() => void>();
  let shown = new Map<string, { status: TableCellStatus; signature: string }>();
  let version = 0;
  let unsubscribe = () => {};
  const ours = (write: WriteTarget) =>
    write.workspaceId === workspaceId &&
    write.collectionPath === collectionPath &&
    write.lineage === collectionWriteLineage(workspaceId);
  const update = () => {
    const next: typeof shown = new Map();
    const put = (write: WriteTarget, signature: string, status: () => TableCellStatus) => {
      const cell = JSON.stringify([write.change.recordId, write.change.field]);
      const last = shown.get(cell);
      next.set(cell, last?.signature === signature ? last : { status: status(), signature });
    };
    for (const entry of landed.filter(ours)) {
      const { held, change } = entry;
      if (held === null || !entry.read)
        put(entry, `pending ${entry.id}`, () => ({ state: "pending", value: change.value }));
      else
        put(entry, `held ${entry.id}`, () => ({
          state: "held",
          value: change.value,
          reason: held,
          dismiss: () => {
            landed = landed.filter((other) => other.id !== entry.id);
            notify();
          },
        }));
    }
    for (const failure of failures.filter(ours)) {
      const now = failureNow(failure);
      if (failure.newRecord || failure.superseded || dismissedFailures.has(failure.id)) continue;
      const value = failure.change.value;
      put(failure, `${now.retry} ${failure.id} ${now.message}`, () =>
        now.retry === "ready"
          ? {
              state: "unconfirmed",
              value,
              reason: now.message,
              retry: () => retryCollectionFieldWrite(failure.id),
            }
          : now.retry === "never"
            ? {
                state: "refused",
                value,
                reason: now.message,
                stored: true,
                dismiss: () => {
                  dismissedFailures.add(failure.id);
                  notify();
                },
              }
            : {
                state: "waiting",
                value,
                reason: now.retry === "paused" ? EDITS_PAUSED_MESSAGE : now.message,
              },
      );
    }
    const waiting = statuses.get(keyFor(workspaceId, collectionPath))?.waiting ?? null;
    for (const write of queue.filter(ours))
      put(write, `${write.id} ${waiting}`, () =>
        waiting === null
          ? { state: "pending", value: write.change.value }
          : { state: "waiting", value: write.change.value, reason: waiting },
      );
    if (next.size === shown.size && [...next].every(([cell, entry]) => shown.get(cell) === entry))
      return;
    shown = next;
    version += 1;
    for (const listener of [...listeners]) listener();
  };
  update();
  return {
    subscribe(listener: () => void) {
      if (listeners.size === 0) {
        unsubscribe = subscribe(update);
        update();
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) unsubscribe();
      };
    },
    get: (recordId: string, field: string) => shown.get(JSON.stringify([recordId, field]))?.status,
    version: () => version,
    held: () => [...shown.values()].findLast(({ status }) => status.state === "held")?.status,
    read(records: readonly CollectionRecord[]) {
      const shows = (entry: LandedWrite) =>
        !entry.read &&
        ours(entry) &&
        records.some(
          (record) =>
            record.id === entry.change.recordId && (readFrom(record) ?? 0) >= entry.landing,
        );
      if (!landed.some(shows)) return;
      landed = landed.flatMap((entry) =>
        !shows(entry) ? [entry] : entry.held === null ? [] : [{ ...entry, read: true }],
      );
      notify();
    },
  };
}

// Test seam: the queue is module state, so suites that enqueue writes reset
// it between tests instead of leaking a pending head into each other.
export function resetCollectionFieldWritesForTests(): void {
  queue = [];
  failures = [];
  landed = [];
  landings = 0;
  dismissedFailures.clear();
  statuses.clear();
  pausedWorkspaces.clear();
  accessRefusals.clear();
  workspaceLineages.clear();
  schemaMutations.clear();
  schemaPreparations.clear();
  nextWriteId = 0;
  appliedWrite = null;
  notify();
}

// Retry preserves the accepted value and waits until file operations finish.
function CollectionWriteFailureRow({ failure }: { failure: CollectionWriteFailure }) {
  const message = useSyncExternalStore(subscribe, () => failureNow(failure).message);
  const retry = useSyncExternalStore(subscribe, () => failureNow(failure).retry);
  // This host sits outside every notice owner, and the row's other way out
  // is a Discard that cannot be undone. A refused copy keeps its instruction
  // until the next copy starts.
  const [copyRefused, setCopyRefused] = useState(false);
  // A failed Open externally says so in place, for the same reason.
  const [openRefused, setOpenRefused] = useState<string | null>(null);
  const recoveryText = unsavedValueText(failure.change.value);
  const file = failure.change.recordPath.split("/").at(-1) ?? failure.change.recordPath;
  return (
    <div
      data-testid="collection-write-failure"
      className="flex flex-col gap-1.5 border-t border-line pt-2 first:border-t-0 first:pt-0"
    >
      <span className="truncate text-[12px] text-subtle">
        {failure.change.field} in {file}
      </span>
      <span className="text-[12px] text-ink">
        {message}
        {/* Read-only properties are edited in the system's app for the file. */}
        {message === PROPERTIES_READ_ONLY_REASON ? (
          <>
            {" "}
            <span className="contents" onClickCapture={() => setOpenRefused(null)}>
              <OpenExternallyLink
                testId="collection-write-open-externally"
                workspaceId={failure.workspaceId}
                path={failure.change.recordPath}
                onError={(fallback) => setOpenRefused(fallback)}
              />
            </span>
          </>
        ) : null}
      </span>
      {openRefused ? (
        <span data-testid="collection-write-open-refused" className="text-[12px] text-muted">
          {openRefused}
        </span>
      ) : null}
      <textarea
        aria-label="Unsaved Collection value"
        readOnly
        value={recoveryText}
        className="w-full rounded-md border border-line bg-bg px-2.5 py-1.5 font-mono text-[13px] text-ink"
      />
      <span className="text-[12px] text-muted">
        Discard removes the input kept here. You cannot undo this.
      </span>
      <div className="flex items-center gap-1.5">
        <SecondaryButton
          data-testid="collection-write-retry"
          className="disabled:opacity-50"
          disabled={retry !== "ready"}
          onClick={() => retryCollectionFieldWrite(failure.id)}
        >
          Try again
        </SecondaryButton>
        <span className="contents" onClickCapture={() => setCopyRefused(false)}>
          <ShellErrorReporter.Provider value={() => setCopyRefused(true)}>
            <CopyButton
              testId="collection-write-copy"
              label="Copy value"
              pinName
              getText={() => recoveryText}
            />
          </ShellErrorReporter.Provider>
        </span>
        <SecondaryButton
          data-testid="collection-write-discard"
          onClick={() => discardCollectionFieldWrite(failure.id)}
        >
          Discard unsaved change
        </SecondaryButton>
      </div>
      {copyRefused ? (
        <span data-testid="collection-write-copy-refused" className="text-[12px] text-muted">
          dohc could not copy the value. Select it above to copy it.
        </span>
      ) : null}
    </div>
  );
}

/**
 * Mount once above keyed views and the error boundary. Writes and recovery
 * controls must survive navigation and shell crashes.
 */
export function CollectionFieldWriteHost() {
  const head = useSyncExternalStore(subscribe, () => queue[0] ?? null);
  const retained = useCollectionWriteFailures();
  const saveUnconfirmed = useSyncExternalStore(subscribe, () => appliedWrite?.stalled ?? false);
  return (
    <>
      <span role="status" aria-live="polite" className="sr-only">
        {retained.length > 0
          ? retained.length === 1
            ? "1 unsaved Collection change needs attention."
            : `${retained.length} unsaved Collection changes need attention.`
          : saveUnconfirmed
            ? SAVE_UNCONFIRMED_MESSAGE
            : ""}
      </span>
      {head === null ? null : (
        <CollectionRecordFieldWrite
          key={head.id}
          workspaceId={head.workspaceId}
          collectionPath={head.collectionPath}
          change={head.change}
          createOption={head.createOption}
          newRecord={head.opensNewRecord}
          removesField={head.undo === "remove-field"}
          onWaiting={(message) => {
            const key = keyFor(head.workspaceId, head.collectionPath);
            const status = statuses.get(key) ?? EMPTY_STATUS;
            if (status.waiting === message) return;
            statuses.set(key, { ...status, waiting: message });
            notify();
          }}
          onPrepared={() => completeCollectionFieldWritePreparation(head.id)}
          onPreparationStarted={(controller) => {
            schemaPreparations.set(head.id, controller);
            return () => {
              if (schemaPreparations.get(head.id) === controller) {
                schemaPreparations.delete(head.id);
              }
            };
          }}
          onMutationStarted={() => retainSchemaMutation(head.workspaceId)}
          onApplied={(before) => {
            if (queue[0]?.id === head.id) {
              appliedWrite = { id: head.id, durableMessage: null, stalled: false, before };
            }
          }}
          onDurabilityConfirmed={(message) => {
            if (appliedWrite?.id !== head.id) return;
            appliedWrite.durableMessage = message;
            if (appliedWrite.stalled) completeCollectionFieldWrite(head.id, message);
          }}
          onSettled={() => completeCollectionFieldWrite(head.id)}
          onHeldDurably={(message) => completeCollectionFieldWrite(head.id, message)}
          onFailed={(message, recoveryOnly, unanswered) =>
            failCollectionFieldWrite(head.id, message, recoveryOnly, unanswered)
          }
        />
      )}
      {retained.length === 0 && !saveUnconfirmed ? null : (
        <div
          data-testid="collection-write-failures"
          className="dohc-popover fixed bottom-[calc(var(--dohc-toast-room,0px)+0.75rem)] right-3 z-50 flex max-h-80 w-80 flex-col gap-2 overflow-auto rounded-xl border border-line bg-panel p-3"
        >
          <span className="text-sm font-semibold text-ink">
            {retained.length > 0 ? "Unsaved Collection changes" : "Saving Collection changes"}
          </span>
          {saveUnconfirmed ? (
            <span data-testid="collection-save-unconfirmed" className="text-[12px] text-ink">
              {SAVE_UNCONFIRMED_MESSAGE}
            </span>
          ) : null}
          {retained.map((failure) => (
            <CollectionWriteFailureRow key={failure.id} failure={failure} />
          ))}
        </div>
      )}
    </>
  );
}
