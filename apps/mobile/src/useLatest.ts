import { useLayoutEffect, useRef } from "react";

/**
 * The value from the latest commit. A callback that reads it keeps its identity while the value changes, so a memoized
 * row or header that takes the callback does not draw again.
 */
export function useLatest<T>(value: T): { readonly current: T } {
  const latest = useRef(value);
  useLayoutEffect(() => {
    latest.current = value;
  }, [value]);
  return latest;
}
