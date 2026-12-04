// When a toast and Notices row report a failure, and when they're taken back. A store counts its own failures, so
// what was reported counts for one store only: a new store, as after Try again on one that has gone, starts from none,
// and the last store's report is taken back with it.
// Under the offline band, a background read's offline failure is taken back and counted unshown. While the store probes,
// or the view reads again, it's held, and shows once the store answers, unless a pause or a stop dropped it.

import type { FeedState } from "../server/workspaceData";

export interface Reported {
  /** The store the count is for. */
  readonly instance: number;
  /** Its failures already reported. */
  readonly failures: number;
  readonly drop?: string;
  /** The failure count that already asked the store to probe. */
  readonly suspected?: number;
}

/** The open store's reach, and `drop`, which changes when a pause, a stop or another store drops what's held. */
export interface Cover {
  readonly reach: FeedState["reach"];
  readonly drop: string;
  /** The read is another store's: its first offline failure asks the workspace store to probe, and this says whether
   * that store now probes or is offline. */
  readonly suspect?: () => boolean;
}

export interface FailureStep {
  readonly reported: Reported;
  /** Report this failure, replacing any earlier report. */
  readonly show: boolean;
  /** Take back what's reported: the failure is over, or its store is. */
  readonly takeBack: boolean;
  /** Ask the workspace store to probe. */
  readonly probe?: boolean;
}

export function failureStep(
  reported: Reported,
  instance: number,
  state: { readonly problem: string | null; readonly failures: number; readonly loading?: boolean },
  cover?: Cover | null,
): FailureStep {
  const replaced = reported.instance !== instance;
  const counted = replaced ? 0 : reported.failures;
  const old = replaced && reported.failures > 0;
  const drop = cover?.drop;
  const fresh = state.problem !== null && state.failures > counted;
  if (cover && state.problem === "offline") {
    const dropped = fresh && reported.drop !== undefined && reported.drop !== drop;
    if (cover.reach === "offline" || dropped)
      return {
        reported: { instance, failures: state.failures, drop },
        show: false,
        takeBack: true,
      };
    if (
      fresh &&
      cover.suspect &&
      cover.reach === "answering" &&
      reported.suspected !== state.failures
    )
      return {
        reported: { instance, failures: counted, drop, suspected: state.failures },
        show: false,
        takeBack: old,
        probe: true,
      };
    if (fresh && (cover.reach === "probing" || state.loading))
      return {
        reported: { instance, failures: counted, drop, suspected: reported.suspected },
        show: false,
        takeBack: old,
      };
  }
  if (fresh)
    return { reported: { instance, failures: state.failures, drop }, show: true, takeBack: old };
  return {
    reported: { instance, failures: counted, drop },
    show: false,
    takeBack: old || (state.problem === null && counted > 0),
  };
}

export function instanceFailureState<
  T extends {
    readonly instance: number;
    readonly problem: string | null;
    readonly failures: number;
  },
>(state: T, instance: number): T | { readonly problem: null; readonly failures: 0 } {
  return state.instance === instance ? state : { problem: null, failures: 0 };
}
