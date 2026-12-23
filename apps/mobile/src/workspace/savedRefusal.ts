import type { ViewState } from "../server/workspaceData";

/**
 * For a screen opened on a file the server just found. A refusal the phone saved for that path may be about an earlier
 * file, so it doesn't show while the path is read again, nor when that read fails.
 */
export const withoutSavedRefusal = <T extends { readonly kind: string }>(
  state: ViewState<T>,
  opened: T["kind"],
): ViewState<T> =>
  state.fromCache &&
  state.value !== null &&
  state.value.kind !== opened &&
  (state.loading || state.problem !== null)
    ? { ...state, value: null }
    : state;
