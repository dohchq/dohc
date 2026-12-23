import { useEffect } from "react";
import { sketchPool } from "../pages/editorPool";

/** Keeps a loaded web view ready for a sketch while a screen that lists one is open, covered or not. */
export function useExpectSketch(listed: boolean) {
  useEffect(() => (listed ? sketchPool.expect() : undefined), [listed]);
}
