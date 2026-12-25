import { useEffect, useRef, type RefObject } from "react";
import { refuse } from "./reducedMotion";

/** Shakes what `ref` holds when `refused` becomes true while it is shown, and not when it was so already. */
export function useRefused(ref: RefObject<Element | null>, refused: boolean): void {
  const before = useRef(refused);
  useEffect(() => {
    if (refused && !before.current) refuse(ref.current);
    before.current = refused;
  }, [ref, refused]);
}
