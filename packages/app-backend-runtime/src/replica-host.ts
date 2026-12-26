import { DatasetHostError } from "@dohc/app-backend-runtime/dataset-error";
import type {
  DatasetCursor,
  DatasetJournal,
  DatasetScope,
  JournalExportRecord,
} from "./journal.js";
import { sameJournalRecord } from "./journal.js";
import {
  equalRecoveryCursor,
  parseRecoveryCursor,
  parseRecoveryJournalRecord,
} from "./recovery-record.js";

export interface DatasetReplicaCapture {
  head: DatasetCursor;
  checkpoint: Extract<JournalExportRecord, { kind: "checkpoint" }>;
}
export interface DatasetReplicaPage {
  through: DatasetCursor;
  after: DatasetCursor;
  records: JournalExportRecord[];
  /** Each record's change, or null for one to fetch on its own. Absent when the source sent none. */
  changes?: Array<Uint8Array | null>;
}

// Only classify the caller's metadata as invalid. Failures reading stored records belong to the host.
function copyInput<T>(parse: (value: unknown) => T, value: unknown): T {
  try {
    return parse(value);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw new DatasetHostError("invalid", error.message);
  }
}

/** These unfiltered committed bytes are available only to the workspace owner. */
export function createDatasetReplicaHost<Context>(options: {
  journal: DatasetJournal;
  owner(context: Context, scope: DatasetScope): unknown;
}) {
  function access(context: Context, scope: DatasetScope) {
    const token = JSON.stringify(options.owner(context, scope));
    return () => {
      if (JSON.stringify(options.owner(context, scope)) !== token)
        throw new DatasetHostError("conflict", "Collection access changed. Reopen the workspace.");
    };
  }
  function scoped(scope: DatasetScope, cursor: DatasetCursor) {
    if (cursor.workspaceId !== scope.workspaceId || cursor.datasetId !== scope.datasetId)
      throw new DatasetHostError("conflict", "This Collection copy belongs to another Collection.");
    return cursor;
  }
  return {
    replicaCapture(context: Context, scope: DatasetScope): DatasetReplicaCapture {
      const authorize = access(context, scope);
      const capture = options.journal.captureExport({ scope, authorize, capture: () => null });
      authorize();
      return { head: capture.cursor, checkpoint: capture.checkpoint };
    },
    replicaPage(
      context: Context,
      input: DatasetScope & { through: DatasetCursor; after: DatasetCursor; limit?: number },
    ): DatasetReplicaPage {
      const authorize = access(context, input),
        through = scoped(input, copyInput(parseRecoveryCursor, input.through)),
        after = scoped(input, copyInput(parseRecoveryCursor, input.after));
      const [previous] = options.journal.exportPage({
        scope: input,
        through,
        afterRevision: after.revision - 1,
        limit: 1,
        authorize,
      });
      if (!previous || !equalRecoveryCursor(previous.cursor, after))
        throw new DatasetHostError("conflict", "The Collection copy changed. Download it again.");
      const records = options.journal.exportPage({
        scope: input,
        through,
        afterRevision: after.revision,
        limit: input.limit,
        authorize,
      });
      authorize();
      return { through, after, records };
    },
    replicaBlob(
      context: Context,
      input: DatasetScope & { record: JournalExportRecord; offset: number; length?: number },
    ): Uint8Array {
      const authorize = access(context, input);
      const requested = copyInput(parseRecoveryJournalRecord, input.record);
      const through = scoped(input, requested.cursor);
      const [record] = options.journal.exportPage({
        scope: input,
        through,
        afterRevision: through.revision - 1,
        limit: 1,
        authorize,
      });
      if (!record || !sameJournalRecord(parseRecoveryJournalRecord(record), requested))
        throw new DatasetHostError("conflict", "The Collection record changed.");
      const bytes = options.journal.exportBlob({
        scope: input,
        record,
        offset: input.offset,
        length: input.length,
        authorize,
      });
      authorize();
      return bytes;
    },
  };
}
