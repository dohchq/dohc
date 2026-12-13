import { activityAffectsFiles } from "../ipc/bridgeConstants";
import {
  activityPathsAffectWorkspaceListing,
  isWorkspaceVisibilityPolicyPath,
  type WorkspacePathListing,
  type WorkspaceActivityEvent,
} from "../ipc/bridgeContract";
import type { FileObservationFact } from "@dohc/workspace-engine-client/daemon";
import type { WorkspaceFileListingEntry } from "./workspaceFiles";

type ListingPromise = Promise<WorkspacePathListing>;
interface ListingEntry {
  attachmentId: symbol;
  listing: ListingPromise;
  settled: boolean;
  files: Map<string, WorkspaceFileListingEntry>;
  changed: Set<string>;
  refreshing?: ListingPromise;
}

// Complete listings only. The cache never constructs a delta: callers either
// receive one previously completed/in-flight listing or run the whole owned
// workspace lister. Content facts retain the path set and update its identity.
export class WorkspaceFileListingCache {
  readonly #listings = new Map<string, ListingEntry>();
  // Walks still in flight, with their workspace. A walk a newer one replaced
  // in #listings still answers its own callers.
  readonly #walking = new Map<ListingEntry, string>();

  constructor(
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly refreshContent?: (
      workspaceId: string,
      attachmentId: symbol,
      paths: readonly string[],
    ) => Promise<readonly WorkspaceFileListingEntry[]>,
  ) {}
  private revision = 0;

  list(options: {
    workspaceId: string;
    attachmentId: symbol;
    allowCached: boolean;
    load: () => ListingPromise;
  }): ListingPromise {
    if (options.allowCached) {
      const cached = this.#listings.get(options.workspaceId);
      if (cached?.attachmentId === options.attachmentId) {
        // Do not store the marker in the cached snapshot: it describes this
        // read, not the listing. An in-flight reuse is still the current walk,
        // so it stays unmarked and does not cause a redundant revalidation.
        return cached.settled
          ? this.refresh(options.workspaceId, cached).then((listing) => ({
              ...listing,
              cached: true,
            }))
          : cached.listing;
      }
    }
    return this.walk(options, true);
  }

  private walk(
    options: { workspaceId: string; attachmentId: symbol; load: () => ListingPromise },
    again: boolean,
    publish = true,
  ): ListingPromise {
    const entry: ListingEntry = {
      attachmentId: options.attachmentId,
      listing: Promise.resolve({ files: [], folders: [] }),
      settled: false,
      files: new Map<string, WorkspaceFileListingEntry>(),
      changed: new Set<string>(),
    };
    this.#walking.set(entry, options.workspaceId);
    const listing = Promise.resolve()
      .then(options.load)
      .then(async (result) => {
        for (let offset = 0; offset < result.files.length; offset += 128) {
          for (const file of result.files.slice(offset, offset + 128))
            entry.files.set(file.path, file);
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
        if (again && [...entry.changed].some((path) => !entry.files.has(path))) {
          return this.walk(options, false, this.#listings.get(options.workspaceId) === entry);
        }
        for (const path of entry.changed) {
          const file = entry.files.get(path);
          if (file) file.contentIdentity = `observation:${++this.revision}`;
        }
        entry.settled = true;
        return result;
      })
      .catch((error) => {
        this.#walking.delete(entry);
        if (this.#listings.get(options.workspaceId) === entry) {
          this.#listings.delete(options.workspaceId);
        }
        throw error;
      });
    entry.listing = listing;
    if (publish) this.#listings.set(options.workspaceId, entry);
    return listing;
  }

  private refresh(workspaceId: string, entry: ListingEntry): ListingPromise {
    if (entry.refreshing) return entry.refreshing.then(() => this.refresh(workspaceId, entry));
    if (!entry.changed.size) return entry.listing;
    const refreshing = this.refreshMetadata(workspaceId, entry);
    entry.refreshing = refreshing;
    void refreshing
      .finally(() => {
        if (entry.refreshing === refreshing) delete entry.refreshing;
      })
      .catch(() => undefined);
    return refreshing;
  }

  private async refreshMetadata(workspaceId: string, entry: ListingEntry): ListingPromise {
    const result = await entry.listing;
    const paths = [...entry.changed].filter((path) => entry.files.has(path));
    const identities = new Map(paths.map((path) => [path, entry.files.get(path)?.contentIdentity]));
    entry.changed.clear();
    if (paths.length && this.refreshContent) {
      try {
        const metadata = await this.refreshContent(workspaceId, entry.attachmentId, paths);
        if (this.#listings.get(workspaceId) === entry)
          for (const update of metadata) {
            const file = entry.files.get(update.path);
            if (file && file.contentIdentity === identities.get(update.path)) {
              if (update.icon) file.icon = update.icon;
              else delete file.icon;
            }
          }
      } catch (error) {
        for (const path of paths) entry.changed.add(path);
        throw error;
      }
    }
    return result;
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
      const listing = await entry.listing;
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
      (fact) => !isWorkspaceVisibilityPolicyPath(fact.path, this.platform),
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
      if (fact.kind !== "changed" || (entry.settled && !entry.files.has(fact.path))) {
        this.#listings.delete(workspaceId);
        return;
      }
      entry.changed.add(fact.path);
      const file = entry.files.get(fact.path);
      if (file) file.contentIdentity = `observation:${++this.revision}`;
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
        event.paths.filter((path) => !isWorkspaceVisibilityPolicyPath(path, this.platform)),
        this.platform,
      )
    ) {
      this.#listings.delete(event.workspaceId);
    }
  }
}
