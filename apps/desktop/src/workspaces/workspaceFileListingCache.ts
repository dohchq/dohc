import { randomUUID } from "node:crypto";
import { activityAffectsFiles } from "../ipc/bridgeConstants";
import {
  activityPathsAffectWorkspaceListing,
  isWorkspaceVisibilityPolicyPath,
  type WorkspacePathListing,
  type WorkspaceActivityEvent,
} from "../ipc/bridgeContract";
import type { FileObservationFact } from "@dohc/workspace-engine-client/daemon";

type ListingOptions = {
  workspaceId: string;
  attachmentId: symbol;
  allowCached: boolean;
  load: () => Promise<WorkspacePathListing>;
};
type Snapshot = { listing: WorkspacePathListing; revision: string };
interface ListingEntry {
  attachmentId: symbol;
  listing: Promise<Snapshot>;
  revision?: string;
  paths: Set<string>;
}

// Complete listings only. The cache never constructs a delta: callers either
// receive one previously completed/in-flight listing or run the whole owned
// workspace lister. A listing holds names alone, so a content change keeps it.
export class WorkspaceFileListingCache {
  readonly #listings = new Map<string, ListingEntry>();
  // First walks can retry once, even if another walk has since replaced them.
  readonly #retryable = new Map<ListingEntry, { workspaceId: string; changed: Set<string> }>();

  async list(options: ListingOptions): Promise<WorkspacePathListing> {
    return (await this.listWithRevision(options)).listing;
  }

  isCurrent(workspaceId: string, attachmentId: symbol, revision: string): boolean {
    const entry = this.#listings.get(workspaceId);
    return entry?.attachmentId === attachmentId && entry.revision === revision;
  }

  listWithRevision(options: ListingOptions): Promise<Snapshot> {
    if (options.allowCached) {
      const cached = this.#listings.get(options.workspaceId);
      if (cached?.attachmentId === options.attachmentId) {
        // Do not store the marker in the cached snapshot: it describes this
        // read, not the listing. An in-flight reuse is still the current walk,
        // so it stays unmarked and does not cause a redundant revalidation.
        return cached.revision
          ? cached.listing.then(({ listing, revision }) => ({
              listing: { ...listing, cached: true },
              revision,
            }))
          : cached.listing;
      }
    }
    return this.walk(options);
  }

  private walk(options: ListingOptions, retryOf?: ListingEntry): Promise<Snapshot> {
    const changed = new Set<string>();
    const listing: Promise<Snapshot> = Promise.resolve()
      .then(options.load)
      .then(async (result) => {
        for (let offset = 0; offset < result.files.length; offset += 128) {
          for (const file of result.files.slice(offset, offset + 128)) entry.paths.add(file.path);
          if (offset + 128 < result.files.length)
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        this.#retryable.delete(entry);
        // A replacement can disappear behind the walk. Give joined callers
        // one more walk, even for a path that never lists (such as a symlink).
        if ([...changed].some((path) => !entry.paths.has(path))) {
          return this.walk(options, entry);
        }
        // A repeated walk answers with its own revision, including for callers
        // that joined the original walk while it was still in flight.
        entry.revision = randomUUID();
        return { listing: result, revision: entry.revision };
      })
      .catch((error) => {
        this.#retryable.delete(entry);
        if (this.#listings.get(options.workspaceId) === entry) {
          this.#listings.delete(options.workspaceId);
        }
        throw error;
      });
    const entry: ListingEntry = {
      attachmentId: options.attachmentId,
      listing,
      paths: new Set<string>(),
    };
    if (!retryOf) this.#retryable.set(entry, { workspaceId: options.workspaceId, changed });
    if (!retryOf || this.#listings.get(options.workspaceId) === retryOf) {
      this.#listings.set(options.workspaceId, entry);
    }
    return listing;
  }

  /**
   * Whether the listing in hand has a file `matches` accepts, once its walk
   * finishes. Undefined with no listing in hand, when its walk fails, or when
   * a newer walk or a change replaced it meanwhile, since it may lack a newer file.
   */
  async hasFile(
    workspaceId: string,
    attachmentId: symbol,
    matches: (path: string) => boolean,
  ): Promise<boolean | undefined> {
    const entry = this.#listings.get(workspaceId);
    if (entry?.attachmentId !== attachmentId) return undefined;
    try {
      const { listing } = await entry.listing;
      return this.#listings.get(workspaceId) === entry
        ? listing.files.some((file) => matches(file.path))
        : undefined;
    } catch {
      return undefined;
    }
  }

  observe(workspaceId: string, attachmentId: symbol, facts: readonly FileObservationFact[]): void {
    // Rules are read separately on every IPC response; they cannot change this path cache.
    const visible = facts.filter(
      (fact) => !isWorkspaceVisibilityPolicyPath(fact.path, process.platform),
    );
    for (const [entry, walk] of this.#retryable) {
      if (walk.workspaceId !== workspaceId || entry.attachmentId !== attachmentId) continue;
      for (const fact of visible) if (fact.kind === "changed") walk.changed.add(fact.path);
    }
    const entry = this.#listings.get(workspaceId);
    if (!entry || entry.attachmentId !== attachmentId) return;
    for (const fact of visible) {
      // A retry cannot walk again. Retire it immediately if it cannot yet
      // account for a changed path, so later readers won't join a stale walk.
      if (fact.kind !== "changed" || (!this.#retryable.has(entry) && !entry.paths.has(fact.path))) {
        this.#listings.delete(workspaceId);
        return;
      }
    }
  }

  // Invalidate from the event the renderer actually receives. The broadcast
  // has already omitted empty, oversized, or truncated path sets, so every
  // pathless event takes the conservative full-refresh branch here too.
  invalidate(event: WorkspaceActivityEvent): void {
    if (!event.workspaceId) {
      this.#listings.clear();
      return;
    }
    if (event.pathSetChanged === false || !activityAffectsFiles(event)) return;
    if (
      !event.paths?.length ||
      activityPathsAffectWorkspaceListing(
        event.paths.filter((path) => !isWorkspaceVisibilityPolicyPath(path, process.platform)),
        process.platform,
      )
    ) {
      this.#listings.delete(event.workspaceId);
    }
  }
}
