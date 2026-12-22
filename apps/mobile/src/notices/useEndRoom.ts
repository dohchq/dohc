import type { LegendListRef } from "@legendapp/list/react-native";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

/** As long as the platform's own animated scroll takes, and a little more. */
const SCROLL_MS = 400;

/**
 * Room under the last row while a list scrolled near its end loses a row. Without it the list is suddenly scrolled past
 * its end and the platform snaps every row down at once. With it the list glides to its new end, then the room goes.
 * `inset` is the list's bottom safe area, when the platform adds it to the rows' own padding.
 */
export function useEndRoom(list: RefObject<LegendListRef | null>, inset: number) {
  const [glide, setGlide] = useState({ room: 0, to: 0 });
  const room = useRef(0);
  room.current = glide.room;

  /** The list is about to lose a row `height` tall. */
  const losing = useCallback(
    (height: number) => {
      const state = list.current?.getState();
      if (!state) return;
      // The length already counts the keyboard's room.
      const to = state.contentLength - room.current - height + inset - state.scrollLength;
      // A list this short rests above 0, under its large title, where iOS won't scroll it.
      if (to >= 0 && state.scroll > to) setGlide({ room: state.scroll - to, to });
    },
    [list, inset],
  );

  useLayoutEffect(() => {
    if (glide.room > 0)
      list.current?.getNativeScrollRef()?.scrollTo({ y: glide.to, animated: true });
  }, [glide, list]);
  useEffect(() => {
    if (glide.room === 0) return;
    const timer = setTimeout(() => setGlide({ room: 0, to: 0 }), SCROLL_MS);
    return () => clearTimeout(timer);
  }, [glide]);
  return { room: glide.room, losing };
}
