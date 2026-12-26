/** A server that names record histories for edits may still ignore them on delete. */
export function supportsDeleteHistory(
  description: unknown,
): description is { history: string; supportsDeleteHistory: true } {
  return (
    object(description) &&
    description.supportsDeleteHistory === true &&
    typeof description.history === "string" &&
    /^[0-9a-f]{64}$/u.test(description.history)
  );
}

export type DeleteAnswer =
  | { readonly kind: "saved" }
  | { readonly kind: "historyChanged" }
  | { readonly kind: "rulesChanged" }
  | { readonly kind: "refused"; readonly code: string; readonly message: string };

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** An ambiguous answer leaves the outcome unknown, including on receipt replay. */
export function readDeleteAnswer(result: unknown): DeleteAnswer | null {
  if (!object(result) || Object.keys(result).length !== 1) return null;
  if (result.historyChanged === true) return { kind: "historyChanged" };
  if (result.rulesChanged === true) return { kind: "rulesChanged" };
  if (object(result.saved) && !Object.keys(result.saved).length) return { kind: "saved" };
  if (!object(result.refused)) return null;
  const { code, message } = result.refused;
  return typeof code === "string" &&
    code.length > 0 &&
    code.length <= 64 &&
    typeof message === "string" &&
    message.length > 0 &&
    message.length <= 1024
    ? { kind: "refused", code, message }
    : null;
}
