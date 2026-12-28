import { useRef, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { Check, LoaderCircle, RotateCcw } from "lucide-react";
import { AGENT_HUES, type AgentHue } from "@dohc/workspace-contracts/agent-hues";
import { PRESS, ROW_PRESS } from "../ui/controls";

export function SettingRow(props: {
  title: string;
  description?: ReactNode;
  // Left out when the control sits in `aside`, under the title.
  children?: ReactNode;
  modified?: boolean;
  onReset?: () => void;
  testId?: string;
  aside?: ReactNode;
  lead?: ReactNode;
  detail?: ReactNode;
}) {
  // Controls wrap below the text when they don't fit beside its 15rem basis.
  // mr-4 and the row's gap-x-2 keep 24 px between the text and what follows it.
  const first = "mr-4 min-w-0 flex-[1_1_15rem]";
  const text = (
    <div className={props.lead ? "min-w-0 flex-1" : first}>
      <div className="flex items-center gap-2">
        <span className="text-[13px] font-medium text-ink">{props.title}</span>
        {props.detail}
      </div>
      {props.description ? (
        <p className="m-0 mt-1 text-[12px] text-muted">{props.description}</p>
      ) : null}
      {props.aside ? <div className="mt-2">{props.aside}</div> : null}
    </div>
  );
  return (
    <div
      data-testid={props.testId}
      className="relative flex flex-wrap items-center gap-x-2 gap-y-2 border-b border-line last:border-b-0 py-4"
    >
      {/* A changed row is marked by a bar on the card's left edge, outside
          the text, so marking it moves nothing in the row. */}
      {props.modified ? (
        <span title="Modified" className="absolute w-0.5 rounded-full bg-accent inset-y-3 -left-5">
          <span className="sr-only">Modified</span>
        </span>
      ) : null}
      {props.lead ? (
        <div className={`flex items-center gap-3 ${first}`}>
          {props.lead}
          {text}
        </div>
      ) : (
        text
      )}
      {props.modified && props.onReset ? (
        <button
          type="button"
          onClick={props.onReset}
          className={`text-muted transition-colors hover:bg-hover hover:text-ink flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[12px] ${ROW_PRESS}`}
        >
          <RotateCcw size={12} strokeWidth={2} aria-hidden />
          Reset
        </button>
      ) : null}
      {props.children ? (
        <div className="flex max-w-full shrink-0 flex-wrap gap-2 items-center">
          {props.children}
        </div>
      ) : null}
    </div>
  );
}

/** A named group of settings: its heading over a card of rows. A page with one group leaves out the heading. */
export function SettingsSection(props: { title?: string; children: ReactNode }) {
  return (
    <section aria-label={props.title} className="mt-7 first:mt-0">
      {props.title ? (
        <h4 className="m-0 mb-2.5 text-[15px] font-semibold tracking-tight text-ink">
          {props.title}
        </h4>
      ) : null}
      <div className="rounded-xl border border-line bg-panel px-5 group-data-[active-section]/settings:bg-bg">
        {props.children}
      </div>
    </section>
  );
}

export function SwitchControl(props: {
  label: string;
  // An element whose words name the switch. Its name then wins over `label`
  // while that element exists.
  labelledBy?: string;
  tooltip?: string;
  // What a screen reader says after the name, in place of the tooltip, so a
  // tooltip that repeats the name is not read twice.
  description?: string;
  describedBy?: string | undefined;
  checked: boolean;
  disabled?: boolean;
  // The change it asked for is still running. A caller that can be busy
  // passes false while idle, so the spinner's place is kept.
  busy?: boolean;
  onChange: (checked: boolean) => void;
  ref?: Ref<HTMLButtonElement>;
}) {
  // While busy, a spinner sits left of the switch. A switch that can be busy
  // keeps the spinner's place while idle, so the switch does not move when it
  // shows, even in a row whose controls wrap to the left edge. Under reduced
  // motion the global rule stops the spin, so it shows a still ring.
  return (
    <>
      {props.busy ? (
        <LoaderCircle
          data-testid="switch-busy"
          size={12}
          aria-hidden
          className="shrink-0 animate-spin text-subtle"
        />
      ) : props.busy === false ? (
        <span aria-hidden className="size-3 shrink-0" />
      ) : null}
      <button
        ref={props.ref}
        type="button"
        role="switch"
        aria-label={props.label}
        aria-labelledby={props.labelledBy}
        title={props.tooltip}
        aria-description={props.description}
        aria-describedby={props.describedBy}
        aria-checked={props.checked}
        aria-busy={props.busy || undefined}
        disabled={props.disabled}
        onClick={() => props.onChange(!props.checked)}
        className={`relative h-5 w-9 shrink-0 rounded-full border transition-[opacity,background-color,border-color] ${PRESS} before:absolute before:-inset-y-1 before:inset-x-0 disabled:not-aria-busy:cursor-not-allowed disabled:opacity-50 aria-busy:cursor-progress ${
          props.checked
            ? "border-accent bg-accent enabled:hover:opacity-90 enabled:active:bg-accent-press enabled:active:opacity-100"
            : "border-subtle enabled:hover:bg-hover enabled:active:bg-selected"
        }`}
      >
        {/* Anchored at the track's left edge: without left-0.5 the thumb
            started from the button's centered content and slid off the end. */}
        <span
          aria-hidden
          className={`absolute left-0.5 top-0.5 size-3.5 rounded-full transition-transform duration-(--dohc-duration-move) ${
            props.checked ? "translate-x-4 bg-bg" : "translate-x-0 bg-subtle"
          }`}
        />
      </button>
    </>
  );
}

// Keep the 20px color sample inside a 24px target.
const SWATCH = `grid size-6 place-items-center border-2 border-transparent bg-clip-padding text-bg transition-opacity hover:opacity-80 active:opacity-100 ${PRESS}`;

// Spelled out so Tailwind sees every class.
const HUE_FILLS: Record<AgentHue, string> = {
  olive: "bg-agent",
  rust: "bg-hue-rust",
  amber: "bg-hue-amber",
  teal: "bg-hue-teal",
  blue: "bg-hue-blue",
  indigo: "bg-hue-indigo",
  plum: "bg-hue-plum",
  rose: "bg-hue-rose",
};

/**
 * Arrow keys select a color as they move. For pickers that save each choice,
 * `arrowsMoveFocus` moves focus only until Enter or Space selects a color.
 */
export function HueControl(props: {
  label: string;
  value: AgentHue;
  onChange: (value: AgentHue) => void;
  arrowsMoveFocus?: boolean;
}) {
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const currentIndex = Math.max(0, AGENT_HUES.indexOf(props.value));

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step =
      event.key === "ArrowRight" || event.key === "ArrowDown"
        ? 1
        : event.key === "ArrowLeft" || event.key === "ArrowUp"
          ? -1
          : 0;
    if (step === 0) return;
    event.preventDefault();
    const focused = optionRefs.current.indexOf(event.target as HTMLButtonElement);
    const count = AGENT_HUES.length;
    const index = ((focused >= 0 ? focused : currentIndex) + step + count) % count;
    if (!props.arrowsMoveFocus) props.onChange(AGENT_HUES[index]!);
    optionRefs.current[index]?.focus();
  };

  return (
    <div
      role="radiogroup"
      aria-label={props.label}
      onKeyDown={handleKeyDown}
      className="flex items-center gap-0.5"
    >
      {AGENT_HUES.map((hue, index) => {
        const name = hue[0]!.toUpperCase() + hue.slice(1);
        return (
          <button
            key={hue}
            ref={(element) => {
              optionRefs.current[index] = element;
            }}
            type="button"
            role="radio"
            aria-label={name}
            title={name}
            aria-checked={props.value === hue}
            tabIndex={index === currentIndex ? 0 : -1}
            onClick={() => props.onChange(hue)}
            className={`${SWATCH} rounded-lg ${HUE_FILLS[hue]}`}
          >
            {props.value === hue ? <Check size={12} strokeWidth={2.5} aria-hidden /> : null}
          </button>
        );
      })}
    </div>
  );
}
