import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Minus, Pencil, Plus, TriangleAlert } from "lucide-react";
import {
  datasetRevisionsPreserveAccess,
  type DatasetRevision,
  type DatasetField,
} from "@dohc/security-contract/dataset";
import { datasetRevisionHistoryReversible } from "../workspaces/datasetHistoryReversibility";
import { DatasetMigrationCandidate, type DatasetMigrationPreparation } from "@dohc/cli/dataset";
import { isShareablePath } from "@dohc/security-contract/share-selector";
import { Overlay } from "./Overlay";
import { DangerButton, PrimaryButton, SecondaryButton } from "./ui/controls";
import { inputClass } from "./collections/FieldForm";
import { tableRead } from "./transactionalCollectionModel";
import {
  CollectionMigrationDataPreview,
  joinList,
  migrationTableLabel,
  recordCount,
  summarizeMigrationPreview,
  type MigrationDataPreviewProps,
} from "./CollectionMigrationDataPreview";

export type { DatasetMigrationPreparation } from "@dohc/cli/dataset";
export function boundAppStatusLabel(status: "compatible" | "needs-refresh" | "incompatible") {
  return status === "incompatible"
    ? "Needs update"
    : status === "needs-refresh"
      ? "Needs approval again"
      : "";
}
export const BOUND_APP_SCOPE_LABEL = {
  local: "Local",
  link: "Share link",
  workspace: "Workspace",
  owner: "Your phones",
  form: "Form",
} as const;
export interface CollectionMigrationReviewDialogProps {
  /** On a canvas, where a Collection is a list. */
  canvas?: boolean;
  workspaceId: string;
  datasetId: string;
  datasetPath?: string;
  migrationPath?: string;
  initialPreparation?: DatasetMigrationPreparation;
  /** Native field controls prepare generated changes without asking for source paths. */
  generatedChange?: boolean;
  /** A field added to a canvas list may still be hidden by custom read rules. */
  canvasTableId?: string;
  /** Who approves: an Admin has no Collection History or recovery export, and a former Admin can't approve. */
  reviewer?: "owner" | "admin" | "former-admin";
  onClose(): void;
  onPrepare(
    input: { workspaceId: string; datasetId: string; datasetPath: string; migrationPath: string },
    signal: AbortSignal,
  ): Promise<DatasetMigrationPreparation>;
  onApprove(
    input: {
      workspaceId: string;
      preparationId: string;
      revisionSha256: string;
      approvalDigest: string;
    },
    signal: AbortSignal,
  ): Promise<void>;
  onDiscard(
    input: { workspaceId: string; preparationId: string },
    signal: AbortSignal,
  ): Promise<void>;
  onLoadPreview: MigrationDataPreviewProps["onLoad"];
  onError(fallback: string, error: unknown, retry: (() => void) | null): void;
}
type Change = {
  kind: "added" | "removed" | "changed";
  table: string;
  field: string;
  detail: string;
  before?: string;
  after?: string;
  button?: boolean;
};
function fieldSummary(field: DatasetField): string {
  if (field.type === "button") return [field.name, field.type].join(" · ");
  return [
    field.name,
    field.type,
    field.required ? "required" : "optional",
    ...(field.unique ? ["unique"] : []),
    ...(Object.hasOwn(field, "default") ? [`default: ${JSON.stringify(field.default)}`] : []),
    ...(field.options ? [`options: ${field.options.join(", ")}`] : []),
    ...(field.relation
      ? [`related field: ${field.relation.fieldId}${field.relation.many ? " (many)" : ""}`]
      : []),
  ].join(" · ");
}
const attributes = [
  "name",
  "type",
  "required",
  "unique",
  "default",
  "options",
  "relation",
  "sqlColumn",
] as const;
type Attribute = (typeof attributes)[number];
// A button has only a name and a type; its other attributes read as not set.
function attribute(field: DatasetField, key: Attribute): unknown {
  return field.type === "button"
    ? key === "name"
      ? field.name
      : key === "type"
        ? field.type
        : undefined
    : field[key];
}
function fieldChanged(before: DatasetField, after: DatasetField): boolean {
  return attributes.some(
    (key) => JSON.stringify(attribute(before, key)) !== JSON.stringify(attribute(after, key)),
  );
}
function changedFieldSummary(
  before: DatasetField,
  after: DatasetField,
): { before: string; after: string } {
  const labels = {
    name: "Name",
    type: "Type",
    required: "Required",
    unique: "Unique",
    default: "Default",
    options: "Options",
    relation: "Relation",
    sqlColumn: "Column",
  };
  const changed = attributes.filter(
    (key) => JSON.stringify(attribute(before, key)) !== JSON.stringify(attribute(after, key)),
  );
  const summary = (field: DatasetField) =>
    changed
      .map((key) => {
        const value = attribute(field, key);
        const text =
          value === undefined
            ? "Not set"
            : typeof value === "boolean"
              ? value
                ? "Yes"
                : "No"
              : typeof value === "string"
                ? value
                : JSON.stringify(value);
        return `${labels[key]}: ${text}`;
      })
      .join("\n");
  return { before: summary(before), after: summary(after) };
}
function validPath(path: string): boolean {
  return isShareablePath(path) && /^[A-Za-z0-9_@./-]+$/.test(path) && path.length <= 1024;
}
function matchingCandidate(
  preparation: DatasetMigrationPreparation,
  workspaceId: string,
  datasetId: string,
): boolean {
  const parsed = DatasetMigrationCandidate.safeParse(preparation.candidate);
  if (!parsed.success) return false;
  const candidate = parsed.data;
  return (
    candidate.expected.workspaceId === workspaceId &&
    candidate.expected.datasetId === datasetId &&
    candidate.approvedRevisionHash === preparation.revision.revisionSha256 &&
    (Object.keys(preparation.expected) as Array<keyof typeof preparation.expected>).every(
      (key) => candidate.expected[key] === preparation.expected[key],
    )
  );
}
function changes(before: DatasetRevision, after: DatasetRevision): Change[] {
  const output: Change[] = [],
    beforeTables = new Map(before.definition.tables.map((table) => [table.tableId, table])),
    afterTables = new Map(after.definition.tables.map((table) => [table.tableId, table]));
  if (before.definition.name !== after.definition.name)
    output.push({
      kind: "changed",
      table: after.definition.name,
      field: "",
      detail: "Collection name changed",
      before: before.definition.name,
      after: after.definition.name,
    });
  for (const table of after.definition.tables) {
    const old = beforeTables.get(table.tableId);
    if (!old) {
      output.push({ kind: "added", table: table.name, field: "", detail: "Table added" });
      for (const field of table.fields)
        output.push({
          kind: "added",
          table: table.name,
          field: field.name,
          detail: "Field added",
          after: fieldSummary(field),
        });
      continue;
    }
    if (
      old.name !== table.name ||
      old.sqlName !== table.sqlName ||
      old.primaryKey !== table.primaryKey
    )
      output.push({
        kind: "changed",
        table: table.name,
        field: "",
        detail: "Table definition changed",
        before: `${old.name} · ${old.sqlName} · key: ${old.primaryKey}`,
        after: `${table.name} · ${table.sqlName} · key: ${table.primaryKey}`,
      });
    const oldFields = new Map(old.fields.map((field) => [field.fieldId, field]));
    for (const field of table.fields) {
      const prior = oldFields.get(field.fieldId);
      if (!prior) {
        output.push({
          kind: "added",
          table: table.name,
          field: field.name,
          detail: "Field added",
          after: fieldSummary(field),
        });
        continue;
      }
      if (fieldChanged(prior, field))
        output.push({
          kind: "changed",
          table: table.name,
          field: field.name,
          detail: "Field definition changed",
          ...changedFieldSummary(prior, field),
        });
      oldFields.delete(field.fieldId);
    }
    for (const field of oldFields.values())
      output.push({
        kind: "removed",
        table: table.name,
        field: field.name,
        detail: "Field removed",
        before: fieldSummary(field),
        ...(field.type === "button" ? { button: true } : {}),
      });
  }
  for (const table of before.definition.tables)
    if (!afterTables.has(table.tableId))
      output.push({ kind: "removed", table: table.name, field: "", detail: "Table removed" });
  return output;
}

/**
 * Whether a prepared generated schema change is safe for the owner to apply directly
 * without opening the second review modal: host-verified access preservation, no removed
 * structure (including buttons, which may trigger automations), no data loss, no affected
 * or unchecked bound apps, no warnings, and no hidden canvas field.
 */
export function isSafeDirectSchemaChange(input: {
  preparation: DatasetMigrationPreparation;
  workspaceId: string;
  datasetId: string;
  reviewer?: CollectionMigrationReviewDialogProps["reviewer"];
  canvasTableId?: string;
}): boolean {
  const { preparation } = input;
  if ((input.reviewer ?? "owner") !== "owner") return false;
  if (!matchingCandidate(preparation, input.workspaceId, input.datasetId)) return false;
  if (preparation.candidate.restoredField || preparation.preservesAccess !== true) return false;
  if (preparation.boundAppsIncomplete) return false;
  if ((preparation.boundApps ?? []).some((app) => app.status !== "compatible")) return false;
  if (preparation.warnings?.length) return false;
  const diff = changes(preparation.previousRevision, preparation.revision);
  if (diff.some((change) => change.kind === "removed")) return false;
  const totals = summarizeMigrationPreview(
    preparation.candidate.preview.tables,
    preparation.previousRevision,
    preparation.revision,
  );
  if (
    totals.deletedRows > 0 ||
    totals.clearedValues > 0 ||
    totals.replacedValues > 0 ||
    totals.unmatchedTables.length > 0 ||
    totals.renamedColumnValues > 0
  )
    return false;
  if (input.canvasTableId) {
    const read = tableRead(preparation.revision.definition.operations, input.canvasTableId);
    const prior = preparation.previousRevision.definition.tables.find(
      (table) => table.tableId === input.canvasTableId,
    );
    const nextTable = preparation.revision.definition.tables.find(
      (table) => table.tableId === input.canvasTableId,
    );
    const hiddenField =
      prior &&
      nextTable?.fields.find(
        (field) =>
          field.type !== "button" &&
          !prior.fields.some((old) => old.fieldId === field.fieldId) &&
          !read?.fieldIds.includes(field.fieldId),
      );
    if (hiddenField) return false;
  }
  return true;
}

export function CollectionMigrationReviewDialog(props: CollectionMigrationReviewDialogProps) {
  return (
    <ScopedMigrationReview key={JSON.stringify([props.workspaceId, props.datasetId])} {...props} />
  );
}
function ScopedMigrationReview(props: CollectionMigrationReviewDialogProps) {
  const [datasetPath, setDatasetPath] = useState(props.datasetPath ?? "dataset.json");
  const [migrationPath, setMigrationPath] = useState(props.migrationPath ?? "");
  const [preparation, setPreparation] = useState<DatasetMigrationPreparation | null>(
    props.initialPreparation ?? null,
  );
  const [invalid, setInvalid] = useState<string | null>(null),
    [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const active = useRef<AbortController | null>(null),
    alive = useRef(true),
    locked = useRef(false);
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      active.current?.abort();
    };
  }, []);
  const diff = useMemo(
    () => (preparation ? changes(preparation.previousRevision, preparation.revision) : []),
    [preparation],
  );
  const candidateMatches =
    !!preparation && matchingCandidate(preparation, props.workspaceId, props.datasetId);
  const preservesAccess =
    !!preparation &&
    (preparation.preservesAccess ??
      datasetRevisionsPreserveAccess(preparation.previousRevision, preparation.revision));
  const noRecordChanges =
    candidateMatches &&
    preparation!.candidate.preview.tables.every(
      (table) => table.beforeRows === table.afterRows && table.changedRows === 0,
    );
  const historyCanReverse =
    !!preparation &&
    datasetRevisionHistoryReversible(preparation.previousRevision, preparation.revision);
  const affectedBoundApps = useMemo(
    () => (preparation?.boundApps ?? []).filter((app) => app.status !== "compatible"),
    [preparation],
  );
  const hasAffectedBoundApps = affectedBoundApps.length > 0;
  const namesOnly = !!props.generatedChange && preservesAccess && noRecordChanges;
  const definition = preparation?.revision.definition;
  const read =
    definition && props.canvasTableId
      ? tableRead(definition.operations, props.canvasTableId)
      : undefined;
  const prior = preparation?.previousRevision.definition.tables.find(
    (table) => table.tableId === props.canvasTableId,
  );
  const hiddenField =
    prior &&
    definition?.tables
      .find((table) => table.tableId === props.canvasTableId)
      ?.fields.find(
        (field) =>
          !prior.fields.some((old) => old.fieldId === field.fieldId) &&
          !read?.fieldIds.includes(field.fieldId),
      );
  const previewTotals = useMemo(
    () =>
      preparation && candidateMatches
        ? summarizeMigrationPreview(
            preparation.candidate.preview.tables,
            preparation.previousRevision,
            preparation.revision,
          )
        : null,
    [preparation, candidateMatches],
  );
  const removedStructure = useMemo(
    () => diff.filter((change) => change.kind === "removed" && !change.button),
    [diff],
  );
  const removedField =
    props.generatedChange && removedStructure.length === 1 ? removedStructure[0]?.field : undefined;
  const { warningHeadline, hasConfirmedLoss, hasDangerConfirm } = useMemo(() => {
    const lossParts: string[] = [];
    const unmatchedParts: string[] = [];
    if (previewTotals && previewTotals.deletedRows > 0) {
      lossParts.push(`removes ${recordCount(previewTotals.deletedRows)}`);
    }
    if (previewTotals && previewTotals.clearedValues > 0) {
      const prefix = previewTotals.clearedValuesAtLeast ? "at least " : "";
      lossParts.push(
        `clears ${prefix}${previewTotals.clearedValues} existing ${previewTotals.clearedValues === 1 ? "value" : "values"}`,
      );
    }
    if (previewTotals && previewTotals.replacedValues > 0) {
      lossParts.push(
        `replaces ${previewTotals.replacedValues} existing ${previewTotals.replacedValues === 1 ? "value" : "values"}`,
      );
    }
    const removedTables = removedStructure.filter((change) => change.field === "").length;
    const removedFields = removedStructure.filter((change) => change.field !== "").length;
    if (removedTables > 0) {
      lossParts.push(`removes ${removedTables} ${removedTables === 1 ? "table" : "tables"}`);
    }
    if (removedField) {
      lossParts.push(`removes the ${removedField} field`);
    } else if (removedFields > 0) {
      lossParts.push(`removes ${removedFields} ${removedFields === 1 ? "field" : "fields"}`);
    }
    let unmatchedNetLoss = false;
    if (preparation && previewTotals) {
      for (const unmatched of previewTotals.unmatchedTables) {
        if (unmatched.afterRows < unmatched.beforeRows) unmatchedNetLoss = true;
        const why =
          unmatched.reason === "table-renamed"
            ? "table renamed; records were not matched by key"
            : "not matched by key";
        const name = migrationTableLabel(
          preparation.previousRevision,
          preparation.revision,
          unmatched.table,
        );
        unmatchedParts.push(
          `replaces ${recordCount(unmatched.beforeRows)} in ${name} with ${recordCount(unmatched.afterRows)} (${why})`,
        );
      }
      const renamedColumnCount = previewTotals.clearedColumns.filter(
        (item) => item.renamedTo !== null,
      ).length;
      if (previewTotals.renamedColumnValues > 0) {
        unmatchedParts.push(
          `renames ${renamedColumnCount === 1 ? "a column" : `${renamedColumnCount} columns`} holding ${previewTotals.renamedColumnValues} unverified ${previewTotals.renamedColumnValues === 1 ? "value" : "values"}`,
        );
      }
    }
    const parts = [...lossParts, ...unmatchedParts];
    const confirmedLoss = lossParts.length > 0 || unmatchedNetLoss;
    return {
      warningHeadline: parts.length > 0 ? `This change ${joinList(parts)}.` : null,
      hasConfirmedLoss: confirmedLoss,
      hasDangerConfirm: confirmedLoss || (previewTotals?.renamedColumnValues ?? 0) > 0,
    };
  }, [preparation, previewTotals, removedStructure, removedField]);
  // Undoing the latest change restores the records saved just before it instead of running
  // SQL, so it loses nothing and its summary replaces the loss warning.
  const undo = !!preparation?.candidate.restore;
  const restored =
    preparation?.candidate.restoredField && candidateMatches && preservesAccess && !warningHeadline
      ? definition?.tables[0]?.fields.find(
          (field) => field.fieldId === preparation.candidate.restoredField,
        )
      : undefined;
  const requiresConfirm =
    !undo &&
    (hasDangerConfirm ||
      !preservesAccess ||
      hasAffectedBoundApps ||
      Boolean(preparation?.boundAppsIncomplete) ||
      Boolean(preparation?.warnings?.length));
  const ApproveButton = hasDangerConfirm && !undo ? DangerButton : PrimaryButton;
  const owner = (props.reviewer ?? "owner") === "owner";
  async function run(kind: "prepare" | "approve"): Promise<void> {
    if (!alive.current || locked.current) return;
    if (kind === "prepare" && !props.generatedChange) {
      if (
        !validPath(datasetPath.trim()) ||
        !validPath(migrationPath.trim()) ||
        datasetPath.trim() === migrationPath.trim() ||
        (datasetPath.trim().endsWith("/dataset.json") === false &&
          datasetPath.trim() !== "dataset.json")
      ) {
        setInvalid("Choose separate Collection source files in this workspace.");
        return;
      }
    }
    if (
      kind === "approve" &&
      (!preparation || (requiresConfirm && !confirmed) || !candidateMatches)
    )
      return;
    if (
      kind === "approve" &&
      Math.min(preparation!.expiresAtMs, preparation!.candidate.expiresAtMs) <= Date.now()
    ) {
      setPreparation(null);
      setConfirmed(false);
      if (restored) {
        props.onClose();
        const message = "This review expired. Open History to review the field again.";
        props.onError(message, new Error(message), null);
        return;
      }
      setInvalid("This review expired. Prepare the change again.");
      return;
    }
    locked.current = true;
    setBusy(true);
    setInvalid(null);
    active.current?.abort();
    const abort = new AbortController();
    active.current = abort;
    try {
      if (kind === "prepare") {
        const captured = await props.onPrepare(
          {
            workspaceId: props.workspaceId,
            datasetId: props.datasetId,
            datasetPath: datasetPath.trim(),
            migrationPath: migrationPath.trim(),
          },
          abort.signal,
        );
        if (!alive.current || abort.signal.aborted) return;
        if (
          captured.previousRevision.datasetId !== props.datasetId ||
          captured.revision.datasetId !== props.datasetId ||
          captured.expected.workspaceId !== props.workspaceId ||
          captured.expected.datasetId !== props.datasetId ||
          !matchingCandidate(captured, props.workspaceId, props.datasetId)
        )
          throw new Error(
            "The captured change belongs to another Collection or preview. Prepare it again.",
          );
        setPreparation(captured);
        setConfirmed(false);
      } else if (preparation)
        await props.onApprove(
          {
            workspaceId: props.workspaceId,
            preparationId: preparation.preparationId,
            revisionSha256: preparation.revision.revisionSha256,
            approvalDigest: preparation.approvalDigest,
          },
          abort.signal,
        );
      if (alive.current && !abort.signal.aborted && kind === "approve") props.onClose();
    } catch (cause) {
      if (alive.current && !abort.signal.aborted) {
        if (kind === "approve") {
          setPreparation(null);
          setConfirmed(false);
        }
        if (restored) {
          props.onClose();
          props.onError("Check History before trying to restore the field again.", cause, null);
          return;
        }
        props.onError(
          kind === "prepare"
            ? "dohc could not prepare this Collection change."
            : "dohc could not confirm this change. Prepare it again before another approval.",
          cause,
          () => {
            if (alive.current) void run("prepare");
          },
        );
      }
    } finally {
      if (alive.current) {
        locked.current = false;
        setBusy(false);
      }
    }
  }
  async function discard(close = true): Promise<void> {
    if (locked.current) return;
    const captured = preparation;
    setPreparation(null);
    setConfirmed(false);
    setInvalid(null);
    if (close) props.onClose();
    if (!captured) return;
    // Dismissal does not wait for remote cleanup. The host also expires every candidate.
    void Promise.resolve()
      .then(() =>
        props.onDiscard(
          { workspaceId: props.workspaceId, preparationId: captured.preparationId },
          AbortSignal.timeout(10_000),
        ),
      )
      .catch(() => {});
  }
  return (
    <Overlay onClose={busy ? undefined : () => void discard()}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="collection-migration-title"
        className="dohc-elevated dohc-pop-in flex max-h-[88vh] w-[min(720px,calc(100vw-32px))] max-w-[calc(100vw-32px)] flex-col gap-3 overflow-y-auto rounded-xl border border-line bg-panel p-5"
      >
        <div>
          <h2 id="collection-migration-title" className="m-0 text-base font-semibold text-ink">
            {restored
              ? `Restore ${restored.name}`
              : `${undo ? "Undo" : "Review"} ${props.canvas ? "list" : "Collection"} change`}
          </h2>
          <p className="m-0 text-[12px] text-muted">
            {restored
              ? `Restore saved ${restored.name} values to records that still exist. Later edits stay in place. Records added since then will have a blank ${restored.name} field. Deleted records stay deleted.`
              : props.generatedChange
                ? "Review the fields before applying this change."
                : "Review the captured source before applying it. dohc does not edit custom actions."}
          </p>
        </div>
        {!preparation ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void run("prepare");
            }}
            className="flex flex-col gap-3"
          >
            {!props.generatedChange ? (
              <>
                <label className="text-[12px] text-muted">
                  Collection definition
                  <input
                    aria-label="Collection definition"
                    value={datasetPath}
                    disabled={busy}
                    className={`${inputClass} mt-1`}
                    onChange={(event) => setDatasetPath(event.target.value)}
                  />
                </label>
                <label className="text-[12px] text-muted">
                  Migration file
                  <input
                    aria-label="Migration file"
                    value={migrationPath}
                    disabled={busy}
                    className={`${inputClass} mt-1`}
                    onChange={(event) => setMigrationPath(event.target.value)}
                  />
                </label>
              </>
            ) : (
              <p className="m-0 text-[12px] text-muted">
                Prepare a fresh review before applying these field changes.
              </p>
            )}
            {invalid ? (
              <p role="alert" className="m-0 text-[12px] text-danger">
                {invalid}
              </p>
            ) : null}
            <div className="flex justify-end gap-2">
              <SecondaryButton type="button" disabled={busy} onClick={props.onClose}>
                Cancel
              </SecondaryButton>
              <PrimaryButton type="submit" disabled={busy}>
                {busy ? "Preparing…" : "Review change"}
              </PrimaryButton>
            </div>
          </form>
        ) : (
          <>
            {warningHeadline && !undo ? (
              <div
                data-testid="migration-destructive-warning"
                className="flex items-start gap-2 rounded-lg border border-warning/50 bg-panel-2 p-3 text-[12px] text-ink"
              >
                <TriangleAlert size={14} aria-hidden className="mt-0.5 shrink-0 text-warning" />
                <div className="min-w-0 space-y-1">
                  <p className="m-0 font-medium text-ink">{warningHeadline}</p>
                  {removedStructure.some((change) => change.field) && (
                    <p className="m-0 text-muted">
                      Saved views and automations that use a removed field may stop working.
                      {!preservesAccess &&
                        (owner
                          ? " Restoring the field may not restore access for apps or collaborators."
                          : " Apps or collaborators may lose access.")}
                    </p>
                  )}
                  <p className="m-0 text-muted">
                    {removedField && owner
                      ? "You can undo this removal in History before anyone saves a record or changes the list again. After a record changes, only some private lists can recover field values. To keep a copy, discard this review and choose Export recovery first."
                      : hasConfirmedLoss
                        ? owner
                          ? "You can undo this change from History before anyone saves a record or changes the list again. After that, History may be unable to recover lost values. To keep a copy, choose Export recovery before you approve."
                          : "Removed records, dropped fields, and cleared or overwritten values can't be restored after approval."
                        : owner
                          ? "Check the record preview to confirm your values moved. You can undo this change from History before anyone saves a record or changes the list again. After that, History cannot bring back removed or overwritten values. To keep a copy, choose Export recovery before you approve."
                          : "Check the record preview to confirm your values moved. Removed or overwritten values can't be restored after approval."}
                  </p>
                </div>
              </div>
            ) : null}
            {!namesOnly && !restored && (
              <div className="flex items-center gap-3 border-b border-line pb-3 text-[12px] text-muted">
                <span>
                  Current revision{" "}
                  <strong className="ml-1 tabular-nums text-ink">
                    {preparation.previousRevision.revision}
                  </strong>
                </span>
                <ArrowRight size={14} strokeWidth={1.9} aria-hidden />
                <span>
                  New revision{" "}
                  <strong className="ml-1 tabular-nums text-ink">
                    {preparation.revision.revision}
                  </strong>
                </span>
              </div>
            )}
            {!restored && (
              <section aria-label="Field changes">
                <h3 className="m-0 text-[12px] font-semibold text-ink">Fields</h3>
                {hiddenField && (
                  <p role="alert" className="text-[13px] text-warning">
                    {hiddenField.name} won’t appear in this list until its custom read action
                    includes the field. Edit the rules in source and review the change.
                  </p>
                )}
                {diff.length ? (
                  <ul className="m-0 mt-2 flex list-none flex-col gap-3 p-0">
                    {diff.map((change, index) => {
                      const ChangeIcon =
                        change.kind === "removed" ? Minus : change.kind === "added" ? Plus : Pencil;
                      return (
                        <li
                          key={`${change.table}:${change.field}:${index}`}
                          className="rounded-lg border border-line text-[12px]"
                        >
                          <div className="flex flex-wrap items-center gap-2 border-b border-line bg-panel-2 px-3 py-2">
                            <span
                              className={`inline-flex items-center gap-1 ${change.kind === "removed" ? "text-danger" : change.kind === "added" ? "text-success" : "text-ink"}`}
                            >
                              <ChangeIcon size={12} strokeWidth={1.9} aria-hidden />
                              {change.kind === "removed"
                                ? "Removed"
                                : change.kind === "added"
                                  ? "Added"
                                  : "Changed"}
                            </span>
                            <span className="font-medium text-ink">
                              {change.table}
                              {change.field ? ` · ${change.field}` : ""}
                            </span>
                            <span className="ml-auto text-[12px] text-muted">{change.detail}</span>
                          </div>
                          <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] gap-3 p-3">
                            <div className="min-w-0">
                              <span className="text-[12px] text-muted">Before</span>
                              <p className="m-0 mt-1 whitespace-pre-wrap break-words text-muted">
                                {change.before ?? "None"}
                              </p>
                            </div>
                            <ArrowRight
                              size={14}
                              strokeWidth={1.9}
                              aria-hidden
                              className="mt-6 text-muted"
                            />
                            <div className="min-w-0">
                              <span className="text-[12px] text-muted">After</span>
                              <p className="m-0 mt-1 whitespace-pre-wrap break-words text-ink">
                                {change.after ?? "None"}
                              </p>
                            </div>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="m-0 mt-2 text-[12px] text-muted">
                    No field changes in this revision.
                  </p>
                )}
              </section>
            )}
            {undo ? (
              <p
                data-testid="migration-undo-summary"
                className="m-0 rounded-lg border border-line bg-panel-2 p-3 text-[12px] text-ink"
              >
                Records go back to how they were just before this change. Nothing was saved after
                it, so no newer record is lost.
              </p>
            ) : null}
            {!namesOnly &&
              !undo &&
              (candidateMatches ? (
                <CollectionMigrationDataPreview
                  workspaceId={props.workspaceId}
                  preparationId={preparation.preparationId}
                  previousRevision={preparation.previousRevision}
                  revision={preparation.revision}
                  preview={preparation.candidate.preview}
                  restoredField={restored?.fieldId}
                  onLoad={props.onLoadPreview}
                  onError={props.onError}
                />
              ) : (
                <p className="m-0 text-[12px] text-muted">
                  This review has no matching data preview. Prepare the change again.
                </p>
              ))}
            {!restored &&
            JSON.stringify(preparation.previousRevision.definition.operations) !==
              JSON.stringify(preparation.revision.definition.operations) ? (
              <details>
                <summary className="cursor-pointer text-[12px] text-warning">
                  Actions or permissions changed
                </summary>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <p className="text-[12px] text-muted">Before</p>
                    <pre className="max-h-48 overflow-auto bg-bg p-3 font-mono text-[11px] text-ink">
                      {JSON.stringify(preparation.previousRevision.definition.operations, null, 2)}
                    </pre>
                  </div>
                  <div>
                    <p className="text-[12px] text-muted">After</p>
                    <pre className="max-h-48 overflow-auto bg-bg p-3 font-mono text-[11px] text-ink">
                      {JSON.stringify(preparation.revision.definition.operations, null, 2)}
                    </pre>
                  </div>
                </div>
              </details>
            ) : null}
            {!namesOnly && !undo && !restored && (
              <>
                <details>
                  <summary className="cursor-pointer text-[12px] text-muted">
                    Show migration SQL
                  </summary>
                  <pre className="max-h-48 overflow-auto rounded-lg border border-line bg-bg p-3 font-mono text-[11px] text-ink">
                    {preparation.migrationSql}
                  </pre>
                </details>
                <details>
                  <summary className="cursor-pointer text-[12px] text-muted">
                    Show new schema
                  </summary>
                  <pre className="max-h-48 overflow-auto rounded-lg border border-line bg-bg p-3 font-mono text-[11px] text-ink">
                    {preparation.schemaSql}
                  </pre>
                </details>
                <details>
                  <summary className="cursor-pointer text-[12px] text-muted">
                    Show new operation source
                  </summary>
                  <pre className="max-h-48 overflow-auto rounded-lg border border-line bg-bg p-3 font-mono text-[11px] text-ink">
                    {preparation.operationSource}
                  </pre>
                </details>
              </>
            )}
            {preparation.warnings?.length ? (
              <ul
                aria-label="Warnings"
                className="m-0 flex list-none flex-col gap-1 rounded-lg border border-warning/50 bg-panel-2 p-3 text-[12px] text-ink"
              >
                {preparation.warnings.map((warning) => (
                  <li key={warning} className="flex items-start gap-2">
                    <TriangleAlert size={14} aria-hidden className="mt-0.5 shrink-0 text-warning" />
                    <span className="min-w-0">{warning}</span>
                  </li>
                ))}
              </ul>
            ) : null}
            {hasAffectedBoundApps || preparation.boundAppsIncomplete ? (
              <section
                aria-label="Connected apps"
                className="flex flex-col gap-2 rounded-lg border border-line bg-panel-2 p-3 text-[12px]"
              >
                <p className="m-0 font-medium text-ink">
                  {hasAffectedBoundApps
                    ? `Connected apps (${affectedBoundApps.length})`
                    : "Connected apps"}
                </p>
                {hasAffectedBoundApps ? (
                  <ul className="m-0 flex list-none flex-col gap-2 p-0">
                    {affectedBoundApps.map((app) => (
                      <li
                        key={`${app.scope}:${app.publicationId}`}
                        className="flex flex-col gap-1 border-t border-line/60 pt-2 first:border-t-0 first:pt-0"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono text-[11px] text-ink">{app.appRoot}</span>
                            {app.scope !== "form" && app.alias ? (
                              <span className="text-[11px] text-muted">({app.alias})</span>
                            ) : null}
                            <span className="rounded bg-panel px-1.5 py-0.5 text-[11px] text-muted">
                              {BOUND_APP_SCOPE_LABEL[app.scope]}
                            </span>
                          </span>
                          <span
                            className={`text-[11px] font-medium ${app.status === "incompatible" ? "text-danger" : "text-warning"}`}
                          >
                            {boundAppStatusLabel(app.status)}
                          </span>
                        </div>
                        {app.reasons?.length ? (
                          <ul className="m-0 list-disc pl-4 text-[11px] text-muted">
                            {app.reasons.map((reason) => (
                              <li key={reason}>{reason}</li>
                            ))}
                          </ul>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {preparation.boundAppsIncomplete ? (
                  <p className="m-0 text-[11px] text-muted">
                    Some connected apps could not be checked right now. Check Collection access
                    after applying this change.
                  </p>
                ) : null}
              </section>
            ) : null}
            <p className="m-0 text-[12px] text-muted">
              {restored
                ? "If the list changes during review, open History to review it again."
                : "This preview used a saved copy. Approval applies this exact result if the Collection has not changed."}
            </p>
            {(!restored || requiresConfirm) && (
              <p
                className={
                  namesOnly && !hasAffectedBoundApps && !preparation.boundAppsIncomplete
                    ? "m-0 text-[12px] text-muted"
                    : "m-0 rounded-lg border border-warning/50 bg-panel-2 p-3 text-[12px] text-ink"
                }
              >
                {preservesAccess
                  ? hasAffectedBoundApps
                    ? `This change keeps current access rules, though the connected apps listed above still need review.${!noRecordChanges && candidateMatches ? " Review the record changes above before approving." : ""}`
                    : preparation.boundAppsIncomplete
                      ? `This change keeps current access rules, though some connected apps could not be checked right now.${!noRecordChanges && candidateMatches ? " Review the record changes above before approving." : ""}`
                      : !noRecordChanges && candidateMatches
                        ? "Existing shared apps keep working and access stays unchanged. Review the record changes above before approving."
                        : "Existing shared apps keep working. Access stays unchanged."
                  : candidateMatches && !undo
                    ? "Review changed values before approval. Changed rules require renewed app and collaborator approval."
                    : "Changed rules require renewed app and collaborator approval."}
                {!warningHeadline && owner && !undo
                  ? namesOnly && historyCanReverse
                    ? " Collection History can reverse name and button changes."
                    : historyCanReverse
                      ? noRecordChanges
                        ? " Collection History can reverse name, button, and action changes."
                        : " Collection History can reverse name, button, and action changes. It can undo record changes only until a record is saved after this change."
                      : " Collection History can undo this change only until a record is saved after it."
                  : ""}
              </p>
            )}
            {requiresConfirm && (
              <label className="flex items-center gap-2 text-[12px] text-ink">
                <input
                  type="checkbox"
                  checked={confirmed}
                  disabled={busy}
                  onChange={(event) => setConfirmed(event.target.checked)}
                />
                I reviewed this change and its effect on existing data
              </label>
            )}
            {invalid || props.reviewer === "former-admin" ? (
              <p role="alert" className="m-0 text-[12px] text-danger">
                {props.reviewer === "former-admin"
                  ? "You're no longer an Admin of this workspace, so you can't change its Collections' rules."
                  : invalid}
              </p>
            ) : null}
            <div className="flex flex-wrap justify-end gap-2">
              {!restored && (
                <SecondaryButton disabled={busy} onClick={() => void discard(false)}>
                  Review another change
                </SecondaryButton>
              )}
              <SecondaryButton disabled={busy} onClick={() => void discard()}>
                Discard review
              </SecondaryButton>
              {props.reviewer === "former-admin" ? null : (
                <ApproveButton
                  disabled={busy || (requiresConfirm && !confirmed) || !candidateMatches}
                  onClick={() => void run("approve")}
                >
                  {busy
                    ? "Applying…"
                    : restored
                      ? `Restore ${restored.name}`
                      : undo
                        ? "Undo change"
                        : "Approve change"}
                </ApproveButton>
              )}
            </div>
          </>
        )}
      </div>
    </Overlay>
  );
}
