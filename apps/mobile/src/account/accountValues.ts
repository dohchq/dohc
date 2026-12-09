import { sameFields } from "../sameFields";

/**
 * Returns a function that gives back the last object it returned while every field of the next one is the same value.
 * A context holding its result keeps its identity, so its consumers render again only when a field changes.
 */
export function keepFields<T extends object>(): (next: T) => T {
  let last: T | null = null;
  return (next) => {
    if (last !== null && sameFields(last, next)) return last;
    last = next;
    return next;
  };
}
