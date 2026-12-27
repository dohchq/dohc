import { useEffect, useEffectEvent, useRef } from "react";

// The initial query runs on mount. Only subsequent revisions need a refresh.
export function useRevisionChange(revision: number, refresh: () => void) {
  const previous = useRef(revision);
  const run = useEffectEvent(refresh);
  useEffect(() => {
    if (previous.current === revision) return;
    previous.current = revision;
    run();
  }, [revision]);
}
