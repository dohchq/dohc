import { createContext, useEffect, useState, type ReactNode } from "react";
import { bridge } from "./bridge";
import type { TransactionalPage } from "./transactionalCollectionModel";
import { subscribeToSaves } from "./transactionalWriteQueue";

// The first rows each list on a canvas last showed, so a list that comes back has them to draw while it
// reads them again. They are only drawn: nothing edits one, and nothing takes one for a record it read.

const MAX_LISTS = 8;
/** In characters of JSON. A page of 50 rows with ten short fields is about 32,000. */
const MAX_PAGE_LENGTH = 250_000;

export class LastRows {
  // A null page is one not worth keeping. Its read still counts, so an older one can't take its place.
  private readonly lists = new Map<
    string,
    { datasetId: string; page: TransactionalPage | null; since: number }
  >();
  // One count for reads as they start and changes as they are heard, so each read knows what came after it.
  private count = 0;
  private readonly forgotten = new Map<string, number>();
  private allForgotten = 0;
  /** The newest read whose list went to make room. An older read of that list can still end. */
  private dropped = 0;

  /** A read starts. `keep` takes the number with what the read found. */
  start(): number {
    return ++this.count;
  }

  find(key: string): TransactionalPage | null {
    return this.lists.get(key)?.page ?? null;
  }

  /** Keeps what a read found, unless a change or a newer read overtook it: the rows can be from before that. */
  keep(key: string, datasetId: string, page: TransactionalPage, since: number): void {
    const overtaken = Math.max(
      this.allForgotten,
      this.forgotten.get(datasetId) ?? 0,
      this.lists.get(key)?.since ?? this.dropped,
    );
    if (overtaken > since) return;
    const fits = page.rows.length > 0 && JSON.stringify(page).length <= MAX_PAGE_LENGTH;
    this.lists.delete(key);
    this.lists.set(key, { datasetId, page: fits ? page : null, since });
    if (this.lists.size <= MAX_LISTS) return;
    const [longestAgo, list] = this.lists.entries().next().value!;
    this.dropped = Math.max(this.dropped, list.since);
    this.lists.delete(longestAgo);
  }

  /** The rows of one Collection changed or could not be read, or those of any Collection when none is named. */
  forget(datasetId?: string): void {
    this.count++;
    if (datasetId === undefined) {
      this.allForgotten = this.count;
      this.lists.clear();
      return;
    }
    this.forgotten.set(datasetId, this.count);
    for (const [key, list] of this.lists) if (list.datasetId === datasetId) this.lists.delete(key);
  }
}

/** Hears that records may have changed in one of the workspace's Collections, or in any of them when it names none. */
export function watchRecords(
  workspaceId: string,
  onChange: (datasetId?: string) => void,
): () => void {
  const changed = (event: { workspaceId: string; datasetId?: string | undefined }) => {
    if (event.workspaceId === workspaceId) onChange(event.datasetId);
  };
  const stops = [
    bridge().onCollectionRecordsChanged(changed),
    bridge().onCollectionRulesChanged(changed),
    bridge().onCollectionCopyChanged(changed),
    // A run or its Undo does not say which Collections it changed.
    bridge().onAutomationRunsChanged((event) => changed({ workspaceId: event.workspaceId })),
    // The person's own change, before main says so.
    subscribeToSaves(changed),
  ];
  return () => {
    for (const stop of stops) stop();
  };
}

export const LastRowsContext = createContext<LastRows | null>(null);

/**
 * Holds the rows for one visit to a workspace, so give it the workspace as its key. It listens itself, since
 * a list that is not on screen hears nothing, and main says records changed a moment after they did.
 */
export function LastRowsProvider({
  workspaceId,
  children,
}: {
  workspaceId: string;
  children?: ReactNode;
}) {
  const [rows] = useState(() => new LastRows());
  useEffect(
    () => watchRecords(workspaceId, (datasetId) => rows.forget(datasetId)),
    [workspaceId, rows],
  );
  return <LastRowsContext value={rows}>{children}</LastRowsContext>;
}
