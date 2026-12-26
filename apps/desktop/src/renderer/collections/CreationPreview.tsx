import { Check, ListChecks, Paperclip, Search } from "lucide-react";
import type { DatasetColumnField } from "@dohc/security-contract/dataset";
import { inputClass, selectClass } from "./FieldForm";

export function DatasetFormPreview({
  title,
  fields,
}: {
  title: string;
  fields: readonly Omit<DatasetColumnField, "sqlColumn">[];
}) {
  return (
    <section
      aria-label="Form preview"
      className="min-w-0 bg-panel-2 p-5 min-[900px]:overflow-y-auto"
    >
      <div className="mb-4 flex items-center justify-between text-[12px] text-muted">
        <span>Preview</span>
        <span className="tabular-nums">
          {fields.length} {fields.length === 1 ? "field" : "fields"}
        </span>
      </div>
      <div className="rounded-lg border border-line bg-bg p-5">
        <h3 className="m-0 mb-5 break-words text-lg font-semibold text-ink">
          {title.trim() || "Form title"}
        </h3>
        <div className="flex flex-col gap-4">
          {fields.map((field) => {
            const required = field.required && !Object.hasOwn(field, "default");
            const value = field.default;
            const choices =
              field.type === "select" || field.type === "multi-select" || field.type === "relation";
            const multiple = field.type === "multi-select" || field.relation?.many === true;
            return (
              <div key={field.fieldId} className="min-w-0">
                <div className="mb-1.5 flex items-center gap-2 text-[13px] text-ink">
                  {field.type === "checkbox" ? (
                    <span
                      aria-hidden="true"
                      className="grid size-4 shrink-0 place-items-center rounded border border-line"
                    >
                      {value === true ? <Check size={12} strokeWidth={1.9} /> : null}
                    </span>
                  ) : null}
                  <span className="break-words">
                    {field.name}
                    {required ? " *" : ""}
                  </span>
                </div>
                {field.type === "checkbox" ? null : choices ? (
                  <div>
                    <select
                      aria-label={`Preview ${field.name}`}
                      tabIndex={-1}
                      disabled
                      multiple={multiple}
                      size={multiple ? 3 : undefined}
                      className={selectClass}
                      value={
                        multiple
                          ? Array.isArray(value)
                            ? value.map(String)
                            : []
                          : typeof value === "string"
                            ? value
                            : ""
                      }
                    >
                      {!multiple ? <option value="">Choose an option</option> : null}
                      {(field.options ?? []).map((option) => (
                        <option key={option} value={option}>
                          {option}
                        </option>
                      ))}
                    </select>
                    {field.type === "relation" ? (
                      <div
                        aria-hidden="true"
                        className="mt-1.5 flex h-8 items-center gap-2 rounded-md border border-line px-2 text-muted"
                      >
                        <Search size={14} strokeWidth={1.9} />
                        <span className="text-[12px]">Search {field.name}</span>
                      </div>
                    ) : null}
                  </div>
                ) : field.type === "attachment" ? (
                  <div
                    aria-hidden="true"
                    className="flex items-center gap-2 rounded-md border border-line p-2 text-[12px] text-muted opacity-50"
                  >
                    <Paperclip size={14} strokeWidth={1.9} />
                    <span>Choose file</span>
                  </div>
                ) : (
                  <input
                    aria-label={`Preview ${field.name}`}
                    tabIndex={-1}
                    disabled
                    type={
                      field.type === "number" || field.type === "date" || field.type === "url"
                        ? field.type
                        : "text"
                    }
                    placeholder={field.type === "url" ? "https://" : undefined}
                    value={value === null || value === undefined ? "" : String(value)}
                    className={inputClass}
                  />
                )}
              </div>
            );
          })}
          {fields.length === 0 ? (
            <div className="flex items-center gap-2 py-6 text-[13px] text-muted">
              <ListChecks size={16} strokeWidth={1.9} aria-hidden="true" />
              Select fields to preview
            </div>
          ) : (
            <span
              aria-hidden="true"
              className="self-start rounded-lg bg-accent/15 px-3 py-2 text-[13px] text-muted"
            >
              Submit
            </span>
          )}
        </div>
      </div>
    </section>
  );
}
