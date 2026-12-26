import { useState } from "react";
import { X } from "lucide-react";
import type {
  CollectionFieldType,
  CollectionSchema,
  FieldDefinition,
  OptionColor,
} from "@dohc/workspace-contracts";
import { OptionColorPicker } from "@dohc/collection-views/color-picker";
import { FieldTypeIcon, OptionPill, optionColor } from "@dohc/collection-views/values";
import type { AutomationButtonState } from "@dohc/automation-executor/automation-buttons";
import { dialogPanel, Overlay } from "../Overlay";
import {
  FieldError,
  IconButton,
  PrimaryButton,
  SecondaryButton,
  SectionLabel,
} from "../ui/controls";
import {
  draftToField,
  emptyFieldDraft,
  fieldDraftError,
  FieldDraftRow,
  FIELD_TYPE_LABELS,
  inputClass,
  NO_OPTIONS_PROBLEM,
  type FieldDraft,
} from "./FieldForm";
import { addField, setFieldOptions } from "./schemaAuthoring";

// Field management for an open collection: add a field, change a select
// field's options. Renaming is deliberately absent until the record-key
// rewrite ships with it (a schema-only rename orphans record data). Every
// change is one schema rewrite the host applies through the authored write
// path; `apply` resolves to a user-facing sentence on failure, null on
// success.

export type SchemaApply = (
  mutate: (schema: CollectionSchema) => CollectionSchema | null,
) => Promise<string | null>;

/**
 * The dialogs' shared rewrite machinery: one pending flag, the current
 * user-facing error, and `run`, which surfaces `problem` without applying,
 * else applies one rewrite and calls `onSuccess` only when it landed.
 */
export function useSchemaRun(apply: SchemaApply) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(
    problem: string | null,
    mutate: (schema: CollectionSchema) => CollectionSchema | null,
    onSuccess: () => void,
  ) {
    if (pending) return;
    if (problem !== null) {
      setError(problem);
      return;
    }
    setPending(true);
    setError(null);
    const failure = await apply(mutate);
    setPending(false);
    if (failure !== null) {
      setError(failure);
      return;
    }
    onSuccess();
  }
  return { pending, error, setError, run };
}

type OptionField = Extract<FieldDefinition, { type: "select" | "multi-select" }>;

// Quote only options that would lose their spelling in a comma-separated input.
function optionText(value: string) {
  return /[,"\r\n]/.test(value) || value.trim() !== value ? JSON.stringify(value) : value;
}

function editedOptions(text: string): string[] | null {
  const options = new Set<string>();
  const token = /\s*(?:("(?:[^"\\]|\\.)*")\s*|([^",\s][^,]*)?)(?=,|$)/y;
  while (token.lastIndex < text.length) {
    const match = token.exec(text);
    if (!match) return null;
    let value: string;
    try {
      value = match[1] === undefined ? (match[2] ?? "").trim() : JSON.parse(match[1]);
    } catch {
      return null;
    }
    if (value) options.add(value);
    token.lastIndex++;
  }
  return [...options];
}

export function FieldsDialog(props: {
  schema: CollectionSchema;
  relationTargets: readonly string[];
  apply: SchemaApply;
  /** What each Button field does now, by field name; null while it loads. */
  buttonStates?: ReadonlyMap<string, AutomationButtonState> | null;
  onChooseButtonAutomation?: (field: string) => void;
  /** The type a new field starts with. The dialog then opens on its name. */
  addType?: CollectionFieldType;
  onClose: () => void;
}) {
  const [editing, setEditing] = useState<OptionField | null>(null);
  const [editOptions, setEditOptions] = useState("");
  // Colors chosen while editing, by option. Saving lays them over the colors
  // in the file then, so a color someone else set meanwhile stays.
  const [editColors, setEditColors] = useState<Record<string, OptionColor>>({});
  const [draft, setDraft] = useState<FieldDraft>(emptyFieldDraft("", props.addType));
  const { pending, error, setError, run } = useSchemaRun(props.apply);

  const fieldNames = props.schema.fields.map((field) => field.name);

  function beginEdit(field: OptionField) {
    setEditing(field);
    setEditOptions(field.options.map(optionText).join(", "));
    setEditColors({});
    setError(null);
  }

  const options = editedOptions(editOptions);
  async function saveEdit(field: OptionField) {
    if (!options) return setError("Check the quotation marks around each option.");
    await run(
      options.length === 0 ? NO_OPTIONS_PROBLEM : null,
      (schema) => setFieldOptions(schema, field, options, editColors),
      () => setEditing(null),
    );
  }

  async function add() {
    await run(
      fieldDraftError(draft, fieldNames),
      (schema) => addField(schema, draftToField(draft)),
      () => setDraft(emptyFieldDraft()),
    );
  }

  return (
    <Overlay onClose={props.onClose} panelProps={dialogPanel("Fields")}>
      <div
        data-testid="collection-fields-dialog"
        className="dohc-elevated dohc-pop-in flex max-h-[85vh] w-130 max-w-[85vw] flex-col gap-3 overflow-y-auto rounded-xl border border-line bg-panel p-5"
      >
        <div className="flex items-center gap-2">
          <h2 className="m-0 flex-1 text-base font-semibold text-ink">Fields</h2>
          <IconButton aria-label="Close" title="Close" onClick={props.onClose}>
            <X size={14} aria-hidden />
          </IconButton>
        </div>
        <div className="flex flex-col gap-1">
          {props.schema.fields.length === 0 ? (
            <span className="text-sm text-muted">
              No fields in this Collection yet. Add one below.
            </span>
          ) : null}
          {props.schema.fields.map((field) =>
            editing?.name === field.name ? (
              <div
                key={field.name}
                className="flex flex-col gap-1.5 rounded-lg border border-line bg-panel-2 p-2"
              >
                {/* Read-only: renaming ships with the record-key rewrite. */}
                <input
                  type="text"
                  aria-label="Field name"
                  disabled
                  value={field.name}
                  className={inputClass}
                />
                <input
                  type="text"
                  aria-label="Options"
                  placeholder="Todo, Doing, Done"
                  disabled={pending}
                  value={editOptions}
                  onChange={(event) => setEditOptions(event.target.value)}
                  className={inputClass}
                />
                {field.type === "select" || field.type === "multi-select" ? (
                  <ul aria-label="Option colors" className="m-0 flex list-none flex-col p-0">
                    {(options ?? []).map((option) => {
                      const color = Object.hasOwn(editColors, option)
                        ? editColors[option]!
                        : optionColor(field, option);
                      return (
                        <li key={option} className="flex h-8 items-center gap-2 px-1">
                          <span className="flex min-w-0 flex-1">
                            <OptionPill
                              label={option}
                              color={color}
                              dot={field.type === "select"}
                            />
                          </span>
                          <OptionColorPicker
                            label={`Color for ${option}`}
                            value={color}
                            disabled={pending}
                            onChange={(next) =>
                              setEditColors((colors) => ({ ...colors, [option]: next }))
                            }
                          />
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
                <div className="flex justify-end gap-2">
                  <SecondaryButton disabled={pending} onClick={() => setEditing(null)}>
                    Cancel
                  </SecondaryButton>
                  <PrimaryButton disabled={pending} onClick={() => void saveEdit(editing)}>
                    Save field
                  </PrimaryButton>
                </div>
              </div>
            ) : (
              <div key={field.name} className="flex h-8 items-center gap-2 rounded-md px-2">
                <FieldTypeIcon type={field.type} />
                <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{field.name}</span>
                <span className="shrink-0 text-[12px] text-subtle">
                  {FIELD_TYPE_LABELS[field.type]}
                </span>
                {field.type === "button" &&
                props.onChooseButtonAutomation &&
                props.buttonStates?.get(field.name)?.kind === "no-automation" ? (
                  <SecondaryButton
                    aria-label={`Choose action: ${field.name}`}
                    disabled={pending}
                    onClick={() => props.onChooseButtonAutomation?.(field.name)}
                  >
                    Choose action
                  </SecondaryButton>
                ) : null}
                {field.type === "select" || field.type === "multi-select" ? (
                  <SecondaryButton
                    aria-label={`Edit field ${field.name}`}
                    disabled={pending}
                    onClick={() => beginEdit(field)}
                  >
                    Edit
                  </SecondaryButton>
                ) : null}
              </div>
            ),
          )}
        </div>
        <div className="flex flex-col gap-2 border-t border-line pt-3">
          <SectionLabel>Add field</SectionLabel>
          <FieldDraftRow
            draft={draft}
            disabled={pending}
            relationTargets={props.relationTargets}
            autoFocus={props.addType !== undefined}
            onChange={setDraft}
          />
          <SecondaryButton
            data-testid="collection-add-field"
            className="self-start"
            disabled={pending}
            onClick={() => void add()}
          >
            Add field
          </SecondaryButton>
        </div>
        {error ? <FieldError id="collection-fields-error">{error}</FieldError> : null}
      </div>
    </Overlay>
  );
}
