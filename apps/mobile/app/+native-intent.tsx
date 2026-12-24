import { routedLink } from "../src/captureLink";

/** Expo Router asks this about each link the system opens in the app. */
export function redirectSystemPath({ path }: { path: string; initial: boolean }) {
  return routedLink(path);
}
