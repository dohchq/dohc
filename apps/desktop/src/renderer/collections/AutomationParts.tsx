import { Plus, Save, type LucideIcon } from "lucide-react";
import { SecondaryButton } from "../ui/controls";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import type { ComponentProps, ReactNode } from "react";
import type { SentencePart } from "./automationSentence";

/** How a schedule's next run reads, in this computer's time. */
export const RUN_TIME: Intl.DateTimeFormatOptions = {
  weekday: "short",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
};

/** An automation's sentence: words, with formulas as code. */
export function Sentence({ parts }: { parts: readonly SentencePart[] }) {
  return (
    <>
      {parts.map((part, index) =>
        part.kind === "code" ? (
          <code key={index} className="rounded bg-panel-2 px-1 font-mono text-[11px] text-ink">
            {part.text}
          </code>
        ) : (
          <span key={index}>{part.text}</span>
        ),
      )}
    </>
  );
}

/** One status fact under an automation, with its mark. */
export function StatusLine(props: {
  tone: "muted" | "warning" | "danger";
  icon: LucideIcon;
  label: string;
  children: ReactNode;
}) {
  const color =
    props.tone === "danger"
      ? "text-danger"
      : props.tone === "warning"
        ? "text-warning"
        : "text-subtle";
  return (
    <div className="mt-1 flex items-start gap-1.5 text-[12px] leading-snug text-muted">
      <props.icon size={12} aria-label={props.label} className={`mt-0.5 shrink-0 ${color}`} />
      <div className="min-w-0 flex-1">{props.children}</div>
    </div>
  );
}

export const AUTOMATIONS_FILE = "automations.yaml";

export function ReformatDialog({ save, onClose }: { save: () => void; onClose: () => void }) {
  return (
    <ConfirmDialog
      icon={Save}
      title={`Save ${AUTOMATIONS_FILE} in dohc's layout?`}
      confirmLabel="Save"
      testId="automations-reformat"
      cancelTestId="automations-reformat-cancel"
      confirmTestId="automations-reformat-confirm"
      onCancel={onClose}
      onConfirm={() => {
        onClose();
        save();
      }}
    >
      <p>
        dohc rewrites the whole file when it saves, so you lose its comments and custom formatting.
      </p>
    </ConfirmDialog>
  );
}

export const inputClass =
  "w-full rounded-md border border-line bg-bg px-2 py-1 text-[13px] text-ink placeholder:text-subtle focus:border-ink";
export const selectClass =
  "w-full rounded-md border border-line bg-bg px-1.5 py-1 text-[13px] text-ink focus:border-ink";
export const formulaClass = `${inputClass} font-mono text-[12px]`;

/** Why a part cannot be saved yet, and the id of the text its control points to. */
export type Shown = { id: string; text: string } | null;

/** What marks a control whose part cannot be saved yet, for assistive technology. */
export const invalid = (shown: Shown) =>
  shown === null ? {} : { "aria-invalid": true, "aria-describedby": shown.id };

/**
 * Why a part cannot be saved yet, beside the part. Its control points here
 * with aria-describedby; a refused Save announces how many there are, so
 * each one does not interrupt while the person types.
 */
export function Problem({ shown }: { shown: Shown }) {
  if (shown === null) return null;
  return (
    <p id={shown.id} data-problem className="m-0 mt-1 text-[12px] leading-snug text-danger">
      {shown.text}
    </p>
  );
}

export function AddButton({
  children,
  className,
  ...props
}: ComponentProps<typeof SecondaryButton>) {
  return (
    <SecondaryButton
      size="compact"
      className={`flex items-center gap-1 ${className ?? ""}`}
      {...props}
    >
      <Plus size={12} aria-hidden />
      {children}
    </SecondaryButton>
  );
}
