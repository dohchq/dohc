import { isTransientEngineRefusal } from "@dohc/workspace-engine-client";

// The lock can sit at any depth of a teardown failure: the escalated
// settling close's own refusal, or the pre-close settle failure carried as
// `cause` (YdocReleasedWithSettleFailureError wraps it, and wrappers above
// may add another layer).
export function hasRefusalInCauseChain(
  error: unknown,
  refusal: (candidate: unknown) => boolean,
): boolean {
  let candidate = error;
  for (let depth = 0; depth < 4 && candidate != null; depth += 1) {
    if (refusal(candidate)) return true;
    candidate = (candidate as { cause?: unknown }).cause;
  }
  return false;
}

// Blocked by something that clears on its own — a program outside dohc
// holding the artifact, or dohc's own writers meeting inside SQLite. The same
// answer as the capture ladder's, and deliberately the same set the
// provider's own settle ladder re-arms on (`isTransientEngineRefusal`): every
// reader of this predicate is deciding whether something else is already
// retrying. Narrower than the provider's set and this cancels a live retry;
// wider and a failure nobody retries goes quiet.
//
// The two classes are still named apart wherever the answer differs: only the
// file lock leaves a durably pending write for the detached debt registry.
export function isTransientEngineCause(error: unknown): boolean {
  return hasRefusalInCauseChain(error, isTransientEngineRefusal);
}
