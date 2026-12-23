import type { ViewState } from "../server/workspaceData";

/**
 * For a screen opened on the file the server just found at a path. What the phone saved there may be about an earlier
 * file, or a time without one, so it doesn't show while the path is read again, nor when that read fails.
 */
export const withoutEarlierFile = <T extends { readonly kind: string }>(
  state: ViewState<T>,
  objectId: string | undefined,
): ViewState<T> =>
  objectId !== undefined &&
  state.fromCache &&
  state.value !== null &&
  !("objectId" in state.value && state.value.objectId === objectId) &&
  (state.loading || state.problem !== null)
    ? { ...state, value: null }
    : state;
