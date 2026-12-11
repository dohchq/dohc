import { PHONE_WORK_REFERENCE_BATCH } from "@dohc/workspace-contracts/phone-reads";
import type { ServerClient } from "../server/client";
import { readWorkReferences, type WorkDestination } from "../server/workspaceReads";

// The work links, `@[work:REF]`, in a conversation's messages: each asks the server where it opens, gathered into one
// read for the chips that mount together, and kept for as long as the desktop keeps its own.

/** How long an answer stands before a chip that mounts again asks again: the desktop chat's own times. */
export const FOUND_MS = 30_000;
export const UNAVAILABLE_MS = 10_000;
/** Chips that mount within this of each other share one read. */
export const GATHER_MS = 50;

interface Answer {
  readonly destination: WorkDestination;
  readonly atMs: number;
}

export interface WorkLinks {
  answer(reference: string): WorkDestination | undefined;
  /** Asks for the reference unless an answer stands or a read for it is on its way. */
  need(reference: string): void;
  close(): void;
}

/** One workspace's work links for one sign-in. Closing it drops every answer still on its way. */
export function createWorkLinks(
  client: ServerClient,
  workspaceId: string,
  isCurrent: () => boolean,
  changed: () => void,
): WorkLinks {
  const answers = new Map<string, Answer>();
  const queued = new Set<string>();
  const asking = new Set<string>();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const settle = (batch: readonly string[], found: Readonly<Record<string, WorkDestination>>) => {
    const atMs = Date.now();
    for (const reference of batch) {
      asking.delete(reference);
      answers.set(reference, { destination: found[reference] ?? null, atMs });
    }
    changed();
  };
  const flush = () => {
    timer = null;
    const batch = [...queued].slice(0, PHONE_WORK_REFERENCE_BATCH);
    for (const reference of batch) {
      queued.delete(reference);
      asking.add(reference);
    }
    if (queued.size > 0) timer = setTimeout(flush, GATHER_MS);
    readWorkReferences(client, workspaceId, batch, controller.signal).then(
      (found) => {
        if (!controller.signal.aborted && isCurrent()) settle(batch, found);
      },
      // A read that failed shows the links as unavailable until a chip that mounts again asks again.
      () => {
        if (!controller.signal.aborted && isCurrent()) settle(batch, {});
      },
    );
  };
  return {
    answer: (reference) => answers.get(reference)?.destination,
    need(reference) {
      const kept = answers.get(reference);
      const standsMs = kept?.destination ? FOUND_MS : UNAVAILABLE_MS;
      if ((kept && Date.now() - kept.atMs < standsMs) || asking.has(reference)) return;
      queued.add(reference);
      timer ??= setTimeout(flush, GATHER_MS);
    },
    close() {
      controller.abort();
      if (timer !== null) clearTimeout(timer);
    },
  };
}
