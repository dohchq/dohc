import { useCallback, useId, useState } from "react";
import { Funnel, X } from "lucide-react";
import type { TableColumnMenu } from "@dohc/collection-views";
import type { FieldDefinition } from "@dohc/workspace-contracts";
import type { CollectionTableView } from "../collectionTableViews";
import { inputProblem, type TransactionalField } from "../transactionalCollectionModel";
import { FieldError, IconButton, PrimaryButton } from "../ui/controls";
import { Popover } from "./CollectionFrame";
import { FieldMenu } from "./FieldMenu";
import { inputClass, selectClass } from "./FieldForm";

type Filter = CollectionTableView["filters"][number];
type Field = Pick<TransactionalField, "type" | "name" | "options" | "fieldId" | "required">;

export function filterFields(fields: readonly (FieldDefinition | TransactionalField)[]): Field[] {
  return fields.flatMap((field): Field[] => {
    const { type, name } = field;
    if (
      type !== "text" &&
      type !== "url" &&
      type !== "date" &&
      type !== "number" &&
      type !== "select" &&
      type !== "checkbox"
    )
      return [];
    return [
      {
        fieldId: "fieldId" in field ? field.fieldId : name,
        required: "fieldId" in field ? field.required : true,
        name,
        type,
        options: "options" in field ? field.options : undefined,
      },
    ];
  });
}

export function FilterValue({
  field,
  value,
  disabled,
  onChange,
  focus = false,
  errorId,
}: {
  field?: Pick<TransactionalField, "type" | "options" | "required">;
  focus?: boolean;
  errorId?: string;
  value: CollectionTableView["filters"][number]["value"];
  disabled: boolean;
  onChange(value: CollectionTableView["filters"][number]["value"]): void;
}) {
  const allowEmpty = !field?.required;
  if (field?.type === "checkbox" || field?.type === "select")
    return (
      <select
        aria-label="Filter value"
        aria-invalid={errorId ? true : undefined}
        aria-describedby={errorId}
        autoFocus={focus}
        className={selectClass}
        disabled={disabled}
        value={value === null ? "" : String(value)}
        onChange={(event) =>
          onChange(
            event.target.value === ""
              ? null
              : field.type === "checkbox"
                ? event.target.value === "true"
                : event.target.value,
          )
        }
      >
        <option value="" disabled={!allowEmpty}>
          {allowEmpty ? "Empty" : "Choose a value"}
        </option>
        {field.type === "checkbox" ? (
          <>
            <option value="true">Yes</option>
            <option value="false">No</option>
          </>
        ) : (
          field.options?.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))
        )}
      </select>
    );
  return (
    <input
      aria-label="Filter value"
      aria-invalid={errorId ? true : undefined}
      aria-describedby={errorId}
      autoFocus={focus}
      maxLength={4096}
      step={field?.type === "number" ? "any" : undefined}
      className={inputClass}
      disabled={disabled}
      type={field?.type === "number" ? "number" : field?.type === "date" ? "date" : "text"}
      placeholder={allowEmpty ? "Empty" : "Enter a value"}
      value={
        value === null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value)
      }
      onChange={(event) =>
        onChange(
          event.target.value === ""
            ? null
            : field?.type === "number"
              ? Number(event.target.value)
              : event.target.value,
        )
      }
    />
  );
}

type Target = { key: string; id: string; index?: number; anchor: { current: HTMLElement } };
export function useColumnTools(key: string, fields: Field[], disabled: boolean) {
  const [target, setTarget] = useState<Target | null>(null);
  const current =
    target?.key === key && fields.some((f) => f.fieldId === target.id) ? target : null;
  if (target && !current) setTarget(null);
  const open = useCallback(
    (id: string, current: Element | null = document.activeElement, index?: number) => {
      if (current instanceof HTMLElement)
        setTarget((previous) =>
          previous?.anchor.current === current ? null : { key, id, index, anchor: { current } },
        );
    },
    [key],
  );
  const menu = useCallback(
    (column: TableColumnMenu) => {
      const canFilter = !disabled && fields.some((f) => f.fieldId === column.field.name);
      return (
        <FieldMenu column={column} filter={canFilter ? () => open(column.field.name) : undefined} />
      );
    },
    [disabled, fields, open],
  );
  return {
    menu,
    open,
    actions: fields.length
      ? [
          {
            id: "filter",
            label: "Filter",
            icon: <Funnel size={14} strokeWidth={1.9} aria-hidden />,
            disabled,
            onClick: (opener: HTMLElement) => open(fields[0]!.fieldId, opener),
          },
        ]
      : [],
    editor: current ? { target: current, fields, disabled, close: () => setTarget(null) } : null,
  };
}

export function QuickFilter({
  target,
  fields,
  disabled,
  filters,
  documents,
  close,
  apply,
}: {
  target: Target;
  fields: Field[];
  disabled: boolean;
  filters: readonly (Filter & { operator?: "equals" | "contains" })[];
  documents?: boolean;
  close: () => void;
  apply: (filter: Filter, operator: "equals" | "contains", index: number) => void;
}) {
  function initial(id: string) {
    const field = fields.find((f) => f.fieldId === id)!;
    const existing =
      target.index === undefined
        ? filters.find((f) => f.fieldId === id)
        : id === target.id
          ? filters[target.index]
          : undefined;
    return {
      id,
      value: existing?.value ?? null,
      contains: existing ? existing.operator === "contains" : field.type === "text",
    };
  }
  const issueId = useId();
  const [draft, setDraft] = useState(() => initial(target.id));
  const field = fields.find((f) => f.fieldId === draft.id);
  if (!field) return null;
  const text = documents && (field.type === "text" || field.type === "url");
  const { value } = draft;
  const index = target.index ?? filters.findIndex((f) => f.fieldId === draft.id);
  const editing = index >= 0;
  const issue =
    !documents && !editing && filters.length >= 20
      ? "All 20 filters are in use. Remove one to add another."
      : value !== null && (!documents || field.type === "number")
        ? inputProblem({ ...field, unique: false }, value)
        : null;
  const blocked = disabled || !!issue || (field.required && value === null);
  return (
    <Popover anchor={target.anchor} label="Filter records" held={false} onClose={close}>
      <form
        className="flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (blocked) return;
          apply(
            { fieldId: draft.id, value },
            text && draft.contains ? "contains" : "equals",
            index,
          );
          close();
        }}
      >
        <header className="flex items-center justify-between">
          <h3 className="m-0 text-[13px] font-semibold text-ink">Filter records</h3>
          <IconButton type="button" title="Close filter" aria-label="Close filter" onClick={close}>
            <X size={14} aria-hidden />
          </IconButton>
        </header>
        <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-2 text-[12px] text-muted">
          <span>Field</span>
          <select
            aria-label="Filter field"
            className={selectClass}
            value={draft.id}
            onChange={(event) => setDraft(initial(event.target.value))}
          >
            {fields.map((f) => (
              <option value={f.fieldId} key={f.fieldId}>
                {f.name}
              </option>
            ))}
          </select>
          {text && (
            <>
              <span>Match</span>
              <select
                aria-label="Match"
                className={selectClass}
                value={draft.contains ? "contains" : "equals"}
                onChange={(event) =>
                  setDraft({ ...draft, contains: event.target.value === "contains" })
                }
              >
                <option value="contains">contains</option>
                <option value="equals">is exactly</option>
              </select>
            </>
          )}
          <span>{text ? "Value" : "Equals"}</span>
          <FilterValue
            errorId={issue ? issueId : undefined}
            key={draft.id}
            field={field}
            disabled={disabled}
            focus
            value={value}
            onChange={(value) => setDraft({ ...draft, value })}
          />
        </div>
        {text && (
          <span className="text-[12px] text-muted">
            Uppercase and lowercase letters must match.
          </span>
        )}
        {issue && <FieldError id={issueId}>{issue}</FieldError>}
        <div className="flex justify-end pt-1">
          <PrimaryButton type="submit" disabled={blocked}>
            {documents && filters.length && !editing ? "Replace filter" : "Apply filter"}
          </PrimaryButton>
        </div>
      </form>
    </Popover>
  );
}
