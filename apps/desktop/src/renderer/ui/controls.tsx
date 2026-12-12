import { forwardRef } from "react";
import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from "react";
import { CircleAlert, TriangleAlert, type LucideIcon } from "lucide-react";
import { DohcMark } from "@dohc/brand";

// The dohc control primitives — the canonical implementations of the recipes
// in the dohc-interface skill. Surfaces compose these instead of re-typing
// class strings so the language cannot drift file by file. Styling changes
// happen here (or in the spec) — never inline at a call site.

type NativeButtonProps = ButtonHTMLAttributes<HTMLButtonElement>;

function cx(...parts: Array<string | false | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

// A disabled button keeps its shape and drops its color: a primary or danger
// confirm takes the line fill, and the label turns subtle, with no hover. An
// icon button is subtle at rest, so it fades instead.
export const PRESS = "duration-(--dohc-duration-quick) active:duration-0";
export const ROW_PRESS = `not-disabled:not-aria-disabled:active:bg-selected ${PRESS}`;
const FILL_PRESS = `transition-[opacity,background-color] enabled:not-aria-disabled:hover:opacity-90 enabled:not-aria-disabled:active:opacity-100 ${PRESS}`;
const primaryButtonClass = `h-fit min-h-8 rounded-lg py-1 bg-accent px-3 text-[13px] font-medium text-bg ${FILL_PRESS} enabled:not-aria-disabled:active:bg-accent-press disabled:cursor-not-allowed disabled:bg-line disabled:text-subtle`;
const secondaryButtonClass = `h-fit min-h-8 rounded-lg py-1 border border-line bg-transparent px-3 text-[13px] font-medium text-muted transition-colors ${PRESS} enabled:hover:border-ink/30 enabled:hover:bg-hover enabled:hover:text-ink enabled:not-aria-disabled:active:bg-selected enabled:not-aria-disabled:active:text-ink disabled:text-subtle`;
const iconButtonClass = `grid size-6 place-items-center rounded-md text-subtle transition-colors ${PRESS} hover:bg-hover hover:text-ink enabled:not-aria-disabled:active:bg-selected enabled:not-aria-disabled:active:text-ink disabled:pointer-events-none disabled:opacity-40 aria-pressed:bg-selected aria-pressed:text-ink`;
const ghostButtonClass = `inline-flex h-6 items-center gap-2 whitespace-nowrap rounded-md px-2 text-[12px] text-muted transition-colors ${PRESS} enabled:hover:bg-hover enabled:hover:text-ink enabled:not-aria-disabled:active:bg-selected enabled:not-aria-disabled:active:text-ink disabled:text-subtle`;
// The ghost recipe at the default button height, for a page's toolbar beside
// a PrimaryButton. Pressed, it takes the selected fill, as an active row does.
const toolbarGhostButtonClass = `inline-flex h-8 items-center gap-2 whitespace-nowrap rounded-md px-2 text-[13px] text-muted transition-colors ${PRESS} enabled:hover:bg-hover enabled:hover:text-ink enabled:not-aria-disabled:active:bg-selected enabled:not-aria-disabled:active:text-ink disabled:text-subtle aria-pressed:bg-selected aria-pressed:text-ink`;

type ActionButtonProps = NativeButtonProps & { size?: "default" | "compact" };
type SecondaryButtonProps = NativeButtonProps & { size?: "default" | "compact" | "row" };
type DangerButtonProps = NativeButtonProps & { size?: "default" | "compact" | "row" };
const compactPrimaryButtonClass = `h-fit min-h-7 cursor-pointer py-0.5 rounded-md bg-accent px-2.5 text-[12px] font-medium text-bg ${FILL_PRESS} enabled:not-aria-disabled:active:bg-accent-press disabled:cursor-wait disabled:bg-line disabled:text-subtle`;
// The secondary recipe at a table row's height, for a control inside a
// cell. `aria-disabled` keeps a button that says why it cannot run in the
// tab order, where `disabled` would drop it.
export const rowSecondaryButtonClass = `inline-flex h-fit min-h-6 max-w-full py-0.5 items-center gap-1 rounded-md border border-line bg-transparent px-2 text-[12px] text-muted transition-colors ${PRESS} enabled:not-aria-disabled:hover:bg-hover enabled:not-aria-disabled:hover:text-ink enabled:not-aria-disabled:active:bg-selected enabled:not-aria-disabled:active:text-ink disabled:text-subtle aria-disabled:cursor-default aria-disabled:text-subtle`;
const compactSecondaryButtonClass = `h-fit min-h-7 cursor-pointer py-0.5 rounded-md border border-line px-2.5 text-[12px] text-muted transition-colors ${PRESS} enabled:hover:bg-hover enabled:hover:text-ink enabled:not-aria-disabled:active:bg-selected enabled:not-aria-disabled:active:text-ink disabled:cursor-wait disabled:text-subtle`;
// The primary recipe on the danger fill, for the confirm of an action that
// removes or revokes something. Its label clears AA at rest and on hover in
// both themes (tokens.test.ts guards the pairs). Disabled, it looks like a
// disabled primary, so it turns red only once pressing it will act.
const dangerButtonClass = `h-fit min-h-8 rounded-lg py-1 bg-danger-fill px-3 text-[13px] font-medium text-on-danger ${FILL_PRESS} enabled:not-aria-disabled:active:bg-danger-press disabled:cursor-not-allowed disabled:bg-line disabled:text-subtle`;
const compactDangerButtonClass = `h-fit min-h-7 cursor-pointer py-0.5 rounded-md bg-danger-fill px-2.5 text-[12px] font-medium text-on-danger ${FILL_PRESS} enabled:not-aria-disabled:active:bg-danger-press disabled:cursor-wait disabled:bg-line disabled:text-subtle`;
// The danger confirm at the secondary row button's height, so a row's
// confirm takes its place without the row growing.
const rowDangerButtonClass = `inline-flex h-fit min-h-6 cursor-pointer py-0.5 items-center rounded-md bg-danger-fill px-2 text-[12px] font-medium text-on-danger ${FILL_PRESS} enabled:not-aria-disabled:active:bg-danger-press disabled:cursor-wait disabled:bg-line disabled:text-subtle`;

/** Filled brand-accent CTA — at most one per surface. */
export const PrimaryButton = forwardRef<HTMLButtonElement, ActionButtonProps>(
  function PrimaryButton({ className, type, size, ...rest }, ref) {
    return (
      <button
        ref={ref}
        type={type ?? "button"}
        className={cx(
          size === "compact" ? compactPrimaryButtonClass : primaryButtonClass,
          className,
        )}
        {...rest}
      />
    );
  },
);

/** Filled danger confirm for an action that removes or revokes something.
 * Ordinary confirms keep PrimaryButton. */
export const DangerButton = forwardRef<HTMLButtonElement, DangerButtonProps>(function DangerButton(
  { className, type, size, ...rest },
  ref,
) {
  const sized =
    size === "compact"
      ? compactDangerButtonClass
      : size === "row"
        ? rowDangerButtonClass
        : dangerButtonClass;
  return <button ref={ref} type={type ?? "button"} className={cx(sized, className)} {...rest} />;
});

/** Quiet bordered action — the default button. */
export const SecondaryButton = forwardRef<HTMLButtonElement, SecondaryButtonProps>(
  function SecondaryButton({ className, type, size, ...rest }, ref) {
    const sized =
      size === "compact"
        ? compactSecondaryButtonClass
        : size === "row"
          ? rowSecondaryButtonClass
          : secondaryButtonClass;
    return <button ref={ref} type={type ?? "button"} className={cx(sized, className)} {...rest} />;
  },
);

/** Quiet action with no border and no fill until hover, such as Change beside
 * a path. An icon can lead its label. */
export const GhostButton = forwardRef<
  HTMLButtonElement,
  NativeButtonProps & { size?: "default" | "toolbar" }
>(function GhostButton({ className, type, size, ...rest }, ref) {
  const sized = size === "toolbar" ? toolbarGhostButtonClass : ghostButtonClass;
  return <button ref={ref} type={type ?? "button"} className={cx(sized, className)} {...rest} />;
});

/** Ghost icon affordance for toolbars and row actions. Pass the icon as
 * children. The size is 24px. The class names are joined, not merged, so a
 * `size-*` class overrides it only if Tailwind emits that class after
 * `size-6`: `size-7` does, `size-4` does not. Forwards its ref so
 * callers can restore focus to the trigger (e.g. a menu returning focus on
 * Escape/dismiss). */
export const IconButton = forwardRef<HTMLButtonElement, NativeButtonProps>(function IconButton(
  { className, type, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type ?? "button"}
      className={cx(iconButtonClass, className)}
      {...rest}
    />
  );
});

/**
 * The action a section header offers on the right, always visible so a new
 * user can find it. It brightens while the pointer is over its `group` header.
 */
export const SectionActionButton = forwardRef<
  HTMLButtonElement,
  NativeButtonProps & { label: string; testId?: string }
>(function SectionActionButton({ label, testId, className, ...rest }, ref) {
  return (
    <IconButton
      ref={ref}
      data-testid={testId}
      aria-label={label}
      title={label}
      className={cx("shrink-0 group-hover:text-muted focus-visible:-outline-offset-2", className)}
      {...rest}
    />
  );
});

const pillToneClass = {
  muted: "text-muted",
  success: "text-success",
  warning: "text-warning",
  danger: "text-danger",
  agent: "text-agent",
} as const;

/** Quiet count/status pill. A tone changes the TEXT color, never the fill. */
export function Pill({
  tone = "muted",
  children,
}: {
  tone?: keyof typeof pillToneClass;
  children: ReactNode;
}) {
  return (
    <span
      className={cx(
        "rounded-full border border-line bg-panel-2 px-2 py-0.5 text-[12px]",
        pillToneClass[tone],
      )}
    >
      {children}
    </span>
  );
}

/** Section label for panel groups. */
export function SectionLabel({
  as: Element = "span",
  className,
  children,
  ...rest
}: {
  as?: "span" | "p" | "div" | "header" | "h3" | "h4";
  children: ReactNode;
} & HTMLAttributes<HTMLElement>) {
  return (
    <Element {...rest} className={cx("dohc-section-label", className)}>
      {children}
    </Element>
  );
}

// The mark is larger and heavier than a 20px glyph, so its ghost is one
// step fainter: in text-subtle a glyph still reads, and in text-line it
// all but disappears.
const emptyGlyphToneClass = {
  ghost: { glyph: "text-subtle", mark: "text-line" },
  danger: { glyph: "text-danger", mark: "text-danger" },
  // A state that holds something back on purpose, such as Restricted Mode.
  warning: { glyph: "text-warning", mark: "text-warning" },
} as const;

/** Centered empty state: one muted line that says what is missing, and the
 * surface's own next action as children. A surface with nothing yet shows a
 * `picture` of what it holds once it has items. A state that exists because
 * something failed or holds back shows a glyph in its tone instead, never a
 * picture; with neither, it shows the drop-lobe mark. Every other attribute,
 * such as a pinned `data-testid` or `role`, lands on the root. */
export function EmptyState({
  picture,
  icon: Icon,
  tone = "ghost",
  title,
  children,
  ...rest
}: (
  | { picture: ReactNode; icon?: never; tone?: never }
  | { picture?: never; icon?: LucideIcon; tone?: keyof typeof emptyGlyphToneClass }
) & {
  title: ReactNode;
  children?: ReactNode;
} & Omit<HTMLAttributes<HTMLDivElement>, "title" | "className" | "children">) {
  if (picture) {
    return (
      <div {...rest} className="flex flex-1 flex-col items-center justify-center px-6 text-center">
        {/* The fade's mask gets its own layer: in the page's layer, software
            rendering drops subpixel text across the page. */}
        <span
          aria-hidden
          className="relative h-19 w-30 shrink-0 mask-b-from-58% will-change-transform"
        >
          {picture}
        </span>
        <span className="mt-3 max-w-64 text-sm leading-relaxed text-balance text-muted wrap-anywhere">
          {title}
        </span>
        {children ? (
          <div className="mt-4 flex max-w-full flex-wrap items-center justify-center gap-2">
            {children}
          </div>
        ) : null}
      </div>
    );
  }
  const toneClass = emptyGlyphToneClass[tone];
  return (
    <div
      {...rest}
      className="flex flex-1 flex-col items-center justify-center gap-4 px-6 text-center"
    >
      {Icon ? (
        <Icon size={20} strokeWidth={1.9} aria-hidden className={toneClass.glyph} />
      ) : (
        <DohcMark size={30} className={toneClass.mark} />
      )}
      <span className="max-w-sm text-sm leading-relaxed text-balance text-muted wrap-anywhere">
        {title}
      </span>
      {children}
    </div>
  );
}

/** The error under a field: what is wrong and how to fix it. Give the field
 * `aria-invalid` and point its `aria-describedby` at `id`. The icon sits on
 * the first line, so a sentence that wraps keeps it beside its start. */
export function FieldError(props: {
  id: string;
  children: ReactNode;
  className?: string;
  testId?: string;
}) {
  return (
    <p
      id={props.id}
      data-testid={props.testId}
      role="alert"
      className={cx("m-0 flex items-start gap-1 text-[12px] text-danger", props.className)}
    >
      <span aria-hidden className="flex h-lh shrink-0 items-center">
        <CircleAlert size={12} />
      </span>
      {props.children}
    </p>
  );
}

/** A list or section whose read failed. Its words are in the toast and its
 * Notices row, reported through the shell's error hook; here the mark says it
 * failed and Try again reads again. A caller that passes `children` also shows
 * that sentence beside the mark. It wraps, and Try again follows it on the same
 * line when both fit. `disabled` holds Try again while another read of the
 * same list is in flight. */
export function RetryRow(props: {
  testId: string;
  onRetry: () => void;
  disabled?: boolean;
  children?: ReactNode;
}) {
  return (
    <div
      data-testid={props.testId}
      className="flex flex-wrap items-center gap-x-2 gap-y-1 px-2 py-1"
    >
      {props.children ? (
        <p className="m-0 flex min-w-0 items-start gap-1.5 text-[12px] leading-4 text-muted">
          <TriangleAlert size={12} aria-hidden className="mt-0.5 shrink-0 text-danger" />
          <span>{props.children}</span>
        </p>
      ) : (
        <TriangleAlert size={12} aria-hidden className="shrink-0 text-danger" />
      )}
      <SecondaryButton size="compact" disabled={props.disabled} onClick={props.onRetry}>
        Try again
      </SecondaryButton>
    </div>
  );
}
