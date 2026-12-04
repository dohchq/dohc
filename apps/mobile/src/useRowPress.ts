import { useEffect, useRef, useState } from "react";

// React Native presses a row the moment a finger lands, and cancels it for a scroll only after its 130 ms minimum, so
// a row's pressed look waits past that. A tap quicker than the wait flashes it.
const SHOW_AFTER_MS = 150;
const FLASH_MS = 100;

/** A row in a scrolling list: its pressed look, and handlers that wrap the row's own. */
export function useRowPress(own: { onPressIn?(): void; onPress?(): void }) {
  const [pressed, setPressed] = useState(false);
  const shown = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const later = (run: () => void, ms: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(run, ms);
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  const handlers = {
    onPressIn() {
      shown.current = false;
      later(() => {
        shown.current = true;
        setPressed(true);
      }, SHOW_AFTER_MS);
      own.onPressIn?.();
    },
    onPressOut() {
      clearTimeout(timer.current);
      setPressed(false);
    },
    onPress() {
      if (!shown.current) {
        setPressed(true);
        later(() => setPressed(false), FLASH_MS);
      }
      own.onPress?.();
    },
  };
  return { pressed, handlers };
}
