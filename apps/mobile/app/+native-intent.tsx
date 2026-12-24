import { launchedWith, routedLink } from "../src/captureLink";

/** Expo Router asks this about each link the system opens in the app. */
export function redirectSystemPath({ path, initial }: { path: string; initial: boolean }) {
  if (initial) launchedWith(path);
  return routedLink(path);
}
