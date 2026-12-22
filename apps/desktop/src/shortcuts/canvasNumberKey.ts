import { hasPrimaryModifier } from "./shortcutRegistry";

type NumberKey = Pick<
  KeyboardEvent,
  "code" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey" | "repeat" | "isComposing"
>;

// The place in the tab order that Ctrl+1 to Ctrl+9 asks for, Command on macOS.
// It reads the physical key, because AZERTY types digits with Shift. It isn't a
// SHORTCUTS row, because Settings > Keyboard lists those.
export function canvasNumberKey(event: NumberKey, platform: string | undefined): number | null {
  if (
    event.repeat ||
    event.isComposing ||
    event.shiftKey ||
    event.altKey ||
    !hasPrimaryModifier(event, platform)
  )
    return null;
  const digit = /^Digit([1-9])$/.exec(event.code)?.[1];
  return digit ? Number(digit) : null;
}

/** The same key as main hears it, from an app, a web page or a visual frame. */
export function canvasNumberInput(
  input: {
    type: string;
    code: string;
    control: boolean;
    meta: boolean;
    shift: boolean;
    alt: boolean;
    isAutoRepeat: boolean;
    isComposing: boolean;
  },
  platform: string,
): number | null {
  if (input.type !== "keyDown") return null;
  return canvasNumberKey(
    {
      code: input.code,
      ctrlKey: input.control,
      metaKey: input.meta,
      shiftKey: input.shift,
      altKey: input.alt,
      repeat: input.isAutoRepeat,
      isComposing: input.isComposing,
    },
    platform,
  );
}
