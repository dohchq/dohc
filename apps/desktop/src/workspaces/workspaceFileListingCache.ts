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
  // Files that changed while the walk ran.
  changed: Set<string>;
}

// Complete listings only. The cache never constructs a delta: callers either
// receive one previously completed/in-flight listing or run the whole owned
// workspace lister. A listing holds names alone, so a content change keeps it.
export class WorkspaceFileListingCache {
  readonly #listings = new Map<string, ListingEntry>();
  // Walks still in flight, with their workspace. A walk a newer one replaced
  // in #listings still answers its own callers.
  readonly #walking = new Map<ListingEntry, string>();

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
    return this.walk(options, true);
  }

  private walk(options: ListingOptions, again: boolean, publish = true): Promise<Snapshot> {
    const listing: Promise<Snapshot> = Promise.resolve()
      .then(options.load)
      .then(async (result) => {
        for (let offset = 0; offset < result.files.length; offset += 128) {
          for (const file of result.files.slice(offset, offset + 128)) entry.paths.add(file.path);
          if (offset + 128 < result.files.length)
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        this.#walking.delete(entry);
        // A file removed and written again behind the walk reads as changed,
        // and the walk lacks it, even if a newer walk replaced it. Its callers,
        // who may have asked after that change, get one walk that started after
        // it. That walk answers with what it finds: a path no walk lists, such
        // as a re-pointed symlink, would otherwise keep it walking. It replaces
        // the cached listing only if no newer walk has.
        if (again && [...entry.changed].some((path) => !entry.paths.has(path))) {
          return this.walk(options, false, this.#listings.get(options.workspaceId) === entry);
        }
        // A repeated walk answers with its own revision, including for callers
        // that joined the original walk while it was still in flight.
        entry.revision = randomUUID();
        return { listing: result, revision: entry.revision };
      })
      .catch((error) => {
        this.#walking.delete(entry);
        if (this.#listings.get(options.workspaceId) === entry) {
          this.#listings.delete(options.workspaceId);
        }
        throw error;
      });
    const entry: ListingEntry = {
      attachmentId: options.attachmentId,
      listing,
      paths: new Set<string>(),
      changed: new Set<string>(),
    };
    this.#walking.set(entry, options.workspaceId);
    if (publish) this.#listings.set(options.workspaceId, entry);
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
    for (const [walk, id] of this.#walking) {
      if (id !== workspaceId || walk.attachmentId !== attachmentId) continue;
      for (const fact of visible) if (fact.kind === "changed") walk.changed.add(fact.path);
    }
    const entry = this.#listings.get(workspaceId);
    if (!entry || entry.attachmentId !== attachmentId) return;
    for (const fact of visible) {
      // A file removed and written again between two engine scans reads as
      // changed. A listing walked between them lacks it, so its paths are stale.
      if (fact.kind !== "changed" || (entry.revision && !entry.paths.has(fact.path))) {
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
