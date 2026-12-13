import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";
import { Check, Circle, LoaderCircle, Minus, Plus, RotateCcw } from "lucide-react";
import {
  AGENT_HUES,
  IDENTITY_HUES,
  type AgentHue,
  type IdentityHue,
} from "@dohc/workspace-contracts/agent-hues";
import { identityHues, palette } from "../tokens";
import { useColorScheme } from "../useColorScheme";
import { useRadioGroup } from "../ui/SegmentedControl";
import { ownPresentation, subscribePresentation } from "../workbench/actorPresentation";

export function SettingRow(props: {
  title: string;
  description?: ReactNode;
  // Left out when the control sits in `aside`, under the title.
  children?: ReactNode;
  modified?: boolean;
  onReset?: () => void;
  testId?: string;
  // The row a Customize… command opened Settings for. Settings focuses it.
  highlighted?: boolean;
  searchMatch?: boolean;
  aside?: ReactNode;
  lead?: ReactNode;
  detail?: ReactNode;
  // A row of a long list that only shows a value, such as a shortcut's keys.
  // Its title needs less room than a description, so the value stays beside it
  // in a narrower pane.
  compact?: boolean;
  fullWidth?: boolean;
  // For a control that is a list of 32 px rows: the title and Reset sit
  // beside its first row, not its middle.
  top?: boolean;
}) {
  // The controls keep their size and the text takes what is left, from a
  // readable width: 15rem, or 8rem for a compact row's title. Controls that
  // don't fit beside that wrap under the text.
  // mr-4 and the row's gap-x-2 keep 24 px between the text and what follows it.
  const first = props.compact ? "mr-4 min-w-0 flex-[1_1_8rem]" : "mr-4 min-w-0 flex-[1_1_15rem]";
  const text = (
    <div className={`${props.lead ? "min-w-0 flex-1" : first}${props.top ? " pt-1.5" : ""}`}>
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
  const emphasized = props.highlighted || props.searchMatch;
  return (
    <div
      data-testid={props.testId}
      data-search-match={props.searchMatch ? "true" : undefined}
      {...(props.highlighted
        ? { "data-highlighted": true, role: "group", "aria-label": props.title, tabIndex: -1 }
        : {})}
      className={`relative flex flex-wrap ${props.top ? "items-start" : "items-center"} gap-x-2 gap-y-2 border-b border-line last:border-b-0 ${
        props.compact ? "py-2" : "py-4"
      } ${emphasized ? "-mx-2 rounded-md bg-selected px-2" : ""}`}
    >
      {/* A changed row is marked by a bar on the card's left edge, outside
          the text, so marking it moves nothing in the row. */}
      {props.modified ? (
        <span
          title="Modified"
          className={`absolute w-0.5 rounded-full bg-accent ${props.compact ? "inset-y-2" : "inset-y-3"} ${
            emphasized ? "-left-3" : "-left-5"
          }`}
        >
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
        <ResetButton onReset={props.onReset} className={props.top ? "mt-1" : ""} />
      ) : null}
      {props.children ? (
        <div
          className={`flex max-w-full shrink-0 flex-wrap gap-2 ${props.fullWidth ? "w-full" : ""} ${props.top ? "items-start" : "items-center"}`}
        >
          {props.children}
        </div>
      ) : null}
    </div>
  );
}

/** Reset, labeled. Renders only when an action is provided. */
export function ResetButton(props: { onReset?: () => void; className?: string }) {
  if (!props.onReset) return null;
  const place = `flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[12px] ${props.className ?? ""}`;
  return (
    <button
      type="button"
      onClick={props.onReset}
      className={`text-muted transition-colors hover:bg-hover hover:text-ink ${place}`}
    >
      <RotateCcw size={12} strokeWidth={2} aria-hidden />
      Reset
    </button>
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

type ThemeMode = "system" | "light" | "dark";

const THEME_OPTIONS = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const satisfies ReadonlyArray<{ value: ThemeMode; label: string }>;

// A window in one theme, drawn from that theme's tokens whatever the current
// theme is. `half` keeps only the lower right triangle, for System.
function ThemeWindow(props: { theme: "light" | "dark"; half?: boolean }) {
  const tokens = palette[props.theme];
  return (
    <span
      className="absolute inset-0"
      style={{
        background: tokens.bg,
        clipPath: props.half ? "polygon(100% 0, 100% 100%, 0 100%)" : undefined,
      }}
    >
      <span
        className="absolute inset-x-0 top-0 flex h-[16%] items-center gap-[3%] border-b pl-[5%]"
        style={{ background: tokens.panel, borderColor: tokens.line }}
      >
        {[0, 1, 2].map((i) => (
          <span
            key={i}
            className="aspect-square w-[3%] rounded-full opacity-40"
            style={{ background: tokens.muted }}
          />
        ))}
      </span>
      <span
        className="absolute bottom-0 left-0 top-[16%] flex w-[26%] flex-col gap-[10%] border-r px-[4%] pt-[7%]"
        style={{ background: tokens.panel, borderColor: tokens.line }}
      >
        {[0, 1, 2, 3].map((i) => (
          <span
            key={i}
            className="h-[7%] rounded-sm"
            style={{ background: i === 1 ? tokens.accent : tokens.line }}
          />
        ))}
      </span>
      <svg
        aria-hidden
        viewBox="0 0 100 40"
        className="absolute left-[34%] top-[28%] w-[58%] rounded-sm"
        style={{ background: tokens.panel2 }}
      >
        <circle cx="72" cy="13" r="7" fill={tokens.bg} />
        <path d="M0 32 Q20 8 48 24 T100 14 V40 H0Z" fill={tokens.agent} opacity=".5" />
        <path d="M0 20 Q22 38 56 26 T100 30 V40 H0Z" fill={tokens.accent} />
      </svg>
      <span
        className="absolute bottom-[23%] left-[34%] h-[5%] w-[40%] rounded-full"
        style={{ background: tokens.ink }}
      />
      <span
        className="absolute bottom-[12%] left-[34%] h-[4%] w-[54%] rounded-full opacity-40"
        style={{ background: tokens.muted }}
      />
    </span>
  );
}

export function ThemeControl(props: { value: ThemeMode; onChange: (value: ThemeMode) => void }) {
  return (
    <WindowChoices
      {...props}
      label="Theme"
      options={THEME_OPTIONS}
      preview={(theme) =>
        theme === "system" ? (
          <>
            <ThemeWindow theme="light" />
            <ThemeWindow theme="dark" half />
          </>
        ) : (
          <ThemeWindow theme={theme} />
        )
      }
    />
  );
}

type ChatLayout = "tab" | "side-pane";

export function ChatLayoutControl(props: {
  value: ChatLayout;
  onChange: (value: ChatLayout) => void;
}) {
  return (
    <WindowChoices
      {...props}
      label="Open chats in"
      options={[
        { value: "tab", label: "Tab" },
        { value: "side-pane", label: "Side pane" },
      ]}
      preview={(layout) => (
        <span className="absolute inset-0 flex bg-bg">
          <span className="w-1/6 border-r border-line bg-panel-2" />
          {layout === "side-pane" ? (
            <span className="flex w-2/5 flex-col gap-1 border-r border-line p-2">
              <span className="mb-1 h-1 w-2/3 rounded-full bg-muted" />
              {[0, 1, 2].map((i) => (
                <span key={i} className="h-0.5 rounded-full bg-line" />
              ))}
            </span>
          ) : null}
          <span className="flex flex-1 flex-col gap-1.5 p-1.5">
            <span className="h-1/4 w-2/3 rounded-md rounded-bl-sm bg-hue-teal/25" />
            <span className="h-1/4 w-2/3 self-end rounded-md rounded-br-sm bg-hue-teal" />
            <span className="mt-auto h-1/5 rounded-full border border-line bg-panel" />
          </span>
        </span>
      )}
    />
  );
}

function WindowChoices<T extends string>(props: {
  value: T;
  onChange: (value: T) => void;
  label: string;
  options: readonly { value: T; label: string }[];
  preview: (value: T) => ReactNode;
}) {
  const group = useRadioGroup(props);
  return (
    <div
      role="radiogroup"
      aria-label={props.label}
      onKeyDown={group.onKeyDown}
      className={`grid max-w-full gap-4 py-2 max-[720px]:gap-3 ${props.options.length === 3 ? "w-full grid-cols-3" : "w-60 grid-cols-2"}`}
    >
      {props.options.map((option, index) => {
        const checked = props.value === option.value;
        return (
          <button
            key={option.value}
            {...group.radio(index)}
            className={`group flex min-w-0 flex-col items-center gap-2.5 rounded-lg text-[13px] transition-colors keyboard:focus-visible:outline-offset-[5px] ${
              checked ? "text-ink" : "text-muted"
            }`}
          >
            <span
              aria-hidden
              className={`relative aspect-[1.65] w-full overflow-hidden rounded-lg border border-[color-mix(in_srgb,var(--dohc-line),var(--dohc-muted)_60%)] transition-colors group-hover:border-muted ${
                checked ? "outline-2 outline-offset-2 outline-accent" : ""
              }`}
            >
              {props.preview(option.value)}
            </span>
            <span className="flex items-center gap-1.5">
              {checked ? <Check size={14} aria-hidden /> : null}
              {option.label}
            </span>
          </button>
        );
      })}
    </div>
  );
}

type StepperPart = {
  label: string;
  keys?: readonly string[];
  disabled?: boolean;
  onClick: () => void;
};

type StepperPartName = "decrease" | "reset" | "increase";

/**
 * One bordered stepper: −, the value, +. Clicking the value resets it. Each
 * part's tooltip names it and its keys while the pointer is over it or the
 * keyboard focused it. A click does not open one.
 */
export function StepperControl(props: {
  setting: string;
  value: string;
  decrease: StepperPart;
  reset: StepperPart & { to: string };
  increase: StepperPart;
}) {
  const [hovered, setHovered] = useState<StepperPartName | null>(null);
  const [focused, setFocused] = useState<StepperPartName | null>(null);
  const [dismissed, setDismissed] = useState<StepperPartName | null>(null);
  const shown = hovered ?? focused;
  const tip = shown === dismissed ? null : shown;
  const tipId = useId();
  const part = (name: StepperPartName, className: string, content: ReactNode) => {
    const spec = props[name];
    const open = tip === name;
    return (
      <span
        className="relative flex"
        onMouseEnter={() => {
          setHovered(name);
          setDismissed(null);
        }}
        onMouseLeave={() => {
          setHovered(null);
          setDismissed(null);
        }}
      >
        <button
          type="button"
          aria-label={
            name === "reset"
              ? `Reset ${props.setting} to ${props.reset.to}, now ${props.value}`
              : spec.label
          }
          aria-describedby={open ? `${tipId}-${name}` : undefined}
          // Overlay leaves this Escape to the control: it closes the tooltip.
          data-tooltip-open={open ? "" : undefined}
          disabled={spec.disabled}
          onClick={spec.onClick}
          // A click is the pointer's, even on a part the keyboard focused
          // before, so it leaves no keyboard tooltip behind.
          onPointerDown={() => setFocused((current) => (current === name ? null : current))}
          onFocus={(event) => {
            if (!event.currentTarget.matches(":focus-visible")) return;
            setFocused(name);
            setDismissed(null);
          }}
          onBlur={() => setFocused((current) => (current === name ? null : current))}
          onKeyDown={(event) => {
            if (event.key === "Escape" && open) {
              event.stopPropagation();
              setDismissed(name);
            }
          }}
          className={`grid h-[26px] place-items-center transition-colors focus-visible:-outline-offset-2 enabled:hover:bg-hover enabled:hover:text-ink disabled:text-subtle disabled:opacity-50 ${className}`}
        >
          {content}
        </button>
        {open ? (
          <span
            id={`${tipId}-${name}`}
            role="tooltip"
            className="dohc-popover dohc-pop-in pointer-events-none absolute right-0 top-full z-50 mt-2 flex w-max items-center gap-1.5 rounded-md border border-line bg-panel px-2 py-1 text-[12px] text-ink"
          >
            {spec.label}
            {spec.keys?.map((key) => (
              <kbd
                key={key}
                className="rounded border border-line bg-bg px-1 font-sans text-[11px] text-subtle"
              >
                {key}
              </kbd>
            ))}
          </span>
        ) : null}
      </span>
    );
  };
  return (
    <div className="flex h-7 items-center rounded-md border border-line">
      {part(
        "decrease",
        "w-7 rounded-l-[5px] text-muted",
        <Minus size={14} strokeWidth={1.9} aria-hidden />,
      )}
      {part(
        "reset",
        "w-[52px] border-x border-line tabular-nums text-[12px] text-ink",
        props.value,
      )}
      {part(
        "increase",
        "w-7 rounded-r-[5px] text-muted",
        <Plus size={14} strokeWidth={1.9} aria-hidden />,
      )}
    </div>
  );
}

export function TextControl(props: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  testId?: string;
  // The setting's schema bound. Settings save on change through a schema parse
  // that throws on an over-long value, so a bounded setting must bound its input
  // — `maxLength` truncates typing and paste, and the caller clamps besides.
  maxLength?: number;
  disabled?: boolean;
  describedBy?: string;
}) {
  return (
    <input
      type="text"
      spellCheck={false}
      aria-label={props.label}
      value={props.value}
      placeholder={props.placeholder}
      maxLength={props.maxLength}
      disabled={props.disabled}
      aria-describedby={props.describedBy}
      data-testid={props.testId}
      onChange={(event) => props.onChange(event.target.value)}
      className="h-8 w-40 rounded-md border border-line bg-bg px-2 text-[13px] text-ink placeholder:text-subtle focus:border-ink disabled:opacity-50"
    />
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
        onClick={() => {
          if (!props.disabled) props.onChange(!props.checked);
        }}
        className={`relative h-5 w-9 shrink-0 rounded-full border transition-colors disabled:cursor-not-allowed disabled:opacity-50 aria-busy:cursor-progress ${
          props.checked ? "border-accent bg-accent" : "border-subtle enabled:hover:bg-hover"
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
 * One swatch per hue. A person's swatches are round, and null checks none:
 * dohc picks the color. An agent's are rounded squares, the shapes of their
 * avatars, with olive first.
 *
 * The arrows choose as they move, unless `arrowsMoveFocus`: then they move
 * focus only and Enter or Space chooses, for a list where each choice saves.
 */
export function HueControl(
  props: {
    label: string;
    arrowsMoveFocus?: boolean;
  } & (
    | { shape: "person"; value: IdentityHue | null; onChange: (value: IdentityHue) => void }
    | { shape: "agent"; value: AgentHue; onChange: (value: AgentHue) => void }
  ),
) {
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const hues: readonly AgentHue[] = props.shape === "agent" ? AGENT_HUES : IDENTITY_HUES;
  const ownHue = useSyncExternalStore(subscribePresentation, () => ownPresentation.hue);
  const picked = props.shape === "person" && props.value === null ? ownHue : null;
  const currentIndex = Math.max(0, hues.indexOf(props.value ?? picked ?? hues[0]!));
  const choose = (hue: AgentHue) => {
    if (props.shape === "agent") props.onChange(hue);
    else if (hue !== "olive") props.onChange(hue);
  };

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
    const index = ((focused >= 0 ? focused : currentIndex) + step + hues.length) % hues.length;
    if (!props.arrowsMoveFocus) choose(hues[index]!);
    optionRefs.current[index]?.focus();
  };

  return (
    <div
      role="radiogroup"
      aria-label={props.label}
      onKeyDown={handleKeyDown}
      className="flex items-center gap-1.5"
    >
      {hues.map((hue, index) => {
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
            aria-description={picked === hue ? "Picked by dohc" : undefined}
            title={picked === hue ? `${name}, picked by dohc` : name}
            aria-checked={props.value === hue}
            tabIndex={index === currentIndex ? 0 : -1}
            onClick={() => choose(hue)}
            className={`grid size-5 place-items-center text-bg transition-opacity hover:opacity-80 ${
              props.shape === "person" ? "rounded-full" : "rounded-md"
            } ${HUE_FILLS[hue]}`}
          >
            {props.value === hue ? (
              <Check size={12} strokeWidth={2.5} aria-hidden />
            ) : picked === hue ? (
              <Circle size={12} strokeWidth={2.5} aria-hidden />
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

const ACCENT_PRESET_HUES = ["teal", "blue", "rust", "indigo", "plum"] as const;

/**
 * Curated accent swatches plus the system color picker. The color input saves
 * when the picker closes, on its native change event: React's onChange fires
 * on every step of a drag.
 */
export function ColorControl(props: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const colorScheme = useColorScheme();
  const inputRef = useRef<HTMLInputElement>(null);
  const onChange = useRef(props.onChange);
  onChange.current = props.onChange;
  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    const changed = () => onChange.current(input.value);
    input.addEventListener("change", changed);
    return () => input.removeEventListener("change", changed);
  }, []);
  useEffect(() => {
    if (inputRef.current) inputRef.current.value = props.value;
  }, [props.value]);
  const presets = [
    { name: "Default", hex: palette[colorScheme].accent },
    ...ACCENT_PRESET_HUES.map((hue) => ({
      name: hue[0]!.toUpperCase() + hue.slice(1),
      hex: identityHues[colorScheme][hue],
    })),
  ];
  const current = props.value.toLowerCase();
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div role="group" aria-label={`${props.label} presets`} className="flex items-center gap-1.5">
        {presets.map((preset) => {
          const active = current === preset.hex.toLowerCase();
          return (
            <button
              key={preset.name}
              type="button"
              aria-label={preset.name}
              aria-pressed={active}
              title={preset.name}
              onClick={() => props.onChange(preset.hex)}
              style={{ backgroundColor: preset.hex }}
              className="grid size-5 place-items-center rounded-full text-bg transition-opacity hover:opacity-80"
            >
              {active ? <Check size={12} strokeWidth={2.5} aria-hidden /> : null}
            </button>
          );
        })}
      </div>
      <label className="flex items-center gap-2">
        <input
          ref={inputRef}
          type="color"
          aria-label={props.label}
          defaultValue={props.value}
          className="h-6 w-8 cursor-pointer rounded-md border border-[color-mix(in_srgb,var(--dohc-line),var(--dohc-muted)_60%)] bg-bg p-0.5"
        />
        <span className="font-mono text-[12px] text-muted">{props.value}</span>
      </label>
    </div>
  );
}
