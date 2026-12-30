import { LiveAuthorityUnavailableError } from "@dohc/ydoc-projection/named-live-browser-transport";
import { namedRequest } from "./namedRecipient";

export type CollectionTarget = { grantId: string } | { workspaceId: string };

/** Runs when the server refuses a request, since the refusal does not say why. */
export type OnRefused = (() => void) | undefined;

/** No refusal callback: older proxies return 404 for unknown operations. */
export async function savedCreate(
  target: CollectionTarget,
  {
    datasetId,
    tableId,
    idempotencyKey,
  }: { datasetId: string; tableId: string; idempotencyKey: string },
  signal: AbortSignal,
) {
  try {
    const result = await call(
      target,
      "collectionSaved",
      { datasetId, tableId, idempotencyKey },
      AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      undefined,
    );
    return typeof result.saved === "boolean" ? result.saved : null;
  } catch (error) {
    return error instanceof Error && error.cause === 404 ? false : null;
  }
}

/** Asks one thing of an invitation's or a home's Collections. Throws whenever the server gave no result. */
export async function call(
  target: CollectionTarget,
  operation: string,
  args: object,
  signal: AbortSignal,
  onRefused: OnRefused,
) {
  const value = (await namedRequest("/api/named/collections", signal, {
    ...target,
    operation,
    args,
  }).catch((cause: unknown) => {
    if (cause instanceof LiveAuthorityUnavailableError) onRefused?.();
    throw cause;
  })) as { ok?: unknown; result?: unknown } | null;
  if (value?.ok !== true || !value.result || typeof value.result !== "object")
    throw Error("Unavailable");
  return value.result as Record<string, unknown>;
}
