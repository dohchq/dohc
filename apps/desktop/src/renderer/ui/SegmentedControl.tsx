import type { LucideIcon } from "lucide-react";
import { useRef, type KeyboardEvent } from "react";
import { PRESS } from "./controls";

export type SegmentedOption<T extends string> = {
  value: T;
  label: string;
  // Drawn in place of the label, which stays the option's name and tooltip.
  icon?: LucideIcon;
  disabled?: boolean;
};

/**
 * The keyboard and focus of one choice among a few, drawn as a radiogroup of
 * radios. The arrow keys move the choice and the focus together, Home and End
 * go to the ends, and only the chosen option is in the tab order. A disabled
 * option is skipped; a disabled group takes no input.
 */
export function useRadioGroup<T extends string>(props: {
  // Null checks no option.
  value: T | null;
  options: ReadonlyArray<SegmentedOption<T>>;
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const enabled = (index: number) => !props.disabled && props.options[index]?.disabled !== true;
  const currentIndex = props.options.findIndex((option) => option.value === props.value);
  const firstEnabled = props.options.findIndex((_, index) => enabled(index));
  const tabbableIndex = currentIndex >= 0 && enabled(currentIndex) ? currentIndex : firstEnabled;

  const choose = (index: number) => {
    const option = props.options[index];
    if (!option || !enabled(index)) return;
    props.onChange(option.value);
    optionRefs.current[index]?.focus();
  };

  const step = (from: number, direction: 1 | -1) => {
    const count = props.options.length;
    for (let moved = 1; moved <= count; moved += 1) {
      const index = (((from + direction * moved) % count) + count) % count;
      if (enabled(index)) return index;
    }
    return -1;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (props.disabled || props.options.length === 0) return;
    const focused = optionRefs.current.indexOf(event.target as HTMLButtonElement);
    const from = focused >= 0 ? focused : tabbableIndex;
    let target: number;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") target = step(from, 1);
    else if (event.key === "ArrowLeft" || event.key === "ArrowUp")
      target = step(Math.max(from, 0), -1);
    else if (event.key === "Home") target = firstEnabled;
    else if (event.key === "End") target = step(0, -1);
    else return;
    event.preventDefault();
    choose(target);
  };

  const radio = (index: number) => {
    const option = props.options[index]!;
    return {
      ref: (element: HTMLButtonElement | null) => {
        optionRefs.current[index] = element;
      },
      type: "button" as const,
      role: "radio" as const,
      "aria-checked": props.value === option.value,
      disabled: !enabled(index),
      tabIndex: index === tabbableIndex ? 0 : -1,
      onClick: () => props.onChange(option.value),
    };
  };

  return { onKeyDown, radio };
}

// The track and option looks, for a segmented control whose options carry
// more than a label. In dark the chosen option is raised above a darker track.
export const SEGMENT_TRACK = "rounded-lg border border-line bg-panel-2 p-0.5 dark:bg-bg";
export function segmentOption(chosen: boolean) {
  return `rounded-md border transition-colors ${PRESS} disabled:opacity-50 ${
    chosen
      ? "border-transparent bg-bg text-ink shadow-xs enabled:active:shadow-none dark:border-line/70 dark:bg-panel-2"
      : "border-transparent text-muted enabled:hover:bg-hover enabled:hover:text-ink enabled:active:bg-selected enabled:active:text-ink"
  }`;
}

export function SegmentedControl<T extends string>(props: {
  label: string;
  value: T;
  options: ReadonlyArray<SegmentedOption<T>>;
  onChange: (value: T) => void;
  disabled?: boolean;
  testId?: string;
}) {
  const group = useRadioGroup(props);
  return (
    <div
      role="radiogroup"
      aria-label={props.label}
      data-testid={props.testId}
      onKeyDown={group.onKeyDown}
      className={`flex ${SEGMENT_TRACK}`}
    >
      {props.options.map((option, index) => {
        const Icon = option.icon;
        return (
          <button
            key={option.value}
            {...group.radio(index)}
            aria-label={Icon ? option.label : undefined}
            title={Icon ? option.label : undefined}
            // An icon segment is a 24px square, the smallest target WCAG 2.5.8
            // allows when targets touch.
            className={`${segmentOption(props.value === option.value)} ${
              Icon
                ? "grid size-6 place-items-center"
                : "flex-1 whitespace-nowrap px-2.5 py-1 text-xs"
            }`}
          >
            {Icon ? <Icon size={13} aria-hidden /> : option.label}
          </button>
        );
      })}
    </div>
  );
}
