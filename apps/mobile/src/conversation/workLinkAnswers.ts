import { PHONE_WORK_REFERENCE_BATCH } from "@dohc/workspace-contracts/phone-reads";
import { checkCollections } from "../home/homeModel";
import type { SignIn } from "../server/account";
import { shownProblem } from "../server/client";
import type { WorkspaceData } from "../server/workspaceData";
import { readWorkReferences, type WorkDestination } from "../server/workspaceReads";

// The work links, `@[work:REF]`, in a conversation's messages: each asks the server where it opens, gathered into one
// read for the chips that mount together, and kept for as long as the desktop keeps its own. The server names no
// Collection here, so a Collection's chip takes its name from the Collections list, checked again as the chip shows.

/** How long an answer stands before a chip that mounts again asks again: the desktop chat's own times. */
export const FOUND_MS = 30_000;
export const UNAVAILABLE_MS = 10_000;
/** Chips that mount within this of each other share one read. */
export const GATHER_MS = 50;
const RETRY_MS = 3000;
const RETRIES = 3;

interface Answer {
  readonly destination: WorkDestination;
  readonly atMs: number;
}

export interface WorkLinks {
  answer(reference: string): WorkDestination | undefined;
  /** Keeps asking after a temporary failure while a chip still shows this reference. */
  need(reference: string): () => void;
  close(): void;
}

/** One workspace's work links for one sign-in. Closing it drops every answer still on its way. */
export function createWorkLinks(
  signIn: Pick<SignIn, "client" | "isCurrent">,
  data: WorkspaceData,
  changed: () => void,
): WorkLinks {
  const answers = new Map<string, Answer>();
  const shown = new Map<string, { count: number; failures: number }>();
  const queued = new Set<string>();
  const asking = new Set<string>();
  const controller = new AbortController();
  const live = () => !controller.signal.aborted && signIn.isCurrent() && data.isOpen();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  function queue(reference: string) {
    if (asking.has(reference)) return;
    queued.add(reference);
    timer ??= setTimeout(flush, GATHER_MS);
  }
  function retryFailed(recovered = false) {
    if (retry !== null) clearTimeout(retry);
    retry = null;
    if (!live()) return;
    for (const [reference, chip] of shown) {
      if (!chip.failures || (!recovered && chip.failures > RETRIES)) continue;
      if (recovered) chip.failures = 0;
      queue(reference);
    }
  }
  let feed = data.feed();
  const unsubscribe = data.subscribeFeed(() => {
    const before = feed;
    feed = data.feed();
    if (
      feed.drops === before.drops &&
      (before.reach === "offline" || before.problem !== null) &&
      feed.reach === "answering" &&
      feed.problem === null
    )
      retryFailed(true);
  });
  async function flush() {
    timer = null;
    if (!live() || !queued.size) return;
    const batch = [...queued].slice(0, PHONE_WORK_REFERENCE_BATCH);
    for (const reference of batch) {
      queued.delete(reference);
      asking.add(reference);
    }
    if (queued.size > 0) timer = setTimeout(flush, GATHER_MS);
    let found: Readonly<Record<string, WorkDestination>>;
    try {
      found = (await readWorkReferences(signIn.client, data.workspaceId, batch, controller.signal))
        .references;
    } catch (error) {
      const problem = shownProblem(error);
      if (!live() || !problem) return;
      if (problem === "offline" || problem === "server-busy") {
        for (const reference of batch) {
          const chip = shown.get(reference);
          if (chip && ++chip.failures <= RETRIES) retry ??= setTimeout(retryFailed, RETRY_MS);
        }
        return;
      }
      found = {};
    } finally {
      for (const reference of batch) asking.delete(reference);
    }
    if (!live()) return;
    const atMs = Date.now();
    for (const reference of batch) {
      const chip = shown.get(reference);
      if (chip) chip.failures = 0;
      answers.set(reference, { destination: found[reference] ?? null, atMs });
    }
    if (batch.some((reference) => found[reference]?.kind === "collection")) checkCollections(data);
    changed();
  }
  return {
    answer: (reference) => answers.get(reference)?.destination,
    need(reference) {
      const chip = shown.get(reference) ?? { count: 0, failures: 0 };
      shown.set(reference, chip);
      chip.count++;
      const kept = answers.get(reference);
      if (kept?.destination?.kind === "collection" && live()) checkCollections(data);
      const standsMs = kept?.destination ? FOUND_MS : UNAVAILABLE_MS;
      if (chip.failures === 0 && (!kept || Date.now() - kept.atMs >= standsMs)) {
        if (answers.delete(reference)) changed();
        queue(reference);
      }
      return () => {
        if (--chip.count) return;
        shown.delete(reference);
        queued.delete(reference);
        if (!shown.size && retry !== null) {
          clearTimeout(retry);
          retry = null;
        }
      };
    },
    close() {
      controller.abort();
      unsubscribe();
      if (timer !== null) clearTimeout(timer);
      if (retry !== null) clearTimeout(retry);
    },
  };
}
