import type { LegendListRef } from "@legendapp/list/react-native";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

/** As long as the platform's own animated scroll takes, and a little more. */
const SCROLL_MS = 400;

/**
 * Room under the last row while a list scrolled near its end loses a row. Without it the list is suddenly scrolled past
 * its end and the platform snaps every row down at once. With it the list glides to its new end, then the room goes.
 * `insets` are what the platform adds around the rows: the bar it scrolls them under, and the bottom safe area. The list
 * needs `scrollToOverflowEnabled`, or iOS won't scroll it under the bar.
 */
export function useEndRoom(
  list: RefObject<LegendListRef | null>,
  insets: { readonly top: number; readonly bottom: number },
) {
  const { top, bottom } = insets;
  const [glide, setGlide] = useState({ room: 0, to: 0 });
  const room = useRef(0);
  room.current = glide.room;

  /** The list is about to lose a row `height` tall. */
  const losing = useCallback(
    (height: number) => {
      const state = list.current?.getState();
      if (!state) return;
      // The length already counts the keyboard's room.
      const end = state.contentLength - room.current - height + bottom - state.scrollLength;
      // A list that now fits rests under the bar.
      const to = Math.max(-top, end);
      if (state.scroll > to) setGlide({ room: state.scroll - end, to });
    },
    [list, top, bottom],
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
