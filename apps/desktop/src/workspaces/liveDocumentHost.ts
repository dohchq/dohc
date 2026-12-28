// Owns the live documents of one workspace's capture: its open Y.Doc
// sessions, the document writes still owed to disk, and the paths a change
// holds while its disk work runs. A change to paths asks the host to vacate
// them; the host decides what settles, lands, waits and is cancelled, in one
// order, so no change can bring a removed file back.

export function pathIsAtOrUnder(path: string, pathOrPrefix: string): boolean {
  return path === pathOrPrefix || path.startsWith(`${pathOrPrefix}/`);
}

export interface HostedSession {
  readonly path: string;
  readonly status: "live" | "dead-generation" | "failing-close";
  readonly session: { settleNow(options: { summary: string; ifNeeded: true }): Promise<unknown> };
  // Drops its own registry entry, and only on success.
  close(options: { settle: false }): Promise<void>;
}

// A write a session owed when its close met a locked file. It leaves the
// registry only when the write landed, or when it stood down because the
// write can never land; absence means one of the two.
export interface PendingWrite {
  // Tries the write once, on the capture chain. It leaves the registry if the write landed.
  pay(): Promise<void>;
  // Schedules the next try.
  arm(): void;
  // Cancels the write and releases its retained session. Rejects while the
  // session is still held, and puts a release-only entry back.
  discard(): Promise<void>;
  // The write was abandoned for good. The entry stays, so a move can tell
  // "abandoned" from "landed"; a materialized settle of the path clears it.
  stoodDown: boolean;
}

export interface PathChange {
  kind: "delete" | "move" | "duplicate";
  // The first path is the source of a move or a duplicate. A delete removes every path.
  paths: readonly [string, ...string[]];
  // The history label for the settles this change causes.
  summary: string;
  // The word a refusal uses for a move.
  verb?: "rename" | "archive";
}

export interface Vacancy {
  // The paths the change removed or replaced, even if the work throws later.
  // Their pending writes are cancelled when the change ends; the rest are put back.
  gone(paths: readonly string[]): void;
  // Keeps the paths held after `work` returns, for disk work that runs off
  // the capture chain. Call the returned end once, after that work and any
  // rollback of it.
  detach(): (gone: readonly string[]) => void;
}

export interface LiveDocumentHost<Session extends HostedSession> {
  readonly sessions: Map<string, Session>;
  // An open that failed before handing out a session can only release its
  // lease. It must never settle, even when vacating a whole folder.
  readonly failedOpenEvictions: Map<string, () => Promise<void>>;
  readonly pendingWrites: Map<string, PendingWrite>;
  // Runs on the capture chain. Settles and closes the sessions at or under
  // the paths (a duplicate only settles them), lands the pending writes of a
  // move or duplicate, and holds the paths of a move or delete while `work`
  // runs. A pending write that does not land refuses the change, unless it
  // stood down on the destination. When `work` throws, every write it did not
  // report gone is put back.
  vacate<T>(change: PathChange, work: (vacancy: Vacancy) => Promise<T>): Promise<T>;
  // Runs on the capture chain. Settles and closes sessions and leaves pending
  // writes alone. `tryEvery` tries every session, settles a dead generation
  // too, and throws the first failure. `failure` turns one session's failure
  // into the error to throw.
  closeSessions(
    paths: readonly string[] | "all",
    summary: string,
    options?: { tryEvery?: true; failure?: (path: string, error: unknown) => unknown },
  ): Promise<void>;
  // The change holding a path, if any. Opens, settles and payments wait for it.
  removalOver(path: string): { operation: "delete" | "move"; inProgress: string } | null;
  // Cancels the pending write at exactly this path, removed outside any change.
  forget(path: string, cause: string): void;
}

interface Hold {
  match: (path: string) => boolean;
  operation: "delete" | "move";
  inProgress: string;
}

export function createLiveDocumentHost<Session extends HostedSession>(deps: {
  onError: (context: string, error: unknown) => void;
}): LiveDocumentHost<Session> {
  const { onError } = deps;
  const sessions = new Map<string, Session>();
  const failedOpenEvictions = new Map<string, () => Promise<void>>();
  const pendingWrites = new Map<string, PendingWrite>();
  const holds = new Set<Hold>();

  const removalOver = (path: string): Hold | null => {
    for (const hold of holds) if (hold.match(path)) return hold;
    return null;
  };

  // A suspended write has no timer: the registry no longer names it.
  const suspend = (match: (path: string) => boolean): Array<[string, PendingWrite]> => {
    const suspended: Array<[string, PendingWrite]> = [];
    for (const [path, write] of [...pendingWrites]) {
      if (!match(path)) continue;
      pendingWrites.delete(path);
      suspended.push([path, write]);
    }
    return suspended;
  };

  // A late write would recreate the removed path. The edits stay in the
  // document's lineage.
  const cancel = (suspended: Array<[string, PendingWrite]>, cause: string): void => {
    for (const [path, write] of suspended) {
      void write.discard().catch((error: unknown) => onError(`ydoc close retry of ${path}`, error));
      onError(
        `ydoc close retry of ${path}`,
        new Error(
          `locked-write retry cancelled: ${cause} removed the path while a pending write waited; the edits remain in the document lineage`,
        ),
      );
    }
  };

  const restore = (suspended: Array<[string, PendingWrite]>): void => {
    for (const [path, write] of suspended) {
      if (pendingWrites.has(path)) continue;
      pendingWrites.set(path, write);
      write.arm();
    }
  };

  const closeMatching = async (
    match: (path: string) => boolean,
    summary: string,
    {
      tryEvery = false,
      failure = (_path, error) => error,
    }: { tryEvery?: boolean; failure?: (path: string, error: unknown) => unknown } = {},
  ): Promise<void> => {
    const failures: unknown[] = [];
    for (const [path, evict] of failedOpenEvictions) {
      if (!match(path)) continue;
      try {
        await evict();
      } catch (error) {
        if (!tryEvery) throw failure(path, error);
        failures.push(failure(path, error));
      }
    }
    for (const entry of [...sessions.values()]) {
      if (!match(entry.path)) continue;
      try {
        // A failing close skips the settle: the release hands over what the
        // engine is missing, and refuses while it is behind.
        if (entry.status === "live" || (tryEvery && entry.status === "dead-generation")) {
          await entry.session.settleNow({ summary, ifNeeded: true });
        }
        await entry.close({ settle: false });
      } catch (error) {
        const thrown = failure(entry.path, error);
        if (!tryEvery) throw thrown;
        failures.push(thrown);
      }
    }
    if (failures.length > 0) throw failures[0];
  };

  // Lands every pending write the change covers. One still owed afterwards
  // did not land and refuses the change, so a move never carries a stale file
  // away from newer edits. A stood-down write on the destination is let through.
  const land = async (
    source: string,
    match: (path: string) => boolean,
    verb: "rename" | "archive" | "duplicate",
  ): Promise<void> => {
    for (const path of [...pendingWrites.keys()]) {
      if (!match(path)) continue;
      const write = pendingWrites.get(path);
      if (!write) continue;
      await write.pay();
      const after = pendingWrites.get(path);
      if (!after) continue;
      if (after.stoodDown) {
        if (!pathIsAtOrUnder(path, source)) continue;
        throw new Error(
          `dohc could not ${verb} ${source}. dohc gave up on writing ${path} earlier, so its last edits never reached disk. The edits stay in the document's history. Open ${path} to write them again. Then ${verb} ${source} again.`,
        );
      }
      const removal = removalOver(path);
      throw new Error(
        removal
          ? `dohc could not ${verb} ${source}. ${removal.inProgress} Wait for that to finish. Then ${verb} again.`
          : `dohc could not ${verb} ${source}. Another program still has ${path} open, so the last edits are not on disk yet. Close that program. Then ${verb} again.`,
      );
    }
  };

  const unheld: Vacancy = { gone: () => undefined, detach: () => () => undefined };

  return {
    sessions,
    failedOpenEvictions,
    pendingWrites,
    removalOver,

    async vacate(change, work) {
      const { kind, paths, summary } = change;
      const source = paths[0];
      const match = (path: string) => paths.some((changed) => pathIsAtOrUnder(path, changed));
      if (kind === "duplicate") {
        for (const [path, evict] of failedOpenEvictions) if (match(path)) await evict();
        for (const entry of [...sessions.values()]) {
          if (match(entry.path) && entry.status === "live")
            await entry.session.settleNow({ summary, ifNeeded: true });
        }
        await land(source, match, "duplicate");
        return await work(unheld);
      }
      await closeMatching(match, summary);
      if (kind === "move") await land(source, match, change.verb ?? "rename");
      // A landed move has only stood-down writes on its destination left. They
      // stay named, so a delete the watcher sees during the work still clears them.
      const suspended = kind === "delete" ? suspend(match) : [];
      // Held until the change ends, because a payment that starts while the
      // disk work runs cannot be recalled once its settle is sent.
      const hold: Hold = {
        match,
        operation: kind,
        inProgress:
          kind === "delete"
            ? `dohc is still deleting ${paths.join(", ")}.`
            : `dohc is still moving ${source}.`,
      };
      holds.add(hold);
      let ended = false;
      let gone: readonly string[] = [];
      let detached = false;
      // The outcome first, the hold last.
      const end = (removed: readonly string[]): void => {
        if (ended) return;
        ended = true;
        const isGone = (path: string) => removed.some((done) => pathIsAtOrUnder(path, done));
        // Rescanned too: an open during off-chain disk work can register a new write.
        cancel(
          [...suspended.filter(([path]) => isGone(path)), ...suspend(isGone)],
          kind === "delete" ? `a delete of ${paths.join(", ")}` : `a move of ${source}`,
        );
        restore(suspended.filter(([path]) => !isGone(path)));
        holds.delete(hold);
      };
      try {
        const value = await work({
          gone: (removed) => {
            gone = removed;
          },
          detach: () => {
            detached = true;
            return end;
          },
        });
        if (!detached) end(gone);
        return value;
      } catch (error) {
        // A path the work already removed stays removed.
        end(gone);
        throw error;
      }
    },

    closeSessions(paths, summary, options) {
      return closeMatching(
        paths === "all"
          ? () => true
          : (path) => paths.some((changed) => pathIsAtOrUnder(path, changed)),
        summary,
        options,
      );
    },

    forget(path, cause) {
      cancel(
        suspend((candidate) => candidate === path),
        cause,
      );
    },
  };
}
