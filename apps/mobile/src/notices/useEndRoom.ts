import type { LegendListRef } from "@legendapp/list/react-native";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { KeyboardController } from "react-native-keyboard-controller";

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
  // Where the list rests when it's scrolled to its top, which is above 0 under a large title.
  const top = useRef(0);

  /** Notes where the list is. Call it as the list shows its rows. */
  const see = useCallback(() => {
    top.current = Math.min(top.current, list.current?.getState().scroll ?? 0);
  }, [list]);
  /** The list is about to lose a row `height` tall. */
  const losing = useCallback(
    (height: number) => {
      see();
      const state = list.current?.getState();
      if (!state) return;
      const length = state.contentLength - room.current - height;
      // The list keeps the keyboard's height under its rows while it shows.
      const keyboard = KeyboardController.isVisible() ? KeyboardController.state().height : 0;
      const to = Math.max(top.current, length + Math.max(inset, keyboard) - state.scrollLength);
      if (state.scroll > to) setGlide({ room: state.scroll - to, to });
    },
    [list, inset, see],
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
  return { room: glide.room, see, losing };
}
