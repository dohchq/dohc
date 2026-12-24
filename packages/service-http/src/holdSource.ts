const sources = new WeakMap<object, Request>();

/**
 * Keeps `source` in memory for as long as `holder`, and returns `holder`. A Request made from another one, or from its
 * signal, is cancelled through that other Request, but Node doesn't keep it in memory. Once it's cleaned up, cancelling
 * the caller no longer ends the call. So hold a request's source whenever the call can outlive your use of it.
 *
 * Holding a copy doesn't help: nothing keeps the part of a `clone()` that cancels it. Pass `signal: source.signal` when
 * you send the copy, and hold the source.
 */
export function holdSource<Holder extends object>(holder: Holder, source: Request): Holder {
  sources.set(holder, source);
  return holder;
}
