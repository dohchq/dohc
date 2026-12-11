import { Linking } from "react-native";

const SAFE_WEB_LINK = /^(?:https?:\/\/|mailto:)/iu;

/**
 * Opens an external `http(s)` URL in the system browser sheet (loaded on first use) or a `mailto:` URL in the mail
 * app. Ignores any other scheme.
 */
export function openWebLink(href: string): void {
  if (!SAFE_WEB_LINK.test(href)) return;
  const normalized = href.replace(/^https?:/iu, (scheme) => scheme.toLowerCase());
  const fallback = () => void Linking.openURL(normalized).catch(() => {});
  if (/^mailto:/iu.test(normalized)) return fallback();
  void import("expo-web-browser")
    .then((browser) => browser.openBrowserAsync(normalized))
    .catch(fallback);
}
