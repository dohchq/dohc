import { createContext, useRef, type ComponentRef, type ReactNode, type RefObject } from "react";
import { View } from "react-native";

export type Measured = RefObject<ComponentRef<typeof View> | null>;

/** The part of the screen a list scrolls in, or null for the whole window. */
export const SightContext = createContext<Measured | null>(null);

/** Marks where what's in a scroll view can be seen, for labels that act only in sight (useFinishBeat). */
export function Sight({ children }: { children: ReactNode }) {
  const area = useRef<ComponentRef<typeof View>>(null);
  return (
    <SightContext value={area}>
      <View ref={area} collapsable={false} style={{ flex: 1 }}>
        {children}
      </View>
    </SightContext>
  );
}
