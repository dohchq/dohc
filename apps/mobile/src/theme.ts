import { useColorScheme } from "react-native";

import { palette } from "./palette";
export { markColor } from "./palette";

export type Theme = (typeof palette)["light"] | (typeof palette)["dark"];
export type IdentityHue = keyof Theme["hues"];

export function useTheme(): Theme {
  return useColorScheme() === "dark" ? palette.dark : palette.light;
}
