import { createContext, useEffect, useState, type ReactNode } from "react";
import { bridge } from "./bridge";
import type { TransactionalPage } from "./transactionalCollectionModel";

// The first rows each list on a canvas last showed, so a list that comes back has them to draw while it
// reads them again. They are only drawn: nothing edits one, and nothing takes one for a record it read.

const MAX_LISTS = 8;
/** In characters of JSON. A page of 50 rows with ten short fields is about 32,000. */
const MAX_PAGE_LENGTH = 250_000;

export class LastRows {
  private readonly pages = new Map<string, { datasetId: string; page: TransactionalPage }>();
  // The changes heard so far, and how many there were at the newest one to each Collection, and to all of them.
  private heard = 0;
  private readonly changedAt = new Map<string, number>();
  private allChangedAt = 0;

  /** Where the changes stand as a read starts. `keep` takes it with what the read found. */
  now(): number {
    return this.heard;
  }

  find(key: string): TransactionalPage | null {
    return this.pages.get(key)?.page ?? null;
  }

  /** Keeps what a read found, unless its Collection changed since the read started: the rows can be from before that. */
  keep(key: string, datasetId: string, page: TransactionalPage, since: number): void {
    if (Math.max(this.allChangedAt, this.changedAt.get(datasetId) ?? 0) > since) return;
    this.pages.delete(key);
    if (page.rows.length === 0 || JSON.stringify(page).length > MAX_PAGE_LENGTH) return;
    this.pages.set(key, { datasetId, page });
    if (this.pages.size > MAX_LISTS) this.pages.delete(this.pages.keys().next().value!);
  }

  /** Records or fields changed in one Collection, or in any of them when none is named. */
  changed(datasetId?: string): void {
    this.heard++;
    if (datasetId === undefined) {
      this.allChangedAt = this.heard;
      this.pages.clear();
      return;
    }
    this.changedAt.set(datasetId, this.heard);
    for (const [key, kept] of this.pages) if (kept.datasetId === datasetId) this.pages.delete(key);
  }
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
  useEffect(() => {
    const changed = (event: { workspaceId: string; datasetId?: string | undefined }) => {
      if (event.workspaceId === workspaceId) rows.changed(event.datasetId);
    };
    const stops = [
      bridge().onCollectionRecordsChanged(changed),
      bridge().onCollectionRulesChanged(changed),
      bridge().onCollectionCopyChanged(changed),
      // A run or its Undo does not say which Collections it changed.
      bridge().onAutomationRunsChanged((event) => changed({ workspaceId: event.workspaceId })),
    ];
    return () => {
      for (const stop of stops) stop();
    };
  }, [workspaceId, rows]);
  return <LastRowsContext value={rows}>{children}</LastRowsContext>;
}
