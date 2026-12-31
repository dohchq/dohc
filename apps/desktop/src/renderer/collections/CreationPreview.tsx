import { APP_BACKEND_INPUT_BYTES } from "@dohc/security-contract/app-backend";
import { isDatasetWebAddress } from "@dohc/security-contract/dataset";
import { ArrowLeft, Eye, ListChecks, ReceiptText } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { GhostButton, SecondaryButton } from "../ui/controls";
import { previewValues, type PreviewField } from "./formFields";
import "./creationPreview.css";

function GuestField({ field }: { field: PreviewField }) {
  const { name, fieldId, type, multiple, required, default: initial } = field;
  const input = { name: fieldId, "aria-label": `Preview ${name}` };
  const label = `${name}${required ? " *" : ""}`;
  if (type === "checkbox") {
    // The generated form accepts false even for a required boolean.
    return (
      <label className="counter-check">
        <input {...input} type="checkbox" defaultChecked={initial === true} />
        {label}
      </label>
    );
  }
  return (
    <label>
      {label}
      {type === "select" || type === "multi-select" || type === "relation" ? (
        <select
          {...input}
          multiple={multiple}
          disabled={type === "relation"}
          required={required}
          defaultValue={
            multiple ? (Array.isArray(initial) ? initial.map(String) : []) : String(initial ?? "")
          }
        >
          {!multiple && <option value="">Choose an option</option>}
          {field.options?.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      ) : type === "attachment" ? (
        <input type="file" {...input} disabled />
      ) : (
        <input
          {...input}
          type={type}
          defaultValue={String(initial ?? "")}
          required={required}
          maxLength={type === "text" || type === "url" ? 2000 : undefined}
          placeholder={type === "url" ? "https://" : undefined}
          {...(type === "number" && {
            min: Number.MIN_SAFE_INTEGER,
            max: Number.MAX_SAFE_INTEGER,
            step: "any",
          })}
          onInput={(event) => {
            const control = event.currentTarget;
            control.setCustomValidity(
              type === "url" && control.value && !isDatasetWebAddress(control.value)
                ? "Enter a web address starting with https:// or http://."
                : "",
            );
          }}
        />
      )}
    </label>
  );
}

type Sample = ReturnType<typeof previewValues>;

function answer(value: Sample[string] | undefined) {
  if (value === undefined) return "Omitted";
  if (value === null || (Array.isArray(value) && !value.length)) return "Empty";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return Array.isArray(value) ? value.join(", ") : String(value);
}

// This is a second, local form. Enter here can only inspect the sample. Nothing
// from this form (including a partly typed answer) goes to the app maker.
export function DatasetFormPreview({
  title,
  fields,
  guestOnly,
  onToggleGuest,
  pending,
}: {
  title: string;
  fields: readonly PreviewField[];
  guestOnly: boolean;
  onToggleGuest(): void;
  pending: boolean;
}) {
  const form = useRef<HTMLFormElement>(null);
  const receipt = useRef<HTMLHeadingElement>(null);
  const editing = useRef(false);
  const [trial, setTrial] = useState<{ key: string; values?: Sample; error?: string } | null>(null);
  const key = fields.map((field) => field.fieldId).join();
  // Keep answers on fields still shown, but never retain a receipt for an older selection.
  if (trial && trial.key !== key) setTrial(null);
  const sample = trial?.values;
  useLayoutEffect(() => {
    if (sample) receipt.current?.focus();
    else if (editing.current) {
      editing.current = false;
      form.current?.querySelector<HTMLElement>("input:enabled, select:enabled")?.focus();
    }
  }, [sample]);
  function editAnswers() {
    editing.current = true;
    setTrial(null);
  }
  const needsApp = fields.some((field) => field.type === "attachment" || field.type === "relation");
  return (
    <section
      aria-label="Local guest preview"
      className={`min-w-0 bg-panel-2 px-5 pb-6 ${guestOnly ? "h-full overflow-y-auto" : "min-[800px]:overflow-y-auto"}`}
    >
      <header className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 bg-panel-2 py-4 text-[13px] font-medium text-ink">
        <span className="flex items-center gap-2">
          <Eye size={16} aria-hidden />
          Local guest preview
        </span>
        <GhostButton disabled={pending || !fields.length} onClick={onToggleGuest}>
          {guestOnly ? <ArrowLeft size={14} aria-hidden /> : null}
          {guestOnly ? "Back to setup" : "Show guest only"}
        </GhostButton>
      </header>
      <div className="counter-sheet">
        <h3>{title.trim() || "Form title"}</h3>
        {!fields.length ? (
          <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed border-line px-4 py-10 text-center text-sm text-muted">
            <ListChecks size={26} strokeWidth={1.6} aria-hidden />
            Choose a field to see it here.
          </div>
        ) : (
          <form
            ref={form}
            hidden={!!sample}
            autoComplete="off"
            onInput={() => setTrial(null)}
            onSubmit={(event) => {
              event.preventDefault();
              if (needsApp || pending) return;
              const values = previewValues(fields, new FormData(event.currentTarget));
              // Default values bypass the browser's maxLength check.
              for (const field of fields) {
                const value = values[field.fieldId];
                if (typeof value === "string" && value.length > 2000) {
                  setTrial({
                    key,
                    error: `${field.name} uses ${value.length} characters. The limit is 2000 characters.`,
                  });
                  const control = event.currentTarget.elements.namedItem(field.fieldId);
                  if (control instanceof HTMLElement) control.focus();
                  return;
                }
              }
              const bytes = new TextEncoder().encode(JSON.stringify({ values })).byteLength;
              if (bytes > APP_BACKEND_INPUT_BYTES) {
                setTrial({
                  key,
                  error: `This response uses ${bytes} bytes. The limit is ${APP_BACKEND_INPUT_BYTES} bytes.`,
                });
                return;
              }
              setTrial({ key, values });
            }}
          >
            {fields.some((field) => field.required) && (
              <p className="mb-6 text-sm text-muted">Required fields are marked with *.</p>
            )}
            {fields.map((field) => (
              <GuestField key={field.fieldId} field={field} />
            ))}
            {trial?.error && (
              <p role="alert" className="mb-3 text-sm text-danger">
                {trial.error}
              </p>
            )}
            {needsApp ? (
              <p className="text-sm text-muted">
                Try files and related choices in the reviewed app. This preview can’t load them.
              </p>
            ) : (
              <button type="submit" disabled={pending}>
                Preview response
              </button>
            )}
          </form>
        )}
        {sample && (
          <div className="dohc-pop-in">
            <h4
              tabIndex={-1}
              ref={receipt}
              className="flex items-center gap-2 text-sm font-semibold text-success"
            >
              <ReceiptText size={16} aria-hidden />
              Sample response
            </h4>
            <dl className="my-5 divide-y divide-line border-y border-dashed border-line text-sm">
              {fields.map((field) => (
                <div key={field.fieldId} className="grid grid-cols-[2fr_3fr] gap-4 py-3">
                  <dt className="text-muted">{field.name}</dt>
                  <dd className="whitespace-pre-wrap text-right font-medium">
                    {answer(sample[field.fieldId])}
                  </dd>
                </div>
              ))}
            </dl>
            <div className="flex flex-wrap gap-2">
              <SecondaryButton onClick={editAnswers}>Edit answers</SecondaryButton>
              <GhostButton
                onClick={() => {
                  form.current?.reset();
                  editAnswers();
                }}
              >
                Start over
              </GhostButton>
            </div>
          </div>
        )}
      </div>
      <p className="mt-4 text-center text-[12px] text-muted">
        Nothing you type here is sent or saved.
      </p>
    </section>
  );
}
