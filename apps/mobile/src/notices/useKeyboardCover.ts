import { useEffect, useState } from "react";
import { KeyboardEvents, useKeyboardState } from "react-native-keyboard-controller";

/**
 * How much of the screen the keyboard takes, and 0 from the moment it starts to close. Call it where it stays mounted: a
 * toast that comes up as a sheet and its keyboard close would otherwise sit above a keyboard that is already going.
 */
export function useKeyboardCover(): number {
  const height = useKeyboardState((keyboard) => (keyboard.isVisible ? keyboard.height : 0));
  const [closing, setClosing] = useState(false);
  useEffect(() => {
    const events = [
      KeyboardEvents.addListener("keyboardWillHide", () => setClosing(true)),
      KeyboardEvents.addListener("keyboardDidHide", () => setClosing(false)),
      KeyboardEvents.addListener("keyboardWillShow", () => setClosing(false)),
    ];
    return () => events.forEach((event) => event.remove());
  }, []);
  return closing ? 0 : height;
}
