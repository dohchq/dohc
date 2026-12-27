import { createLogLineCap } from "./logLineCap";
import { serverLogLine } from "./serverLogWords";
import { LiveTicketsRetained } from "./storage/liveDocumentAuthority";

const FIXED_LIVE_HOST_SENTENCES: ReadonlySet<string> = new Set([
  "Service document activation is incomplete.",
  "An owner delivery already holds this document.",
  "Service owner registration changed.",
  "Service owner adoption changed.",
  "Service owner activation changed.",
  "Service owner binding changed.",
  "Service owner workspace changed.",
  "Live host registration is unavailable.",
  "Named live host is unavailable.",
  "The live host changed.",
  "Workspace is not configured on this service host.",
  "Named frame sync is not configured on this service host.",
]);

/** A ticket that could not be minted. It keeps the server log's words for its cause, and whether the ticket limit was it. */
export class LiveTicketFailure extends Error {
  readonly words: string;
  readonly ticketsRetained: boolean;
  constructor(cause: unknown) {
    super("Live-ticket operation failed.");
    this.words = liveOpenFailureWords(cause);
    this.ticketsRetained = cause instanceof LiveTicketsRetained;
  }
}

/** A failed open's words for the server log: its message when that is a fixed live host sentence, else `serverLogLine`. */
export function liveOpenFailureWords(error: unknown): string {
  if (error instanceof LiveTicketFailure) return error.words;
  return error instanceof Error && FIXED_LIVE_HOST_SENTENCES.has(error.message)
    ? error.message
    : serverLogLine(error);
}

/** Returns a function that writes each reason to the server log at most once a minute, with its count since the last line. */
export function createLiveOpenRefusalLog(
  log: (line: string) => void = (line) => console.error(line),
  now: () => number = Date.now,
) {
  // Keep each reason's count until its next line, even across a burst of different failures.
  const repeated = createLogLineCap(60_000, Infinity);
  return (reason: string): void => {
    const held = repeated(reason, now());
    if (held === undefined) return;
    try {
      log(`[sync-relay] live open told to try again: ${reason} (${String(held + 1)}x)`);
    } catch {
      return;
    }
  };
}
