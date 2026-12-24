/**
 * The text of UTF-8 bytes, with any byte order mark kept, or null when they
 * aren't UTF-8. Decoding other bytes would replace characters, and saving that
 * text would lose them.
 */
export function utf8Text(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

export const NOT_UTF8_IMPORT =
  "This file isn't UTF-8 text, so importing it would change some characters. Save it as UTF-8, then import it again.";
