/** Why an open view may read again. Each count only grows while the shell is open. */
export type RefreshCauses = Readonly<{
  /** History grew. Always 0 in a shared view. */
  history: number;
  /** The active version changed, or main ended every live session in the workspace. */
  version: number;
  /** A pull into a mounted share changed files. */
  mount: number;
  /** A shared view's pull changed files. */
  share: number;
  /** A shared view's access check confirmed edit access. */
  shareEditVerified: number;
}>;

export const NO_REFRESH_CAUSES: RefreshCauses = {
  history: 0,
  version: 0,
  mount: 0,
  share: 0,
  shareEditVerified: 0,
};

/** Changes whenever a cause may have changed a file's content. */
export function contentRevision(causes: RefreshCauses): number {
  return causes.history + causes.version + causes.mount + causes.share;
}
