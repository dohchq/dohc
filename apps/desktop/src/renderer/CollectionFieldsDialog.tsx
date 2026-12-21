import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, X } from "lucide-react";
import {
  datasetColumnFields,
  isDatasetWebAddress,
  type DatasetDescription,
} from "@dohc/security-contract/dataset";
import { datasetRevisionHistoryReversible } from "../workspaces/datasetHistoryReversibility";
import { DatasetSchemaChange, type DatasetMigrationPreparation } from "@dohc/cli/dataset";
import {
  formatCalendarDate,
  formatDatePreview,
  formatIsoDate,
  parseDateInput,
} from "@dohc/collection-views/calendar-dates";
import { fieldChangeRefusalWords } from "../ipc/errorWords";
import { listDefaults } from "./collections/datasetDefinitionFromDrafts";
import { isGeneratedRecordIdField } from "./transactionalCollectionModel";
import { Overlay } from "./Overlay";
import {
  CollectionMigrationReviewDialog,
  isSafeDirectSchemaChange,
  type CollectionMigrationReviewDialogProps,
} from "./CollectionMigrationReviewDialog";
import type { AutomationButtonState } from "@dohc/automation-executor/automation-buttons";
import {
  FieldError,
  IconButton,
  PrimaryButton,
  SecondaryButton,
  SectionLabel,
} from "./ui/controls";
import {
  inputClass,
  NO_OPTIONS_PROBLEM,
  parseOptionsText,
  selectClass,
} from "./collections/FieldForm";

export interface CollectionFieldsDialogProps {
  canvas?: boolean;
  workspaceId: string;
  dataset: DatasetDescription;
  tableId: string;
  onPrepare(
    change: DatasetSchemaChange,
    signal: AbortSignal,
    checkUnused?: true,
  ): Promise<DatasetMigrationPreparation>;
  onRemoveUnused?(prepared: DatasetMigrationPreparation, name: string): Promise<"review" | "done">;
  onApprove: CollectionMigrationReviewDialogProps["onApprove"];
  onDiscard: CollectionMigrationReviewDialogProps["onDiscard"];
  onLoadPreview: CollectionMigrationReviewDialogProps["onLoadPreview"];
  onError: CollectionMigrationReviewDialogProps["onError"];
  onNotice?(message: string): void;
  onClose(): void;
  onReviewSource(): void;
  /** What each of the table's Button fields does now, by name; null while main has not answered. */
  buttonStates?: ReadonlyMap<string, AutomationButtonState> | null;
  /** Opens the ⚡ builder on a button nothing uses, with its trigger filled in. */
  onChooseButton?(field: string): void;
  /** A button named for an action was approved: the ⚡ builder opens on what it does. */
  onButtonAdded?(field: string): void;
  addType?: FieldType;
  /** A change to prepare as the dialog opens: a failed one's Try again, after the page read the Collection again. */
  retry?: { change: DatasetSchemaChange } | null;
  /** Try again on a failed change. The Collection may have changed since this dialog opened, so the page reads it first. */
  onRetry?(change: DatasetSchemaChange): void;
  reviewer?: CollectionMigrationReviewDialogProps["reviewer"];
}
type FieldType = Extract<DatasetSchemaChange, { kind: "changeField" }>["type"];
type DialogErrorTarget = "name" | "options" | "rules-default" | "rules-unique" | "default" | "form";
type DialogError = { target: DialogErrorTarget; message: string };
type RuleDraft = {
  type: FieldType;
  required: boolean;
  unique: boolean;
  options: string;
  hasDefault: boolean;
  defaultText: string;
};
const types: Array<[FieldType, string]> = [
  ["text", "Text"],
  ["number", "Number"],
  ["checkbox", "Checkbox"],
  ["date", "Date"],
  ["select", "Select"],
  ["multi-select", "Multi-select"],
  ["url", "URL"],
  ["attachment", "File"],
];

function ruleSummary(draft: RuleDraft, today: Date): string {
  const parts: string[] = [];
  if (draft.required && draft.type !== "attachment") parts.push("Required");
  if (draft.unique && draft.type !== "attachment" && draft.type !== "multi-select")
    parts.push("Unique");
  if (draft.hasDefault && draft.type !== "attachment") {
    let label = draft.defaultText.trim();
    if (draft.type === "checkbox") label = draft.defaultText === "true" ? "Checked" : "Unchecked";
    else if (draft.type === "date") {
      const parsed = parseDateInput(draft.defaultText, today, { allowRelative: false });
      label = parsed ? formatCalendarDate(parsed) : "";
    } else if (
      draft.type === "select" &&
      !parseOptionsText(draft.options).includes(draft.defaultText)
    ) {
      label = "";
    } else if (draft.type === "multi-select") {
      const valid = parseOptionsText(draft.options);
      label = parseOptionsText(draft.defaultText)
        .filter((entry) => valid.includes(entry))
        .join(", ");
    }
    parts.push(label ? `Default: ${label}` : "Default");
  }
  return parts.join(", ");
}

export function CollectionFieldsDialog(props: CollectionFieldsDialogProps) {
  return (
    <ScopedFields
      key={`${props.workspaceId}:${props.dataset.datasetId}:${props.tableId}:${props.dataset.revisionSha256}`}
      {...props}
    />
  );
}
function ScopedFields(props: CollectionFieldsDialogProps) {
  const [today] = useState(() => new Date());
  const table = props.dataset.tables.find((table) => table.tableId === props.tableId);
  // Buttons get their own controls. Names stay unique across every field.
  const columns = table
    ? datasetColumnFields(table).filter(
        (field) => !props.canvas || !isGeneratedRecordIdField(field),
      )
    : [];
  const removableFields = table
    ? table.fields.filter(
        (field) =>
          field.type === "button" ||
          (field.type !== "vector" &&
            field.fieldId !== table.primaryKeyFieldId &&
            (!props.canvas || !isGeneratedRecordIdField(field))),
      )
    : [];
  const available = (label: string) =>
    !table?.fields.some((field) => field.name.toLowerCase() === label.toLowerCase());
  const presets = props.canvas
    ? (["calendar", "board"] as const).filter((layout) => available(listDefaults[layout].field))
    : [];
  const [kind, setKind] = useState<DatasetSchemaChange["kind"]>("addField"),
    [name, setName] = useState(
      props.addType === "date" && presets.includes("calendar") ? listDefaults.calendar.field : "",
    );
  const [fieldId, setFieldId] = useState(columns[0]?.fieldId ?? ""),
    [type, setType] = useState<FieldType>(props.addType ?? "text");
  const [required, setRequired] = useState(false),
    [unique, setUnique] = useState(false),
    [hasDefault, setHasDefault] = useState(false),
    [rulesOpen, setRulesOpen] = useState(false);
  const [defaultText, setDefaultText] = useState(""),
    [options, setOptions] = useState(""),
    [editOptions, setEditOptions] = useState<string[]>([]);
  const [review, setReview] = useState<{
    preparation: DatasetMigrationPreparation;
    change: DatasetSchemaChange;
  } | null>(null);
  const buttonFields = table?.fields.filter((field) => field.type === "button") ?? [];
  const actions = props.onButtonAdded
    ? props.dataset.operations.filter(
        (operation) =>
          operation.tableId === props.tableId &&
          operation.kind === "action" &&
          !operation.readOnly &&
          !table?.fields.some((field) => field.name === operation.label),
      )
    : [];
  const [pending, setPending] = useState(false),
    [error, setError] = useState<DialogError | null>(null);
  const id = useId();
  const controls = useRef<Partial<Record<DialogErrorTarget, HTMLElement | null>>>({});
  const lifetime = useRef<AbortController | null>(null),
    active = useRef(true),
    locked = useRef(false);
  const selectedField = columns.find((field) => field.fieldId === fieldId);
  const selectedRemovableField = removableFields.find((field) => field.fieldId === fieldId);
  const setControlRef = (target: DialogErrorTarget, element: HTMLElement | null) => {
    controls.current[target] = element;
  };
  function selectField(nextId: string) {
    const field = columns.find((entry) => entry.fieldId === nextId);
    const anyField = table?.fields.find((entry) => entry.fieldId === nextId);
    setFieldId(nextId);
    setName(anyField?.name ?? "");
    setType(field && field.type !== "vector" ? field.type : "text");
    setRequired(field?.required ?? false);
    setEditOptions(
      field && (field.type === "select" || field.type === "multi-select")
        ? [...(field.options ?? [])]
        : [],
    );
    setError(null);
  }
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      lifetime.current?.abort();
    };
  }, []);
  useEffect(() => {
    if (!error || error.target === "form") return;
    controls.current[error.target]?.focus();
  }, [error]);
  function failValidation(next: DialogError) {
    if (
      next.target === "default" ||
      next.target === "rules-default" ||
      next.target === "rules-unique"
    ) {
      setRulesOpen(true);
    }
    setError(next);
  }
  function parseSchemaChange(
    raw: unknown,
  ): { ok: true; change: DatasetSchemaChange } | { ok: false; error: DialogError } {
    try {
      return { ok: true, change: DatasetSchemaChange.parse(raw) };
    } catch {
      return { ok: false, error: { target: "form", message: "Check the field values." } };
    }
  }
  function validateDraft():
    | { ok: true; change: DatasetSchemaChange }
    | { ok: false; error: DialogError } {
    if (kind === "removeField") {
      if (!selectedRemovableField) {
        return { ok: false, error: { target: "form", message: "Choose a field to remove." } };
      }
      return parseSchemaChange({
        kind,
        tableId: props.tableId,
        fieldId: selectedRemovableField.fieldId,
      });
    }
    if (kind === "changeField") {
      const payload: Record<string, unknown> = {
        kind,
        tableId: props.tableId,
        fieldId,
        type,
        required,
      };
      if (selectedField?.type === "select" || selectedField?.type === "multi-select") {
        const trimmed = editOptions.map((option) => option.trim());
        if (!trimmed.length) {
          return { ok: false, error: { target: "options", message: NO_OPTIONS_PROBLEM } };
        }
        if (trimmed.some((option) => !option.length)) {
          return {
            ok: false,
            error: {
              target: "options",
              message: "Enter text for every option or remove blank ones.",
            },
          };
        }
        if (trimmed.length > 100 || trimmed.some((option) => option.length > 200)) {
          return {
            ok: false,
            error: {
              target: "options",
              message: "Use up to 100 options, each 200 characters or less.",
            },
          };
        }
        if (new Set(trimmed).size !== trimmed.length) {
          return {
            ok: false,
            error: { target: "options", message: "Remove duplicate options." },
          };
        }
        if (
          selectedField.type === "select" &&
          typeof selectedField.default === "string" &&
          !trimmed.includes(selectedField.default)
        ) {
          return {
            ok: false,
            error: {
              target: "options",
              message: `Keep "${selectedField.default}" (used as the default) or edit the default in source.`,
            },
          };
        }
        if (
          selectedField.type === "multi-select" &&
          Array.isArray(selectedField.default) &&
          selectedField.default.some(
            (entry) => typeof entry === "string" && !trimmed.includes(entry),
          )
        ) {
          return {
            ok: false,
            error: {
              target: "options",
              message: "Keep options used in the field's default or edit the default in source.",
            },
          };
        }
        payload.options = trimmed;
      }
      return parseSchemaChange(payload);
    }
    const label = name.trim();
    if (!label) return { ok: false, error: { target: "name", message: "Enter a name." } };
    if (label.length > 128) {
      return {
        ok: false,
        error: { target: "name", message: "Shorten the name to 128 characters or less." },
      };
    }
    if (kind === "renameCollection") {
      return parseSchemaChange({ kind, name: label });
    }
    if (kind === "renameTable") {
      return parseSchemaChange({ kind, tableId: props.tableId, name: label });
    }
    if (
      table?.fields.some(
        (field) =>
          field.name.toLocaleLowerCase() === label.toLocaleLowerCase() &&
          (kind === "addField" || field.fieldId !== fieldId),
      )
    ) {
      return {
        ok: false,
        error: { target: "name", message: "A field already uses this name. Choose another name." },
      };
    }
    if (kind === "renameField") {
      return parseSchemaChange({ kind, tableId: props.tableId, fieldId, name: label });
    }
    if (type === "relation") {
      return { ok: false, error: { target: "form", message: "Choose a field type." } };
    }
    const field: Extract<DatasetSchemaChange, { kind: "addField" }>["field"] = {
      name: label,
      type,
      required: type === "attachment" ? false : required,
      unique: type === "attachment" || type === "multi-select" ? false : unique,
    };
    if (type === "select" || type === "multi-select") {
      const parsedOptions = parseOptionsText(options);
      if (!parsedOptions.length) {
        return { ok: false, error: { target: "options", message: NO_OPTIONS_PROBLEM } };
      }
      if (parsedOptions.length > 100 || parsedOptions.some((option) => option.length > 128)) {
        return {
          ok: false,
          error: {
            target: "options",
            message: "Use up to 100 options, each 128 characters or less.",
          },
        };
      }
      field.options = parsedOptions;
    }
    const appliesDefault = hasDefault && type !== "attachment";
    if (field.required && !appliesDefault) {
      return {
        ok: false,
        error: {
          target: "rules-default",
          message: "A new required field needs a default for existing records.",
        },
      };
    }
    if (field.unique && appliesDefault) {
      return {
        ok: false,
        error: {
          target: "rules-unique",
          message: "A unique field cannot have a default value.",
        },
      };
    }
    if (appliesDefault) {
      if (type === "number") {
        if (!defaultText.trim() || !Number.isFinite(Number(defaultText))) {
          return {
            ok: false,
            error: { target: "default", message: "Enter a number for the default." },
          };
        }
        field.default = Number(defaultText);
      } else if (type === "checkbox") {
        field.default = defaultText === "true";
      } else if (type === "date") {
        const parsed = parseDateInput(defaultText, today, { allowRelative: false });
        if (!parsed) {
          return {
            ok: false,
            error: {
              target: "default",
              message: parseDateInput(defaultText, today)
                ? "Default dates are fixed. Enter a calendar date, such as 2026-12-05 or Dec 5."
                : "Enter a date, such as 2026-12-05 or Dec 5.",
            },
          };
        }
        field.default = formatIsoDate(parsed);
      } else if (type === "select") {
        if (!field.options?.includes(defaultText)) {
          return {
            ok: false,
            error: { target: "default", message: `Choose one of ${label}'s options.` },
          };
        }
        field.default = defaultText;
      } else if (type === "multi-select") {
        const chosen = parseOptionsText(defaultText);
        if (chosen.some((entry) => !field.options?.includes(entry))) {
          return {
            ok: false,
            error: { target: "default", message: "Use only options listed above." },
          };
        }
        field.default = chosen;
      } else if (type === "url") {
        if (!isDatasetWebAddress(defaultText)) {
          return {
            ok: false,
            error: { target: "default", message: "Enter an http:// or https:// URL." },
          };
        }
        field.default = defaultText;
      } else {
        field.default = defaultText;
      }
    }
    return parseSchemaChange({ kind, tableId: props.tableId, field });
  }
  function prepare(button?: string) {
    if (locked.current || !active.current) return;
    const result = button
      ? parseSchemaChange({ kind: "addButton", tableId: props.tableId, name: button })
      : validateDraft();
    if (!result.ok) {
      failValidation(result.error);
      return;
    }
    setError(null);
    void prepareChange(result.change);
  }
  function directApplySummary(change: DatasetSchemaChange): string {
    if (change.kind === "addField") return `Added ${change.field.name}`;
    if (change.kind === "addButton") return `Added ${change.name}`;
    if (
      change.kind === "renameField" ||
      change.kind === "renameTable" ||
      change.kind === "renameCollection"
    )
      return `Renamed to ${change.name}`;
    if (change.kind === "changeField") {
      const target = table?.fields.find((entry) => entry.fieldId === change.fieldId);
      return target ? `Saved ${target.name}` : "Saved field";
    }
    return "Saved change";
  }
  async function prepareChange(change: DatasetSchemaChange) {
    if (locked.current || !active.current) return;
    locked.current = true;
    setPending(true);
    const abort = new AbortController();
    lifetime.current = abort;
    let preparedToDiscard: string | null = null;
    let applyingDirect = false;
    const discardPrepared = (preparationId: string) =>
      void props
        .onDiscard({ workspaceId: props.workspaceId, preparationId }, new AbortController().signal)
        .catch(() => undefined);
    try {
      async function prepare(checkUnused = false) {
        const result = checkUnused
          ? await props.onPrepare(change, abort.signal, true)
          : await props.onPrepare(change, abort.signal);
        if (!active.current || abort.signal.aborted) {
          discardPrepared(result.preparationId);
          return null;
        }
        if (
          result.expected.workspaceId !== props.workspaceId ||
          result.expected.datasetId !== props.dataset.datasetId ||
          result.revision.datasetId !== props.dataset.datasetId ||
          result.previousRevision.revisionSha256 !== props.dataset.revisionSha256
        ) {
          discardPrepared(result.preparationId);
          throw new Error(
            "This review belongs to another Collection revision. Refresh the Collection.",
          );
        }
        return result;
      }
      const remove =
        props.canvas && props.reviewer === "owner" && !props.retry && props.onRemoveUnused;
      let preparation = await prepare(!!remove && change.kind === "removeField");
      if (!preparation) return;
      if (
        remove &&
        change.kind === "removeField" &&
        preparation.unusedField === change.fieldId &&
        selectedRemovableField?.fieldId === change.fieldId
      ) {
        if ((await remove(preparation, selectedRemovableField.name)) === "done") return;
        // A refused approval consumed its preparation. Only show a new review.
        if (!active.current || abort.signal.aborted) return;
        preparation = await prepare();
        if (!preparation) return;
      }
      const canDirectApply =
        change.kind !== "removeField" &&
        isSafeDirectSchemaChange({
          preparation,
          workspaceId: props.workspaceId,
          datasetId: props.dataset.datasetId,
          reviewer: props.reviewer,
          canvasTableId: props.canvas && change.kind === "addField" ? props.tableId : undefined,
        });
      if (canDirectApply) {
        preparedToDiscard = preparation.preparationId;
        applyingDirect = true;
        await props.onApprove(
          {
            workspaceId: props.workspaceId,
            preparationId: preparation.preparationId,
            revisionSha256: preparation.revision.revisionSha256,
            approvalDigest: preparation.approvalDigest,
          },
          abort.signal,
        );
        preparedToDiscard = null;
        if (change.kind === "addButton") props.onButtonAdded?.(change.name);
        const recovery = datasetRevisionHistoryReversible(
          preparation.previousRevision,
          preparation.revision,
        )
          ? "Undo from History."
          : "Undo from History until a record is saved.";
        props.onNotice?.(`${directApplySummary(change)}. ${recovery}`);
        if (active.current && !abort.signal.aborted) props.onClose();
        return;
      }
      setReview({ preparation, change });
    } catch (error) {
      if (preparedToDiscard) {
        const discardId = preparedToDiscard;
        preparedToDiscard = null;
        discardPrepared(discardId);
      }
      const { onRetry } = props;
      // Records that stop the change are named here, where it was asked; trying again would refuse again.
      const refusal = fieldChangeRefusalWords(error);
      if (refusal !== null) {
        if (active.current && !abort.signal.aborted) setError({ target: "form", message: refusal });
      } else if (active.current && !abort.signal.aborted)
        props.onError(
          applyingDirect
            ? "dohc could not apply this field change."
            : "dohc could not prepare this field change.",
          error,
          change.kind === "removeField"
            ? null
            : onRetry
              ? () => onRetry(change)
              : () => {
                  if (active.current) void prepareChange(change);
                },
        );
    } finally {
      if (active.current) {
        locked.current = false;
        setPending(false);
      }
    }
  }
  const { retry } = props;
  useEffect(() => {
    if (retry) void prepareChange(retry.change);
  }, [retry]);
  if (review)
    return (
      <CollectionMigrationReviewDialog
        canvas={props.canvas}
        workspaceId={props.workspaceId}
        datasetId={props.dataset.datasetId}
        initialPreparation={review.preparation}
        canvasTableId={
          props.canvas && review.change.kind === "addField" ? props.tableId : undefined
        }
        generatedChange
        reviewer={props.reviewer}
        onPrepare={(_input, signal) => props.onPrepare(review.change, signal)}
        onApprove={async (input, signal) => {
          await props.onApprove(input, signal);
          // The button exists now. What it does is chosen in the builder, where it can be saved.
          if (review.change.kind === "addButton") props.onButtonAdded?.(review.change.name);
        }}
        onDiscard={props.onDiscard}
        onLoadPreview={props.onLoadPreview}
        onClose={props.onClose}
        onError={props.onError}
      />
    );
  const nameError = error?.target === "name" ? error.message : null;
  const optionsError = error?.target === "options" ? error.message : null;
  const rulesDefaultError = error?.target === "rules-default" ? error.message : null;
  const rulesUniqueError = error?.target === "rules-unique" ? error.message : null;
  const rulesError = rulesDefaultError ?? rulesUniqueError;
  const defaultError = error?.target === "default" ? error.message : null;
  const formError = error?.target === "form" ? error.message : null;
  const nameId = `${id}-name`;
  const nameErrorId = `${id}-name-error`;
  const optionsId = `${id}-options`;
  const optionsErrorId = `${id}-options-error`;
  const rulesId = `${id}-rules`;
  const summaryId = `${id}-rules-summary`;
  const rulesErrorId = `${id}-rules-error`;
  const defaultId = `${id}-default`;
  const defaultErrorId = `${id}-default-error`;
  const formErrorId = `${id}-form-error`;
  const selectOptions = type === "select" ? parseOptionsText(options) : [];
  const selectedDefault = selectOptions.includes(defaultText) ? defaultText : "";
  const parsedDateDefault =
    type === "date" && hasDefault
      ? parseDateInput(defaultText, today, { allowRelative: false })
      : null;
  const summary =
    kind === "addField"
      ? ruleSummary({ type, required, unique, options, hasDefault, defaultText }, today)
      : "";
  const clearTargets = (...targets: DialogErrorTarget[]) => {
    if (error && (targets.includes(error.target) || error.target === "form")) setError(null);
  };
  return (
    <Overlay onClose={pending ? undefined : props.onClose}>
      <form
        noValidate
        role="dialog"
        aria-modal="true"
        aria-labelledby="collection-fields-title"
        onSubmit={(event) => {
          event.preventDefault();
          prepare();
        }}
        className="dohc-elevated dohc-pop-in flex max-h-[85vh] w-[min(480px,calc(100vw-32px))] flex-col gap-3 overflow-y-auto rounded-xl border border-line bg-panel p-5"
      >
        <div className="flex items-center gap-2">
          <h2 id="collection-fields-title" className="m-0 flex-1 text-base font-semibold text-ink">
            Fields and names
          </h2>
          <IconButton aria-label="Close" title="Close" disabled={pending} onClick={props.onClose}>
            <X size={14} strokeWidth={1.9} aria-hidden />
          </IconButton>
        </div>
        {props.canvas && (
          <p className="m-0 text-[13px] text-muted">
            Changes apply to every view of {table?.name ?? props.dataset.name}.
          </p>
        )}
        <label className="text-[12px] text-muted">
          Change
          <select
            aria-label="Change"
            disabled={pending}
            className={`${selectClass} mt-1 w-full`}
            value={kind}
            onChange={(event) => {
              const next = event.target.value as DatasetSchemaChange["kind"];
              setKind(next);
              setError(null);
              if (next === "renameField") {
                selectField(
                  columns.some((field) => field.fieldId === fieldId)
                    ? fieldId
                    : (columns[0]?.fieldId ?? ""),
                );
                return;
              }
              if (next === "changeField") {
                selectField(
                  selectedField?.type === "vector" || !selectedField
                    ? (columns.find((field) => field.type !== "vector")?.fieldId ?? "")
                    : fieldId,
                );
                return;
              }
              if (next === "removeField") {
                selectField(
                  removableFields.some((field) => field.fieldId === fieldId)
                    ? fieldId
                    : (removableFields[0]?.fieldId ?? ""),
                );
                return;
              }
              if (next === "addField") {
                setType("text");
                setRequired(false);
                setUnique(false);
                setHasDefault(false);
                setDefaultText("");
                setOptions("");
                setRulesOpen(false);
              }
              setName(
                next === "renameTable"
                  ? (table?.name ?? "")
                  : next === "renameCollection"
                    ? props.dataset.name
                    : "",
              );
            }}
          >
            <option value="addField">Add field</option>
            <option value="renameField">Rename field</option>
            <option value="changeField">Edit field</option>
            {removableFields.length > 0 && <option value="removeField">Remove field</option>}
            <option value="renameTable">{props.canvas ? "Rename list" : "Rename table"}</option>
            {!props.canvas && <option value="renameCollection">Rename Collection</option>}
          </select>
        </label>
        {(kind === "renameField" || kind === "changeField" || kind === "removeField") && (
          <label className="text-[12px] text-muted">
            Field
            <select
              aria-label="Field"
              disabled={pending}
              className={`${selectClass} mt-1 w-full`}
              value={fieldId}
              onChange={(event) => selectField(event.target.value)}
            >
              {(kind === "removeField"
                ? removableFields
                : columns.filter((field) => kind !== "changeField" || field.type !== "vector")
              ).map((field) => (
                <option key={field.fieldId} value={field.fieldId}>
                  {field.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {presets.length > 0 &&
          kind === "addField" &&
          !name &&
          !rulesOpen &&
          !options &&
          !required &&
          !unique &&
          !hasDefault && (
            <div className="flex gap-2">
              {presets.map((layout) => {
                const preset = listDefaults[layout];
                return (
                  <SecondaryButton
                    key={layout}
                    type="button"
                    size="compact"
                    disabled={pending}
                    onClick={() => {
                      setName(preset.field);
                      setType(layout === "board" ? "select" : "date");
                      setOptions(preset.options);
                      setError(null);
                      controls.current.name?.focus();
                    }}
                  >
                    + {preset.field}
                  </SecondaryButton>
                );
              })}
            </div>
          )}
        {kind !== "changeField" && kind !== "removeField" && (
          <div className="flex flex-col gap-1">
            <label htmlFor={nameId} className="text-[12px] text-muted">
              Name
            </label>
            <input
              id={nameId}
              ref={(element) => setControlRef("name", element)}
              aria-label="Name"
              autoFocus
              aria-invalid={nameError ? true : undefined}
              aria-describedby={nameError ? nameErrorId : undefined}
              className={inputClass}
              disabled={pending}
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                clearTargets("name");
              }}
            />
            {nameError ? <FieldError id={nameErrorId}>{nameError}</FieldError> : null}
          </div>
        )}
        {kind === "changeField" && (
          <>
            <label className="text-[12px] text-muted">
              Type
              <select
                aria-label="Type"
                className={`${selectClass} mt-1 w-full`}
                disabled={pending}
                value={type}
                onChange={(event) => setType(event.target.value as FieldType)}
              >
                {selectedField?.type === "relation" && <option value="relation">Relation</option>}
                {types
                  .filter(
                    ([value]) =>
                      value === selectedField?.type ||
                      (["text", "number"].includes(selectedField?.type ?? "") &&
                        ["text", "number"].includes(value)),
                  )
                  .map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
              </select>
            </label>
            <label className="flex items-center gap-1 text-[12px] text-muted">
              <input
                type="checkbox"
                checked={required}
                disabled={pending}
                onChange={(event) => setRequired(event.target.checked)}
              />
              Required
            </label>
            {(selectedField?.type === "select" || selectedField?.type === "multi-select") && (
              <div className="flex flex-col gap-1.5">
                <span className="text-[12px] text-muted">Options</span>
                {editOptions.map((option, index) => (
                  <div key={index} className="flex items-center gap-1.5">
                    <input
                      ref={index === 0 ? (element) => setControlRef("options", element) : undefined}
                      aria-label={`Option ${index + 1}`}
                      aria-invalid={optionsError ? true : undefined}
                      aria-describedby={optionsError ? optionsErrorId : undefined}
                      className={`${inputClass} flex-1`}
                      disabled={pending}
                      value={option}
                      onChange={(event) => {
                        const value = event.target.value;
                        setEditOptions((prev) =>
                          prev.map((entry, idx) => (idx === index ? value : entry)),
                        );
                        clearTargets("options");
                      }}
                    />
                    <IconButton
                      type="button"
                      aria-label={`Remove option ${index + 1}`}
                      title="Remove option"
                      disabled={pending || editOptions.length <= 1}
                      onClick={() => {
                        setEditOptions((prev) => prev.filter((_, idx) => idx !== index));
                        clearTargets("options");
                      }}
                    >
                      <X size={12} strokeWidth={1.9} aria-hidden />
                    </IconButton>
                  </div>
                ))}
                <div>
                  <SecondaryButton
                    type="button"
                    size="compact"
                    disabled={pending || editOptions.length >= 100}
                    onClick={() => {
                      setEditOptions((prev) => [...prev, ""]);
                      clearTargets("options");
                    }}
                  >
                    + Add option
                  </SecondaryButton>
                </div>
                {optionsError ? <FieldError id={optionsErrorId}>{optionsError}</FieldError> : null}
              </div>
            )}
          </>
        )}
        {kind === "removeField" && selectedRemovableField && (
          <p className="m-0 text-[12px] text-muted">
            {selectedRemovableField.type === "button"
              ? `Removing ${selectedRemovableField.name} removes the button from this ${props.canvas ? "list" : "table"}. You'll review this change before applying.`
              : `Removing ${selectedRemovableField.name} also removes any values saved in it. ${props.onRemoveUnused ? "If the field is empty and unused, you can undo its removal until the next change to this list." : "You’ll see what changes before you decide."}`}
          </p>
        )}
        {kind === "addField" && (
          <>
            <label className="text-[12px] text-muted">
              Type
              <select
                aria-label="Type"
                className={`${selectClass} mt-1 w-full`}
                disabled={pending}
                value={type}
                onChange={(event) => {
                  const nextType = event.target.value as FieldType;
                  setType(nextType);
                  setRequired(false);
                  setUnique(false);
                  setHasDefault(false);
                  setDefaultText("");
                  if (nextType === "attachment") setRulesOpen(false);
                  clearTargets("options", "rules-default", "rules-unique", "default");
                }}
              >
                {types.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            {(type === "select" || type === "multi-select") && (
              <div className="flex flex-col gap-1">
                <label htmlFor={optionsId} className="text-[12px] text-muted">
                  Options
                </label>
                <input
                  id={optionsId}
                  ref={(element) => setControlRef("options", element)}
                  aria-label="Options"
                  aria-invalid={optionsError ? true : undefined}
                  aria-describedby={optionsError ? optionsErrorId : undefined}
                  className={inputClass}
                  disabled={pending}
                  value={options}
                  placeholder="Todo, Doing, Done"
                  onChange={(event) => {
                    setOptions(event.target.value);
                    clearTargets("options", "default");
                  }}
                />
                {optionsError ? <FieldError id={optionsErrorId}>{optionsError}</FieldError> : null}
              </div>
            )}
            {type !== "attachment" ? (
              <div className="flex flex-col gap-2">
                <button
                  type="button"
                  aria-expanded={rulesOpen}
                  aria-controls={rulesId}
                  aria-label="Rules"
                  aria-describedby={summary ? summaryId : undefined}
                  disabled={pending}
                  onClick={() => setRulesOpen((open) => !open)}
                  className="inline-flex h-6 max-w-full items-center gap-1 self-start rounded-md px-1 text-[12px] text-muted transition-colors duration-75 hover:bg-hover hover:text-ink disabled:text-subtle"
                >
                  {rulesOpen ? (
                    <ChevronDown size={12} strokeWidth={1.9} aria-hidden className="shrink-0" />
                  ) : (
                    <ChevronRight size={12} strokeWidth={1.9} aria-hidden className="shrink-0" />
                  )}
                  <span className="shrink-0">Rules</span>
                  {summary ? (
                    <span id={summaryId} className="truncate text-ink">
                      {summary}
                    </span>
                  ) : null}
                </button>
                {rulesOpen ? (
                  <div id={rulesId} className="flex flex-col gap-2 pl-4">
                    <div className="flex flex-wrap gap-3 text-[12px] text-muted">
                      <label className="flex items-center gap-1">
                        <input
                          type="checkbox"
                          checked={required}
                          disabled={pending}
                          onChange={(event) => {
                            setRequired(event.target.checked);
                            clearTargets("rules-default", "rules-unique");
                          }}
                        />
                        Required
                      </label>
                      {type !== "multi-select" ? (
                        <label className="flex items-center gap-1">
                          <input
                            ref={(element) => setControlRef("rules-unique", element)}
                            type="checkbox"
                            checked={unique}
                            disabled={pending}
                            aria-invalid={rulesUniqueError ? true : undefined}
                            aria-describedby={rulesUniqueError ? rulesErrorId : undefined}
                            onChange={(event) => {
                              setUnique(event.target.checked);
                              clearTargets("rules-unique");
                            }}
                          />
                          Unique
                        </label>
                      ) : null}
                      <label className="flex items-center gap-1">
                        <input
                          ref={(element) => setControlRef("rules-default", element)}
                          type="checkbox"
                          checked={hasDefault}
                          disabled={pending}
                          aria-invalid={rulesDefaultError ? true : undefined}
                          aria-describedby={rulesDefaultError ? rulesErrorId : undefined}
                          onChange={(event) => {
                            setHasDefault(event.target.checked);
                            clearTargets("rules-default", "rules-unique", "default");
                          }}
                        />
                        Default value
                      </label>
                    </div>
                    {rulesError ? <FieldError id={rulesErrorId}>{rulesError}</FieldError> : null}
                    {hasDefault ? (
                      <div className="flex flex-col gap-1">
                        <label htmlFor={defaultId} className="text-[12px] text-muted">
                          Default
                        </label>
                        {type === "checkbox" || type === "select" ? (
                          <select
                            id={defaultId}
                            ref={(element) => setControlRef("default", element)}
                            aria-label="Default"
                            aria-invalid={defaultError ? true : undefined}
                            aria-describedby={defaultError ? defaultErrorId : undefined}
                            className={selectClass}
                            disabled={pending}
                            value={type === "checkbox" ? defaultText || "false" : selectedDefault}
                            onChange={(event) => {
                              setDefaultText(event.target.value);
                              clearTargets("default");
                            }}
                          >
                            {type === "checkbox" ? (
                              <>
                                <option value="false">Unchecked</option>
                                <option value="true">Checked</option>
                              </>
                            ) : (
                              <>
                                <option value="">Choose an option</option>
                                {selectOptions.map((option) => (
                                  <option key={option} value={option}>
                                    {option}
                                  </option>
                                ))}
                              </>
                            )}
                          </select>
                        ) : (
                          <input
                            id={defaultId}
                            ref={(element) => setControlRef("default", element)}
                            aria-label="Default"
                            aria-invalid={defaultError ? true : undefined}
                            aria-describedby={defaultError ? defaultErrorId : undefined}
                            type={type === "number" ? "number" : "text"}
                            step={type === "number" ? "any" : undefined}
                            placeholder={
                              type === "date"
                                ? "2026-12-05 or Dec 5"
                                : type === "url"
                                  ? "https://example.com"
                                  : undefined
                            }
                            className={inputClass}
                            disabled={pending}
                            value={defaultText}
                            onChange={(event) => {
                              setDefaultText(event.target.value);
                              clearTargets("default");
                            }}
                          />
                        )}
                        {defaultError ? (
                          <FieldError id={defaultErrorId}>{defaultError}</FieldError>
                        ) : parsedDateDefault ? (
                          <p className="m-0 text-[12px] text-muted">
                            New records start on{" "}
                            {formatDatePreview(parsedDateDefault, today, { includeYear: true })}
                          </p>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}
            <p className="m-0 text-[12px] text-muted">
              New fields do not change shared access. Edit custom rules in source to use a new
              field.
            </p>
          </>
        )}
        {buttonFields.length > 0 || actions.length > 0 ? (
          <section aria-label="Buttons" className="flex flex-col gap-1 border-t border-line pt-3">
            <SectionLabel>Buttons</SectionLabel>
            {buttonFields.map((field) => (
              <div key={field.fieldId} className="flex h-8 items-center gap-2 rounded-md px-2">
                <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{field.name}</span>
                {props.onChooseButton &&
                props.buttonStates?.get(field.name)?.kind === "no-automation" ? (
                  <SecondaryButton
                    type="button"
                    aria-label={`Choose action: ${field.name}`}
                    disabled={pending}
                    onClick={() => props.onChooseButton?.(field.name)}
                  >
                    Choose action
                  </SecondaryButton>
                ) : null}
              </div>
            ))}
            {actions.map((operation) => (
              <div
                key={operation.operationId}
                className="flex h-8 items-center gap-2 rounded-md px-2"
              >
                <span className="min-w-0 flex-1 truncate text-[13px] text-muted">
                  {operation.label}
                </span>
                <SecondaryButton
                  type="button"
                  aria-label={`Add as button: ${operation.label}`}
                  disabled={pending}
                  onClick={() => prepare(operation.label)}
                >
                  Add as button
                </SecondaryButton>
              </div>
            ))}
          </section>
        ) : null}
        {formError ? <FieldError id={formErrorId}>{formError}</FieldError> : null}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <SecondaryButton type="button" disabled={pending} onClick={props.onReviewSource}>
            Review source change
          </SecondaryButton>
          <SecondaryButton type="button" disabled={pending} onClick={props.onClose}>
            Cancel
          </SecondaryButton>
          <PrimaryButton type="submit" disabled={pending}>
            {pending
              ? kind === "addField"
                ? "Adding…"
                : kind === "changeField"
                  ? "Saving…"
                  : kind === "removeField"
                    ? "Removing…"
                    : "Renaming…"
              : kind === "addField"
                ? "Add field"
                : kind === "changeField"
                  ? "Save changes"
                  : kind === "removeField"
                    ? "Remove field"
                    : "Rename"}
          </PrimaryButton>
        </div>
      </form>
    </Overlay>
  );
}
