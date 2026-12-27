import { findRecord } from "./collectionRecordEdits";
import { writeConfirmed } from "./automationRunStore";
import { posix } from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { JsonValue } from "@dohc/app-backend-runtime/automation";
import type { ChangeAuthor } from "@dohc/workspace-contracts/engine";
import type { StoredRun, UndoKeptField, UndoWrite } from "./automationRunStore";
import { sharedFileUpdateKey, sharedReversalsOf } from "./automationRunStore";
import { unrecordedEffect } from "./automationStepRun";
import {
  rebaseRun,
  type CollectionAutomationReads,
  type CollectionRecordWrites,
} from "./collectionAutomationRun";

// A field goes back to what it held before the run
// only while it still holds what the run wrote, so a later change by anyone
// stays. Records the run added move to the workspace trash, where the person
// can restore them. The writes are the person's own edits, recorded as any
// hand edit from this computer is.

export const PERSON: ChangeAuthor = { kind: "user", userId: "local" };

/** A record with a sync conflict, which the engine will not let Undo write until someone resolves it. */
export function recordConflict(path: string) {
  return `${path} has a sync conflict. Resolve the conflict, then try again.`;
}

export const emptyUndone = () => ({
  reverted: 0,
  removed: 0,
  kept: 0,
  deleted: 0,
  keptChanged: 0,
  gone: 0,
  changedSince: 0,
  missing: 0,
  irreversible: 0,
  actions: 0,
  actionsReversed: 0,
});

export function countWebhooks(runs: readonly StoredRun[]) {
  return runs.reduce(
    (total, run) =>
      total +
      run.applied.reduce(
        (stepTotal, applied) =>
          stepTotal +
          applied.writes.filter((write) => write.kind === "http-sent" && write.method !== "GET")
            .length,
        0,
      ),
    0,
  );
}
/** What an Undo did, for the sentence its notice shows. */
export interface CollectionAutomationUndone {
  sharedReversals?: Array<UndoWrite & { state: "pending" | "not-accepted" }>;
  /** Fields written back to their value before the run. */
  reverted: number;
  /** Records the run added, moved to the trash. */
  removed: number;
  /** Records the run added to a dataset, deleted through an approved delete. The dataset keeps no trash. */
  deleted: number;
  /** Records the run added to a dataset that stay, because no approved delete every editor can use qualifies. */
  kept: number;
  /** Records the run added to a dataset that stay, because someone else changed them. */
  keptChanged: number;
  /** Records the run added to a dataset that were already gone. */
  gone: number;
  /** Fields someone changed after the run, left as they are. */
  changedSince: number;
  /** Fields on records that are no longer in their Collection. */
  missing: number;
  /** Fields a dataset edit changed whose rules do not let it be undone. */
  irreversible: number;
  /** Dataset actions the runs ran whose rules give no reverse. Their changes stay. */
  actions: number;
  /** Dataset actions their reverse actions undid. */
  actionsReversed: number;
  /** Outbound webhook requests already sent by the runs; external requests cannot be undone. */
  webhooksSent?: number;
}

export interface CollectionAutomationUndoDependencies {
  recordReversal?(write: UndoWrite): Promise<void>;
  /** Engine reads; resolves null when the engine is unavailable. */
  withReads<T>(work: (reads: CollectionAutomationReads) => Promise<T>): Promise<T | null>;
  withRecordWrites<T>(
    signal: AbortSignal,
    work: (writes: CollectionRecordWrites) => Promise<T>,
  ): Promise<T>;
  /** Moves a file to the trash the way a person's delete does. */
  trash(path: string): Promise<void>;
  /** Where the document Collection with this id is now, or null when this workspace has none. */
  collectionPathOf(collectionId: string): string | null;
}

/** One write of one field, oldest first; `sure` is false for one a stopped run may have made without recording it. */
type FieldWrite = { before: JsonValue; after: JsonValue; sure: boolean; scope: string };

interface RecordChanges {
  recordId: string;
  /** Where the runs last wrote the record. Records live directly in their Collection's folder. */
  path: string;
  /** Each field's writes by the runs, oldest first. */
  fields: Map<string, FieldWrite[]>;
}

/**
 * What the runs changed, oldest first: the records they added, and each
 * field they wrote. That includes the effect a stopped run may have landed
 * without recording it. A record such an effect may have added is among
 * `added`, and is found only if it exists.
 */
export function documentUndoChanges(runs: readonly StoredRun[]): {
  added: Map<string, string>;
  records: Map<string, RecordChanges>;
} {
  const added = new Map<string, string>();
  const records = new Map<string, RecordChanges>();
  const activeScopes = new Set(
    runs
      .filter((run) => run.undo !== "done")
      .flatMap((run) => (run.undoScope ? [run.undoScope] : [])),
  );
  const completedCreations = new Set(
    runs
      .filter((run) => run.undo === "done" && run.undoScope && activeScopes.has(run.undoScope))
      .flatMap((run) => [
        ...run.created.map((created) => created.recordId),
        ...run.applied.flatMap((step) =>
          step.writes.filter((write) => write.kind === "created").map((write) => write.recordId),
        ),
      ]),
  );
  const fallbackScope = createHash("sha256")
    .update(
      JSON.stringify(
        runs
          .filter(
            (run) =>
              run.undo !== "done" ||
              sharedReversalsOf([run]).some((write) => write.state === "not-accepted"),
          )
          .map((run) => [run.automationId, run.claimId, run.keySeed])
          .sort(),
      ),
    )
    .digest("hex");
  const wrote = (recordId: string, path: string, field: string, write: FieldWrite) => {
    const record = records.get(recordId) ?? {
      recordId,
      path,
      fields: new Map<string, FieldWrite[]>(),
    };
    record.path = path;
    record.fields.set(field, [...(record.fields.get(field) ?? []), write]);
    records.set(recordId, record);
  };
  for (const run of [...runs].sort((left, right) => left.startedAtMs - right.startedAtMs)) {
    const refused =
      run.undo === "done" && !(run.undoScope && activeScopes.has(run.undoScope))
        ? new Set(
            sharedReversalsOf([run])
              .filter((write) => write.state === "not-accepted")
              .map((write) => JSON.stringify([write.recordId, write.field])),
          )
        : null;
    if (refused?.size === 0) continue;
    const scope = run.undoScope ?? fallbackScope;
    // A record is listed as created before its fields are written, so one a
    // run stopped after creating is still found.
    if (run.undo !== "done")
      for (const created of run.created)
        if (!completedCreations.has(created.recordId)) added.set(created.recordId, created.path);
    for (const [index, { writes }] of run.applied.entries()) {
      for (const write of writes) {
        if (
          write.kind === "created" &&
          run.undo !== "done" &&
          !completedCreations.has(write.recordId)
        )
          added.set(write.recordId, write.path);
        if (
          write.kind === "field" &&
          !completedCreations.has(write.recordId) &&
          (refused === null || refused.has(JSON.stringify([write.recordId, write.field])))
        ) {
          wrote(write.recordId, write.path, write.field, {
            before: write.before,
            after: write.after,
            sure: writeConfirmed(run, index, write),
            scope,
          });
        }
      }
    }
    const unrecorded = refused === null ? unrecordedEffect(run)?.effect : undefined;
    if (
      unrecorded?.kind === "add" &&
      !completedCreations.has(unrecorded.recordId) &&
      !run.created.some((created) => created.planned === unrecorded.recordId)
    ) {
      added.set(unrecorded.recordId, `${unrecorded.collectionPath}/${unrecorded.name}.md`);
    } else if (unrecorded?.kind === "set" && !completedCreations.has(unrecorded.target.recordId)) {
      for (const { field, before, after } of unrecorded.fields)
        wrote(unrecorded.target.recordId, unrecorded.target.path, field, {
          before,
          after,
          sure: false,
          scope,
        });
    }
  }
  return { added, records };
}

/**
 * How one field goes back: to what it held before the runs' last unbroken
 * chain of writes, from each value the chain may have left it at. A write
 * that found someone else's value starts the chain again, so Undo puts back
 * theirs. A write the runs did not record may not have landed, so the chain
 * may end at its before value too. Undo writes the field once, from what the
 * chain left straight to that value, so an Undo that stops part way leaves
 * each field where it was or where it goes.
 */
export function wayBack(
  writes: readonly (Pick<FieldWrite, "before" | "after" | "sure"> & {
    known?: boolean;
    reversible?: boolean;
  })[],
) {
  const last = writes.at(-1)!;
  const from = last.sure ? [last.after] : [last.after, last.before];
  let uncertain = !last.sure;
  let value = last.before;
  let known = last.known ?? true;
  let reversible = last.reversible ?? true;
  for (let index = writes.length - 2; known && index >= 0; index -= 1) {
    const earlier = writes[index]!;
    if (isDeepStrictEqual(earlier.after, value)) {
      uncertain &&= !earlier.sure;
      known = earlier.known ?? true;
      reversible &&= earlier.reversible ?? true;
      if (uncertain && known) from.push(earlier.after, earlier.before);
      value = earlier.before;
    }
    // An unrecorded write the next one did not find never landed.
    else if (!earlier.sure && earlier.known !== false && isDeepStrictEqual(earlier.before, value))
      continue;
    else break;
  }
  return {
    to: value,
    from: known ? from.filter((candidate) => !isDeepStrictEqual(candidate, value)) : from,
    reversible: known && reversible,
  };
}

/** Where the record with `recordId` is now and whether it has a sync conflict, or null when it left the Collection. */
export async function locate(
  dependencies: Pick<CollectionAutomationUndoDependencies, "withReads">,
  path: string,
  recordId: string,
): Promise<{ path: string; conflicted: boolean } | null> {
  const found = await dependencies.withReads(async (reads) => ({
    record: await findRecord(reads, posix.dirname(path), recordId),
  }));
  if (found === null) throw new Error("The workspace engine is not running.");
  const { record } = found;
  return record ? { path: record.path, conflicted: record.conflicted } : null;
}

/**
 * Undoes what these runs of one claim changed: each field goes back, in one
 * write, to what it held before the runs' last unbroken chain of writes to
 * it. Pass every run of the claim, those already undone too. Safe to run
 * again after it stops part way: a field already back is left alone, and an
 * added record already in the trash is not found again.
 * `only` retries fields kept by an earlier Undo.
 */
export async function undoCollectionAutomationRuns(
  dependencies: CollectionAutomationUndoDependencies,
  runs: readonly StoredRun[],
  signal: AbortSignal,
  only?: ReadonlyArray<{ recordId: string; field: string }>,
  onlyRecordId?: string,
  prepared?: ReturnType<typeof documentUndoChanges>,
): Promise<{
  undone: CollectionAutomationUndone;
  keptFields: UndoKeptField[];
  undoWrites: UndoWrite[];
}> {
  // Each run's records are found where their Collections are now. A
  // Collection no longer here keeps its paths, where no record is found.
  const { added, records } =
    prepared ??
    documentUndoChanges(
      (only
        ? runs.map((run) => ({ ...run, undo: null, undoScope: run.undoKeptScope ?? run.undoScope }))
        : runs
      ).map((run) => {
        const moved = structuredClone(run);
        rebaseRun(moved, (collectionId) => dependencies.collectionPathOf(collectionId));
        return moved;
      }),
    );
  const undone: CollectionAutomationUndone = emptyUndone();
  if (onlyRecordId === undefined) {
    const sent = countWebhooks(runs);
    if (sent > 0) undone.webhooksSent = sent;
  }
  const keptFields: UndoKeptField[] = [];
  const activeRuns = only
    ? runs
    : runs.filter(
        (run) =>
          run.undo !== "done" ||
          sharedReversalsOf([run]).some((write) => write.state === "not-accepted"),
      );
  const undoWrites = [
    ...new Map(
      activeRuns
        .flatMap((run) => run.undoWrites ?? [])
        .map((write) => [JSON.stringify([write.recordId, write.field]), write]),
    ).values(),
  ].filter((write) => onlyRecordId === undefined || write.recordId === onlyRecordId);
  const refusedReversals = sharedReversalsOf(runs).filter(
    (write) => write.state === "not-accepted",
  );
  const refusedFields = new Set(
    refusedReversals.map((write) => JSON.stringify([write.recordId, write.field])),
  );
  const recordedFields = new Set(
    undoWrites.map((write) => JSON.stringify([write.recordId, write.field])),
  );
  const tried = only
    ? new Set(only.map(({ recordId, field }) => JSON.stringify([recordId, field])))
    : null;
  for (const record of records.values()) {
    if (onlyRecordId !== undefined && record.recordId !== onlyRecordId) continue;
    // A record the run added goes to the trash whole.
    if (added.has(record.recordId) && tried === null) continue;
    const fields = [...record.fields]
      .map(([field, writes]) => ({ field, ...wayBack(writes), scope: writes.at(-1)!.scope }))
      .filter(({ field, from }) => {
        const key = JSON.stringify([record.recordId, field]);
        return (
          from.length > 0 &&
          (tried === null || tried.has(key)) &&
          (tried !== null || !recordedFields.has(key) || refusedFields.has(key))
        );
      });
    if (fields.length === 0) continue;
    const found = await locate(dependencies, record.path, record.recordId);
    if (found === null) {
      undone.missing += fields.length;
      continue;
    }
    // The engine refuses to open a record with a sync conflict.
    if (found.conflicted) throw new Error(recordConflict(found.path));
    const path = found.path;
    // Each field goes back only from a value the runs left it at: first the
    // likeliest, then, for a write the runs did not record, the value before it.
    let pending = fields.map((entry) => ({ ...entry, attempt: 0 }));
    while (pending.length > 0) {
      let result: Awaited<ReturnType<CollectionRecordWrites["setFields"]>>;
      try {
        result = await dependencies.withRecordWrites(signal, async (edit) => {
          const combined: Awaited<ReturnType<CollectionRecordWrites["setFields"]>> = {
            replaced: {},
            kept: {},
          };
          // A refused shared field needs a new key. Other fields keep their
          // original keys, even when the same record has a refused reversal.
          const groups = new Map<string, typeof pending>();
          for (const entry of pending) {
            const refused = refusedReversals.find(
              (write) => write.recordId === record.recordId && write.field === entry.field,
            );
            const key = JSON.stringify([
              entry.scope,
              refused ? [entry.field, sharedFileUpdateKey(refused.draft)] : null,
            ]);
            const group = groups.get(key);
            if (group) group.push(entry);
            else groups.set(key, [entry]);
          }
          for (const group of groups.values()) {
            const fields = new Set(group.map((entry) => entry.field));
            const written = await edit.setFields({
              recordPath: path,
              fields: Object.fromEntries(group.map(({ field, to }) => [field, to])),
              expectedBefore: Object.fromEntries(
                group.map(({ field, from, attempt }) => [field, from[attempt]]),
              ),
              preserveCompletedFields: true,
              idempotencyKeyPrefix: `automation-undo/${createHash("sha256")
                .update(
                  JSON.stringify([
                    group[0]!.scope,
                    record.recordId,
                    refusedReversals
                      .filter(
                        (write) => write.recordId === record.recordId && fields.has(write.field),
                      )
                      .map((write) =>
                        JSON.stringify([write.field, sharedFileUpdateKey(write.draft)]),
                      )
                      .sort(),
                  ]),
                )
                .digest("hex")}`,
              author: PERSON,
            });
            combined.replaced = { ...combined.replaced, ...written.replaced };
            combined.kept = { ...combined.kept, ...written.kept };
            if (written.sharedFileUpdates)
              combined.sharedFileUpdates = {
                ...combined.sharedFileUpdates,
                ...written.sharedFileUpdates,
              };
          }
          return combined;
        });
      } catch (error) {
        // A conflict that opened since the read above: the engine refuses
        // without naming it, so read the record again to say what to do.
        const now = await locate(dependencies, path, record.recordId).catch(() => null);
        if (now?.conflicted) throw new Error(recordConflict(now.path));
        throw error;
      }
      for (const field of new Set([
        ...Object.keys(result.replaced),
        ...Object.keys(result.sharedFileUpdates ?? {}),
      ])) {
        const draft = result.sharedFileUpdates?.[field];
        if (!draft && Object.hasOwn(result.replaced, field)) undone.reverted += 1;
        const prior = undoWrites.findIndex(
          (write) => write.recordId === record.recordId && write.field === field,
        );
        if (prior >= 0) undoWrites.splice(prior, 1);
        if (draft) {
          const write = { recordId: record.recordId, field, draft };
          await dependencies.recordReversal?.(write);
          undoWrites.push(write);
        }
      }
      const next: typeof pending = [];
      for (const entry of pending) {
        if (!Object.hasOwn(result.kept, entry.field)) continue;
        const current = result.kept[entry.field] as JsonValue;
        // Already back, from an Undo that stopped part way.
        if (isDeepStrictEqual(current, entry.to)) continue;
        const again = entry.from.findIndex(
          (candidate, index) => index > entry.attempt && isDeepStrictEqual(candidate, current),
        );
        if (again >= 0) next.push({ ...entry, attempt: again });
        else {
          undone.changedSince += 1;
          // Document field names are also their identity; datasets use separate field ids.
          keptFields.push({
            recordId: record.recordId,
            field: entry.field,
            path,
            fieldName: entry.field,
            datasetRecordId: null,
          });
        }
      }
      pending = next;
    }
  }
  if (tried !== null) return { undone, keptFields, undoWrites };
  for (const [recordId, path] of added) {
    if (onlyRecordId !== undefined && recordId !== onlyRecordId) continue;
    const current = await locate(dependencies, path, recordId);
    if (current === null) continue;
    await dependencies.trash(current.path);
    undone.removed += 1;
  }
  return { undone, keptFields, undoWrites };
}
