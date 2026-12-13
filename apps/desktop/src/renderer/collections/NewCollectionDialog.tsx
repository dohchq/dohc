import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Plus, X } from "lucide-react";
import {
  COLLECTION_SCHEMA_FILENAME,
  type CollectionSchema,
} from "@dohc/workspace-contracts/collection";
import type { CollectionRef } from "@dohc/workspace-contracts/collection-data";
import {
  validateUserWritePath,
  workspaceDestinationError,
} from "@dohc/workspace-contracts/workspace-paths";
import {
  datasetBaseFolder,
  parseDatasetDefinition,
  type DatasetDefinition,
} from "@dohc/security-contract/dataset";
import type { AppBackendJson } from "@dohc/security-contract/app-backend";
import {
  formatCalendarDate,
  formatDatePreview,
  formatIsoDate,
  parseDateInput,
} from "@dohc/collection-views/calendar-dates";
import { FieldTypeIcon } from "@dohc/collection-views/values";
import { bridge } from "../bridge";
import { dialogPanel, Overlay } from "../Overlay";
import {
  FieldError,
  IconButton,
  PrimaryButton,
  SecondaryButton,
  SectionLabel,
} from "../ui/controls";
import { isComposingKey } from "../ui/keys";
import {
  draftToField,
  emptyFieldDraft,
  fieldDraftIssue,
  FieldDraftRow,
  inputClass,
  parseOptionsText,
  selectClass,
  type FieldDraft,
  type FieldDraftTarget,
} from "./FieldForm";
import { serializeCollectionSchema } from "./schemaAuthoring";
import { CollectionCreationPreview, CollectionKindShape } from "./CreationPreview";
import {
  datasetDefinitionFromDrafts,
  type TransactionalFieldDraft,
} from "./datasetDefinitionFromDrafts";

let nextDraftId = 0;
const makeDraftId = () => `draft-${++nextDraftId}`;

type DataDraft = {
  id: string;
  name: string;
  type: TransactionalFieldDraft["type"];
  required: boolean;
  unique: boolean;
  options: string;
  hasDefault: boolean;
  defaultText: string;
  rulesOpen: boolean;
};

type DocumentDraftRow = {
  id: string;
  draft: FieldDraft;
};

type FieldErrorTarget = FieldDraftTarget | "default";
type DialogError =
  | { scope: "name"; message: string }
  | { scope: "form"; message: string }
  | { scope: "field"; rowId: string; target: FieldErrorTarget; message: string };

const newDataDraft = (name = ""): DataDraft => ({
  id: makeDraftId(),
  name,
  type: "text",
  required: false,
  unique: false,
  options: "",
  hasDefault: false,
  defaultText: "",
  rulesOpen: false,
});

const newDocumentDraft = (name = ""): DocumentDraftRow => ({
  id: makeDraftId(),
  draft: emptyFieldDraft(name),
});

const COLLECTION_KINDS: ReadonlyArray<{
  value: "transactional" | "document";
  label: string;
  description: string;
}> = [
  {
    value: "transactional",
    label: "Data",
    description: "A list you can turn into a form or use in an app",
  },
  {
    value: "document",
    label: "Documents",
    description: "A page for each item, with fields you can sort and filter",
  },
];

const dataTypes: Array<[DataDraft["type"], string]> = [
  ["text", "Text"],
  ["number", "Number"],
  ["checkbox", "Checkbox"],
  ["date", "Date"],
  ["select", "Select"],
  ["multi-select", "Multi-select"],
  ["url", "URL"],
  ["attachment", "File"],
];

function ruleSummary(draft: DataDraft, today: Date): string {
  const parts: string[] = [];
  if (draft.required) parts.push("Required");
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
    }
    parts.push(label ? `Default: ${label}` : "Default");
  }
  return parts.join(", ");
}

function defaultValueIssue(draft: DataDraft, fieldLabel: string, today: Date): string | null {
  if (!draft.hasDefault || draft.type === "attachment") return null;
  if (
    draft.type === "number" &&
    (!draft.defaultText.trim() || !Number.isFinite(Number(draft.defaultText)))
  )
    return `Enter a number for ${fieldLabel}'s default.`;
  if (
    draft.type === "date" &&
    !parseDateInput(draft.defaultText, today, { allowRelative: false })
  ) {
    return parseDateInput(draft.defaultText, today)
      ? "Default dates are fixed. Enter a calendar date, such as 2026-12-05 or Dec 5."
      : "Enter a date, such as 2026-12-05 or Dec 5.";
  }
  return null;
}

function typedField(draft: DataDraft, today: Date): TransactionalFieldDraft {
  const field: TransactionalFieldDraft = {
    name: draft.name.trim(),
    type: draft.type,
    required: draft.required,
    unique: draft.unique,
  };
  if (draft.type === "select" || draft.type === "multi-select")
    field.options = parseOptionsText(draft.options);
  if (draft.hasDefault && draft.type !== "attachment") {
    let value: AppBackendJson = draft.defaultText;
    if (draft.type === "number") value = Number(draft.defaultText);
    if (draft.type === "checkbox") value = draft.defaultText === "true";
    if (draft.type === "multi-select") value = parseOptionsText(draft.defaultText);
    if (draft.type === "date") {
      const parsed = parseDateInput(draft.defaultText, today, { allowRelative: false });
      value = parsed ? formatIsoDate(parsed) : draft.defaultText.trim();
    }
    field.default = value;
  }
  return field;
}

function routeDatasetContractError(cause: unknown, drafts: readonly DataDraft[]): DialogError {
  const raw = cause instanceof Error ? cause.message : "";
  if (/dataset\.(?:name|schemaPath|operationsPath)\b/u.test(raw)) {
    const message = /128-byte/u.test(raw)
      ? "Shorten the Collection name to 128 bytes or less."
      : /1024-byte/u.test(raw)
        ? "Shorten the Collection path to 1024 bytes or less."
        : /control characters/u.test(raw)
          ? "Remove control characters from the Collection name."
          : "Use a folder inside this workspace, with no leading /, //, .., or .dohc.";
    return { scope: "name", message };
  }
  const match = /tables\[0\]\.fields\[(\d+)\]\.(name|options|default)\b/u.exec(raw);
  const draft = match ? drafts[Number(match[1]) - 1] : undefined;
  if (match && draft) {
    const target = match[2] as "name" | "options" | "default";
    const label = draft.name.trim() || "this field";
    const message =
      target === "name"
        ? /128-byte/u.test(raw)
          ? "Shorten the field name to 128 bytes or less."
          : "Remove control characters from the field name."
        : target === "options"
          ? /control characters/u.test(raw)
            ? "Remove control characters from the options."
            : "Use up to 100 options, each 200 bytes or less."
          : draft.type === "select"
            ? `Choose one of ${label}'s options.`
            : draft.type === "multi-select"
              ? "Use only options listed above."
              : draft.type === "url"
                ? "Enter an http:// or https:// URL."
                : "Enter a valid default value for this field.";
    return { scope: "field", rowId: draft.id, target, message };
  }
  return {
    scope: "form",
    message: "dohc could not validate this Collection. Check the name and fields.",
  };
}

function DataFieldDraftRow({
  idPrefix,
  draft,
  index,
  today,
  disabled,
  error,
  onChange,
  onClearError,
  onControlRef,
}: {
  idPrefix: string;
  draft: DataDraft;
  index: number;
  today: Date;
  disabled: boolean;
  error?: { target: FieldErrorTarget; message: string };
  onChange: (patch: Partial<DataDraft>) => void;
  onClearError: () => void;
  onControlRef: (target: FieldErrorTarget, element: HTMLElement | null) => void;
}) {
  const fieldLabel = draft.name.trim() || `field ${index + 1}`;
  const rulesId = `${idPrefix}-rules`;
  const summaryId = `${idPrefix}-rules-summary`;
  const summary = ruleSummary(draft, today);
  const selectOptions = draft.type === "select" ? parseOptionsText(draft.options) : [];
  const selectedDefault = selectOptions.includes(draft.defaultText) ? draft.defaultText : "";
  const parsedDateDefault =
    draft.type === "date" && draft.hasDefault
      ? parseDateInput(draft.defaultText, today, { allowRelative: false })
      : null;
  const errorFor = (target: FieldErrorTarget) => (error?.target === target ? error.message : null);
  const nameError = errorFor("name");
  const optionsError = errorFor("options");
  const defaultError = errorFor("default");

  return (
    <div className="flex flex-col gap-2">
      <div className="flex gap-2">
        <input
          ref={(element) => onControlRef("name", element)}
          aria-label="Field name"
          placeholder="Field name"
          disabled={disabled}
          aria-invalid={nameError ? true : undefined}
          aria-describedby={nameError ? `${idPrefix}-name-error` : undefined}
          className={`${inputClass} min-w-0 flex-1`}
          value={draft.name}
          onChange={(event) => {
            onChange({ name: event.target.value });
            if (nameError) onClearError();
          }}
        />
        <select
          aria-label="Field type"
          disabled={disabled}
          className={`${selectClass.replace("w-full", "w-32")} shrink-0`}
          value={draft.type}
          onChange={(event) => {
            onChange({
              type: event.target.value as DataDraft["type"],
              unique: false,
              hasDefault: false,
              defaultText: "",
            });
            if (optionsError || defaultError) onClearError();
          }}
        >
          {dataTypes.map(([type, label]) => (
            <option key={type} value={type}>
              {label}
            </option>
          ))}
        </select>
      </div>
      {nameError ? <FieldError id={`${idPrefix}-name-error`}>{nameError}</FieldError> : null}
      {draft.type === "select" || draft.type === "multi-select" ? (
        <div className="flex flex-col gap-1">
          <input
            ref={(element) => onControlRef("options", element)}
            aria-label="Options"
            placeholder="Todo, Doing, Done"
            className={inputClass}
            disabled={disabled}
            aria-invalid={optionsError ? true : undefined}
            aria-describedby={optionsError ? `${idPrefix}-options-error` : undefined}
            value={draft.options}
            onChange={(event) => {
              onChange({ options: event.target.value });
              if (optionsError || defaultError) onClearError();
            }}
          />
          {optionsError ? (
            <FieldError id={`${idPrefix}-options-error`}>{optionsError}</FieldError>
          ) : null}
        </div>
      ) : null}
      <button
        type="button"
        aria-expanded={draft.rulesOpen}
        aria-controls={rulesId}
        aria-label={`Rules for ${fieldLabel}`}
        aria-describedby={summary ? summaryId : undefined}
        disabled={disabled}
        onClick={() => onChange({ rulesOpen: !draft.rulesOpen })}
        className="inline-flex h-6 max-w-full items-center gap-1 self-start rounded-md px-1 text-[12px] text-muted transition-colors duration-75 hover:bg-hover hover:text-ink disabled:text-subtle"
      >
        {draft.rulesOpen ? (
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
      {draft.rulesOpen ? (
        <div id={rulesId} className="flex flex-col gap-2 pl-4">
          <div className="flex flex-wrap gap-3 text-[12px] text-muted">
            <label className="flex items-center gap-1">
              <input
                aria-label={`Require ${fieldLabel}`}
                type="checkbox"
                disabled={disabled}
                checked={draft.required}
                onChange={(event) => onChange({ required: event.target.checked })}
              />
              Required
            </label>
            {draft.type !== "attachment" && draft.type !== "multi-select" ? (
              <label className="flex items-center gap-1">
                <input
                  aria-label={`Unique ${fieldLabel}`}
                  type="checkbox"
                  disabled={disabled}
                  checked={draft.unique}
                  onChange={(event) => onChange({ unique: event.target.checked })}
                />
                Unique
              </label>
            ) : null}
            {draft.type !== "attachment" ? (
              <label className="flex items-center gap-1">
                <input
                  aria-label={`Default for ${fieldLabel}`}
                  type="checkbox"
                  disabled={disabled}
                  checked={draft.hasDefault}
                  onChange={(event) => {
                    onChange({ hasDefault: event.target.checked });
                    if (defaultError) onClearError();
                  }}
                />
                Default value
              </label>
            ) : null}
          </div>
          {draft.hasDefault && draft.type !== "attachment" ? (
            <div className="flex flex-col gap-1">
              {draft.type === "checkbox" || draft.type === "select" ? (
                <select
                  ref={(element) => onControlRef("default", element)}
                  aria-label={`Default ${draft.name}`}
                  aria-invalid={defaultError ? true : undefined}
                  aria-describedby={defaultError ? `${idPrefix}-default-error` : undefined}
                  className={selectClass}
                  disabled={disabled}
                  value={draft.type === "checkbox" ? draft.defaultText || "false" : selectedDefault}
                  onChange={(event) => {
                    onChange({ defaultText: event.target.value });
                    if (defaultError) onClearError();
                  }}
                >
                  {draft.type === "checkbox" ? (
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
                  ref={(element) => onControlRef("default", element)}
                  aria-label={`Default ${draft.name}`}
                  aria-invalid={defaultError ? true : undefined}
                  aria-describedby={defaultError ? `${idPrefix}-default-error` : undefined}
                  type={draft.type === "number" ? "number" : "text"}
                  step={draft.type === "number" ? "any" : undefined}
                  placeholder={
                    draft.type === "date"
                      ? "2026-12-05 or Dec 5"
                      : draft.type === "url"
                        ? "https://example.com"
                        : undefined
                  }
                  className={inputClass}
                  disabled={disabled}
                  value={draft.defaultText}
                  onChange={(event) => {
                    onChange({ defaultText: event.target.value });
                    if (defaultError) onClearError();
                  }}
                />
              )}
              {defaultError ? (
                <FieldError id={`${idPrefix}-default-error`}>{defaultError}</FieldError>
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
  );
}

export interface NewCollectionDialogProps {
  workspaceId: string;
  initialFolder?: string;
  // A share view makes document Collections only: a data Collection lives in
  // the owner's workspace engine, which a share view cannot create in.
  documentsOnly?: boolean;
  forForm?: boolean;
  onClose(): void;
  onCreated(collection: CollectionRef, datasetId?: string): void;
  onError(fallback: string, error: unknown, retry: (() => void) | null): void;
}

export function NewCollectionDialog(props: NewCollectionDialogProps) {
  return <ScopedNewCollectionDialog key={props.workspaceId} {...props} />;
}

function ScopedNewCollectionDialog(props: NewCollectionDialogProps) {
  const [today] = useState(() => new Date());
  const [name, setName] = useState(props.initialFolder ? `${props.initialFolder}/` : "");
  const [kind, setKind] = useState<"transactional" | "document">(
    props.documentsOnly ? "document" : "transactional",
  );
  const [drafts, setDrafts] = useState<DataDraft[]>(() => [
    { ...newDataDraft("Name"), required: !!props.forForm },
  ]);
  const [documentDrafts, setDocumentDrafts] = useState<DocumentDraftRow[]>(() => [
    newDocumentDraft("Name"),
  ]);
  const [relationTargets, setRelationTargets] = useState<string[]>([]);
  const [error, setError] = useState<DialogError | null>(null);
  const [pending, setPending] = useState(false);
  const id = useId();
  const controls = useRef<Record<string, HTMLElement | null>>({});
  const alive = useRef(true);
  const creating = useRef(false);

  const setControlRef = (key: string, element: HTMLElement | null) => {
    controls.current[key] = element;
  };

  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    controls.current["collection-name"]?.focus();
  }, []);
  useEffect(() => {
    if (!error || error.scope === "form") return;
    const key = error.scope === "name" ? "collection-name" : `${error.rowId}:${error.target}`;
    controls.current[key]?.focus();
  }, [error]);
  useEffect(() => {
    if (kind !== "document") return;
    let stale = false;
    void bridge()
      .listCollections({ workspaceId: props.workspaceId })
      .then((result) => {
        if (!stale) setRelationTargets(result.collections.map((entry) => entry.path));
      })
      .catch(() => undefined);
    return () => {
      stale = true;
    };
  }, [kind, props.workspaceId]);

  function failValidation(next: DialogError) {
    if (next.scope === "field" && next.target === "default") {
      setDrafts((current) =>
        current.map((entry) => (entry.id === next.rowId ? { ...entry, rulesOpen: true } : entry)),
      );
    }
    setError(next);
  }

  async function create(
    captured?: { definition: DatasetDefinition } | { folder: string; schema: CollectionSchema },
  ): Promise<void> {
    if (!alive.current || creating.current) return;
    let plan = captured;
    if (!plan) {
      const folder = name.trim().replace(/\/+$/, "");
      const platform = window.dohcDesktop?.platform ?? "";
      if (!folder) return failValidation({ scope: "name", message: "Give the Collection a name." });
      const artifacts =
        kind === "document"
          ? [`${folder}/${COLLECTION_SCHEMA_FILENAME}`]
          : [`${folder}/schema.sql`, `${folder}/operations.js`];
      let pathError = workspaceDestinationError(folder, platform);
      for (const artifact of artifacts) {
        if (pathError) break;
        pathError = workspaceDestinationError(artifact, platform);
      }
      if (!pathError) {
        const checked = validateUserWritePath(artifacts[0]!);
        if (!checked.ok || (kind === "transactional" && checked.normalized !== artifacts[0])) {
          pathError = "Use a folder inside this workspace, with no leading /, //, .., or .dohc.";
        }
      }
      if (pathError) return failValidation({ scope: "name", message: pathError });

      const names: string[] = [];
      if (kind === "document") {
        for (const row of documentDrafts) {
          const issue = fieldDraftIssue(row.draft, names);
          if (issue) {
            return failValidation({
              scope: "field",
              rowId: row.id,
              target: issue.target,
              message: issue.message,
            });
          }
          names.push(row.draft.name.trim());
        }
        plan = {
          folder,
          schema: {
            name: folder.split("/").at(-1)!,
            description: null,
            fields: documentDrafts.map((row) => draftToField(row.draft)),
            views: [],
          },
        };
      } else {
        for (const draft of drafts) {
          const issue = fieldDraftIssue(
            {
              ...emptyFieldDraft(),
              name: draft.name,
              type: draft.type === "attachment" ? "text" : draft.type,
              optionsText: draft.options,
            },
            names,
          );
          if (issue) {
            return failValidation({
              scope: "field",
              rowId: draft.id,
              target: issue.target,
              message: issue.message,
            });
          }
          if (draft.name.trim() === "Record ID") {
            return failValidation({
              scope: "field",
              rowId: draft.id,
              target: "name",
              message: 'The name "Record ID" is reserved. Choose another name.',
            });
          }
          const defaultIssue = defaultValueIssue(draft, draft.name.trim() || "this field", today);
          if (defaultIssue) {
            return failValidation({
              scope: "field",
              rowId: draft.id,
              target: "default",
              message: defaultIssue,
            });
          }
          names.push(draft.name.trim());
        }
        const definition = datasetDefinitionFromDrafts({
          name: folder.split("/").at(-1)!,
          schemaPath: `${folder}/schema.sql`,
          operationsPath: `${folder}/operations.js`,
          fields: drafts.map((draft) => typedField(draft, today)),
        });
        try {
          parseDatasetDefinition(definition);
        } catch (cause) {
          return failValidation(routeDatasetContractError(cause, drafts));
        }
        plan = { definition };
      }
    }
    const retryPlan = plan;
    creating.current = true;
    setPending(true);
    setError(null);
    try {
      if ("definition" in plan) {
        const result = await bridge().dataset({
          action: "create",
          workspaceId: props.workspaceId,
          definition: plan.definition,
        });
        if (!alive.current) return;
        if (result.kind !== "approved" || result.revision.datasetId !== plan.definition.datasetId)
          throw new Error("dohc created a different Collection than requested.");
        const base = datasetBaseFolder(result.revision.definition);
        props.onCreated(
          {
            kind: "transactional",
            datasetPath: base === "." ? "dataset.json" : `${base}/dataset.json`,
            tableId: plan.definition.tables[0]!.tableId,
          },
          result.revision.datasetId,
        );
      } else {
        const result = await bridge().createWorkspaceFile({
          workspaceId: props.workspaceId,
          relativePath: `${plan.folder}/${COLLECTION_SCHEMA_FILENAME}`,
          initialText: serializeCollectionSchema(plan.schema),
        });
        if (!alive.current) return;
        props.onCreated({
          kind: "document",
          path: result.path.slice(0, -(COLLECTION_SCHEMA_FILENAME.length + 1)),
        });
      }
    } catch (cause) {
      if (alive.current)
        props.onError("dohc could not create this Collection.", cause, () => {
          if (alive.current) void create(retryPlan);
        });
    } finally {
      if (alive.current) {
        creating.current = false;
        setPending(false);
      }
    }
  }

  const changeDraft = (rowId: string, patch: Partial<DataDraft>) => {
    if (error?.scope === "form") setError(null);
    setDrafts((current) =>
      current.map((entry) => (entry.id === rowId ? { ...entry, ...patch } : entry)),
    );
  };

  const removeRow = (rowId: string) => {
    if (error?.scope === "form" || (error?.scope === "field" && error.rowId === rowId)) {
      setError(null);
    }
    if (kind === "document") {
      setDocumentDrafts((current) => current.filter((entry) => entry.id !== rowId));
    } else {
      setDrafts((current) => current.filter((entry) => entry.id !== rowId));
    }
  };

  const nameError = error?.scope === "name" ? error.message : null;
  const nameErrorId = `${id}-name-error`;
  const heading = props.forForm ? "New list for your form" : "New Collection";

  return (
    <Overlay onClose={pending ? undefined : props.onClose} panelProps={dialogPanel(heading)}>
      <div
        data-testid="new-collection-dialog"
        className="dohc-elevated dohc-pop-in flex max-h-[85vh] w-[960px] max-w-[92vw] flex-col overflow-hidden rounded-xl border border-line bg-panel"
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-line px-6 py-4">
          <h2 className="m-0 flex-1 text-base font-semibold text-ink">{heading}</h2>
          <IconButton aria-label="Close" title="Close" disabled={pending} onClick={props.onClose}>
            <X size={14} strokeWidth={1.9} aria-hidden />
          </IconButton>
        </div>
        <div className="min-h-0 overflow-y-auto min-[900px]:grid min-[900px]:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] min-[900px]:overflow-hidden">
          <div className="flex min-w-0 flex-col gap-4 p-6 min-[900px]:overflow-y-auto">
            {props.forForm ? (
              <p className="m-0 text-[13px] text-muted">
                Each response adds a row to this list. Add a field for each question, then choose
                which ones to show on the form.
              </p>
            ) : props.documentsOnly ? null : (
              <fieldset disabled={pending} className="m-0 grid grid-cols-2 gap-3 border-0 p-0">
                <legend className="sr-only">Collection kind</legend>
                {COLLECTION_KINDS.map((option) => {
                  const labelId = `${id}-kind-${option.value}-label`;
                  const descId = `${id}-kind-${option.value}-desc`;
                  return (
                    <label
                      key={option.value}
                      className={`flex cursor-pointer flex-col gap-2 rounded-lg border p-3 transition-colors duration-75 ${kind === option.value ? "border-accent bg-bg" : "border-line hover:bg-hover"}`}
                    >
                      <CollectionKindShape documents={option.value === "document"} />
                      <span className="flex items-start gap-2">
                        <input
                          type="radio"
                          name="collection-kind"
                          className="mt-1"
                          checked={kind === option.value}
                          aria-labelledby={labelId}
                          aria-describedby={descId}
                          onChange={() => {
                            setKind(option.value);
                            setError(null);
                          }}
                        />
                        <span className="flex flex-col gap-1">
                          <span id={labelId} className="text-[13px] font-medium text-ink">
                            {option.label}
                          </span>
                          <span id={descId} className="text-[12px] leading-4 text-muted">
                            {option.description}
                          </span>
                        </span>
                      </span>
                    </label>
                  );
                })}
              </fieldset>
            )}
            <div className="flex flex-col gap-1">
              <label htmlFor={`${id}-name`} className="text-[12px] text-muted">
                Collection name
              </label>
              <input
                ref={(element) => setControlRef("collection-name", element)}
                id={`${id}-name`}
                aria-label="Collection name"
                aria-invalid={nameError ? true : undefined}
                aria-describedby={nameError ? nameErrorId : undefined}
                placeholder={props.forForm ? "Bake sale sign-ups" : "Trip itinerary"}
                value={name}
                disabled={pending}
                className={inputClass}
                onChange={(event) => {
                  setName(event.target.value);
                  if (nameError || error?.scope === "form") setError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !isComposingKey(event)) void create();
                }}
              />
              {nameError ? <FieldError id={nameErrorId}>{nameError}</FieldError> : null}
            </div>
            <SectionLabel>Fields</SectionLabel>
            {kind === "document"
              ? documentDrafts.map((row) => (
                  <div key={row.id} className="flex items-start gap-2 border-b border-line pb-4">
                    <span className="pt-2">
                      <FieldTypeIcon type={row.draft.type} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <FieldDraftRow
                        draft={row.draft}
                        disabled={pending}
                        relationTargets={relationTargets}
                        idPrefix={`${id}-${row.id}`}
                        errors={
                          error?.scope === "field" &&
                          error.rowId === row.id &&
                          error.target !== "default"
                            ? { [error.target]: error.message }
                            : undefined
                        }
                        onControlRef={(target, element) =>
                          setControlRef(`${row.id}:${target}`, element)
                        }
                        onChange={(next) => {
                          setDocumentDrafts((current) =>
                            current.map((item) =>
                              item.id === row.id ? { ...item, draft: next } : item,
                            ),
                          );
                          if (
                            error?.scope === "form" ||
                            (error?.scope === "field" && error.rowId === row.id)
                          ) {
                            setError(null);
                          }
                        }}
                      />
                    </div>
                    <IconButton
                      aria-label="Remove field"
                      title="Remove field"
                      disabled={pending || documentDrafts.length === 1}
                      onClick={() => removeRow(row.id)}
                    >
                      <X size={14} strokeWidth={1.9} />
                    </IconButton>
                  </div>
                ))
              : drafts.map((draft, index) => (
                  <div key={draft.id} className="flex items-start gap-2 border-b border-line pb-4">
                    <span className="pt-2">
                      <FieldTypeIcon type={draft.type} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <DataFieldDraftRow
                        idPrefix={`${id}-${draft.id}`}
                        draft={draft}
                        index={index}
                        today={today}
                        disabled={pending}
                        error={
                          error?.scope === "field" && error.rowId === draft.id
                            ? { target: error.target, message: error.message }
                            : undefined
                        }
                        onChange={(patch) => changeDraft(draft.id, patch)}
                        onClearError={() => setError(null)}
                        onControlRef={(target, element) =>
                          setControlRef(`${draft.id}:${target}`, element)
                        }
                      />
                    </div>
                    <IconButton
                      aria-label="Remove field"
                      title="Remove field"
                      disabled={pending || drafts.length === 1}
                      onClick={() => removeRow(draft.id)}
                    >
                      <X size={14} strokeWidth={1.9} />
                    </IconButton>
                  </div>
                ))}
            <SecondaryButton
              className="flex items-center gap-2 self-start"
              disabled={
                pending || (kind === "document" ? documentDrafts.length : drafts.length) >= 127
              }
              onClick={() =>
                kind === "document"
                  ? setDocumentDrafts((current) => [...current, newDocumentDraft()])
                  : setDrafts((current) => [...current, newDataDraft()])
              }
            >
              <Plus size={14} strokeWidth={1.9} aria-hidden="true" />
              Add field
            </SecondaryButton>
          </div>
          <CollectionCreationPreview
            name={name}
            fields={kind === "document" ? documentDrafts.map((row) => row.draft) : drafts}
            documents={kind === "document"}
          />
        </div>
        <div className="flex shrink-0 flex-col gap-3 border-t border-line px-6 py-4">
          {error?.scope === "form" ? (
            <FieldError id="new-collection-error">{error.message}</FieldError>
          ) : null}
          <div className="flex justify-end gap-2">
            <SecondaryButton disabled={pending} onClick={props.onClose}>
              Cancel
            </SecondaryButton>
            <PrimaryButton
              data-testid="new-collection-create"
              disabled={pending}
              onClick={() => void create()}
            >
              {pending
                ? "Creating…"
                : props.forForm
                  ? "Create list and continue"
                  : "Create Collection"}
            </PrimaryButton>
          </div>
        </div>
      </div>
    </Overlay>
  );
}
