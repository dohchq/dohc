let sheets = 0;

/** Marks a sheet as open. Call the answer once it closes. */
export function holdLinks(): () => void {
  sheets += 1;
  return () => {
    sheets -= 1;
  };
}

/**
 * The link to open, or "" for none. A new screen would close an open sheet on iOS and open behind it on Android, losing
 * what is typed there, so the app icon's capture shortcut brings the app forward to that sheet instead.
 */
export const routedLink = (link: string): string =>
  sheets > 0 && /^dohc:\/\/\/?capture(?:[/?#]|$)/i.test(link) ? "" : link;
