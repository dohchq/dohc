const waits = new WeakMap<Error, number>();

/** Keeps the wait a refused response asked for with the error it became. */
export function keepRetryAfter<Failure extends Error>(
  failure: Failure,
  response: Pick<Response, "headers">,
): Failure {
  const value = response.headers.get("retry-after")?.trim();
  if (!value) return failure;
  const wait = /^\d+$/u.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  if (Number.isFinite(wait)) waits.set(failure, Math.max(0, wait));
  return failure;
}

/** Keeps the wait an error carries with the error that replaces it. */
export function carryRetryAfter<Failure extends Error>(from: unknown, to: Failure): Failure {
  const wait = retryAfterMs(from);
  if (wait !== undefined) waits.set(to, wait);
  return to;
}

/** How long the server asked to wait before another try, or undefined when it didn't say. */
export function retryAfterMs(error: unknown): number | undefined {
  return error instanceof Error ? waits.get(error) : undefined;
}
