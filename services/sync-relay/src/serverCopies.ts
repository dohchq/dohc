import { AUTOMATION_SERVER_MAX_WORKSPACES } from "@dohc/workspace-contracts/relay";
import { startAutomationReplicas, type AutomationReplica } from "./automationReplicas";
import { notFound, RelayError } from "./errors";
import type { CopyReason } from "./storage/automationWorkspaces";

/** The workspaces account visits may hold open at once, of AUTOMATION_SERVER_MAX_WORKSPACES. */
export const ACCOUNT_VISIT_WORKSPACES = 48;
/** The account visits one account may hold at once, across its credentials. */
export const ACCOUNT_VISITS_PER_ACCOUNT = 4;
/** The account visits one credential may hold at once. */
export const ACCOUNT_VISITS_PER_CALLER = 4;
// A visit waits this long for its copy to open.
const COPY_OPEN_MS = 30_000;
export const READ_HOLD_MS = 5 * 60_000;

/**
 * Who a visit is for. An account visit names its account, which is the
 * owner's or, on a phone, a Member's or an Admin's, and its credential, such
 * as a session ID, and ends its wait when that request goes. A phone's visit
 * reaches only the workspaces that show on that account's phone; an agent's
 * has its own scope. A `filled` visit waits for a copy the passes are still
 * filling: a sync of its own would cancel a page whenever it gave up.
 */
export type CopyVisitor =
  | { reason: "automation" }
  | {
      reason: "account";
      userId: string;
      caller: string;
      signal: AbortSignal;
      phone: boolean;
      filled?: boolean;
    };

/** What the automation server tells the copies, when this server runs automations. */
export interface CopyAutomations {
  /** Every workspace whose automations need a copy, in the order they get one. */
  wanted(): readonly string[];
  /** Those that have a place now. */
  running(): readonly string[];
  /** The copy is ready for an owner's action on its automations. */
  ready(workspaceId: string): boolean;
}

type ReplicaOptions = Parameters<typeof startAutomationReplicas>[0];

export interface ServerCopiesOptions extends Omit<ReplicaOptions, "wanted"> {
  automations?: CopyAutomations;
  /** Tests replace the replicas. */
  startReplicas?: typeof startAutomationReplicas;
}

export type ServerCopies = Awaited<ReturnType<typeof startServerCopies>>;

interface Visit {
  ownerUserId: string;
  actions: number;
  accountActions: number;
  /** The owner's own account visits, which count toward the owner's workspaces. */
  ownerActions: number;
  /** When a copy nothing else needed stopped being needed and left, to put back after an automation visit. */
  times: { incarnation: number; unwantedSinceMs: number; leftAtMs: number | null } | null;
}

export async function startServerCopies(options: ServerCopiesOptions) {
  const { storage, automations } = options;
  const visits = new Map<string, Visit>();
  // Account visits held now, by credential and by the visiting account.
  const callerVisits = new Map<string, number>();
  const accountVisits = new Map<string, number>();
  const holds = new Map<
    string,
    {
      workspaceId: string;
      userId: string;
      opening: boolean;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const holdKey = (workspaceId: string, userId: string) => JSON.stringify([workspaceId, userId]);
  const release = (key: string) => {
    clearTimeout(holds.get(key)?.timer);
    holds.delete(key);
  };
  const releaseWorkspace = (workspaceId: string) => {
    for (const [key, held] of [...holds]) if (held.workspaceId === workspaceId) release(key);
  };
  const held = (workspaceId: string) =>
    [...holds.values()].some((entry) => entry.workspaceId === workspaceId);
  let wantedBesidesHolds = new Set<string>();
  const waiters = new Set<() => void>();
  const recheck = () => {
    for (const check of [...waiters]) check();
  };

  // The workspaces each owner's own visits hold now. A Member's visit counts toward no owner's limit.
  function visitedBy(): Map<string, Set<string>> {
    const held = new Map<string, Set<string>>();
    for (const [workspaceId, visit] of visits) {
      if (visit.ownerActions === 0) continue;
      const mine = held.get(visit.ownerUserId) ?? new Set<string>();
      mine.add(workspaceId);
      held.set(visit.ownerUserId, mine);
    }
    return held;
  }

  /**
   * The copies whose phone writes may still publish that have a place now:
   * those a visit or automations already hold, then, those with a write not
   * yet stalled first, others within the accounts' share and each account's
   * limit, counted with the workspaces its visits hold. With them, `held`
   * names each account's workspaces. One past them, and one whose writes
   * all stalled, keeps its folder and waits for a visit or a place.
   */
  function publicationPlaces(running: ReadonlySet<string>): {
    places: Set<string>;
    held: Map<string, Set<string>>;
  } {
    const places = new Set<string>();
    const held = visitedBy();
    let accountHeld = [...visits].filter(
      ([id, visit]) => visit.accountActions > 0 && !running.has(id),
    ).length;
    for (const { workspaceId, ownerUserId, active } of storage.publishingCopies()) {
      if (running.has(workspaceId) || visits.has(workspaceId)) {
        places.add(workspaceId);
        continue;
      }
      const mine = held.get(ownerUserId) ?? new Set<string>();
      if (
        !active ||
        mine.size >= ACCOUNT_VISITS_PER_ACCOUNT ||
        accountHeld >= ACCOUNT_VISIT_WORKSPACES
      )
        continue;
      mine.add(workspaceId);
      held.set(ownerUserId, mine);
      accountHeld += 1;
      places.add(workspaceId);
    }
    return { places, held };
  }

  function wanted(): Map<string, CopyReason[]> {
    const running = automations?.running() ?? [];
    const runs = new Set(running);
    const publishing = publicationPlaces(runs).places;
    // An admitted visit keeps its place: a workspace that needs the server since waits for it.
    const ids = [...new Set([...visits.keys(), ...running, ...publishing])].slice(
      0,
      AUTOMATION_SERVER_MAX_WORKSPACES,
    );
    wantedBesidesHolds = new Set([...running, ...publishing]);
    for (const [key, { workspaceId, userId, opening }] of [...holds].reverse()) {
      const listed = ids.includes(workspaceId);
      const copy = replicas.replica(workspaceId);
      if (copy === undefined && opening) continue;
      if (
        copy === undefined ||
        storage.currentAutomationWorkspace(workspaceId)?.incarnation !== copy.incarnation ||
        storage.phoneRole(userId, workspaceId) === null ||
        (!listed && ids.length >= AUTOMATION_SERVER_MAX_WORKSPACES)
      )
        release(key);
      else if (!listed) ids.push(workspaceId);
    }
    return new Map(
      ids.map((workspaceId) => {
        const visit = visits.get(workspaceId);
        const reasons: CopyReason[] = [];
        if (runs.has(workspaceId) || (visit !== undefined && visit.actions > visit.accountActions))
          reasons.push("automation");
        if ((visit !== undefined && visit.accountActions > 0) || held(workspaceId))
          reasons.push("account");
        if (publishing.has(workspaceId)) reasons.push("publication");
        return [workspaceId, reasons];
      }),
    );
  }

  // A restart keeps every copy the phone's unsent writes need, before the first pass decides what to keep.
  storage.restorePublicationReasons();

  const replicas = await (options.startReplicas ?? startAutomationReplicas)({
    ...options,
    wanted,
    holdOnly: (workspaceId) =>
      held(workspaceId) && !visits.has(workspaceId) && !wantedBesidesHolds.has(workspaceId),
    onChanged: (workspaceId) => {
      options.onChanged?.(workspaceId);
      recheck();
    },
    // A pass can finish filling a copy.
    onReconciled: () => {
      options.onReconciled?.();
      recheck();
    },
  });

  const isOpen = (workspaceId: string) => replicas.replica(workspaceId) !== undefined;
  const count = (counts: Map<string, number>, key: string, by: number) => {
    const next = (counts.get(key) ?? 0) + by;
    if (next > 0) counts.set(key, next);
    else counts.delete(key);
  };

  function busy(visitor: CopyVisitor, message: string): RelayError {
    return visitor.reason === "account"
      ? new RelayError("server_busy", message, 503)
      : new RelayError("conflict", message, 503);
  }

  /** Refuses a visit past the server's places, the accounts' share of them, or its account's or caller's limit. */
  function admit(ownerUserId: string, workspaceId: string, visitor: CopyVisitor): void {
    const running = new Set(automations?.wanted().slice(0, AUTOMATION_SERVER_MAX_WORKSPACES) ?? []);
    const { places: publishing, held } = publicationPlaces(running);
    // A workspace holds a place while its automations run here, a visit holds it, or its phone writes publish, whether
    // or not its copy is open yet.
    const occupied = new Set([...running, ...visits.keys(), ...publishing]);
    if (!occupied.has(workspaceId) && occupied.size >= AUTOMATION_SERVER_MAX_WORKSPACES) {
      throw busy(visitor, "Your server has as many workspaces open as it can. Try again later.");
    }
    if (visitor.reason !== "account") return;
    // The workspaces the owner's visits and its phone writes hold count once each. A Member's visits count only as theirs.
    const mine =
      visitor.userId === ownerUserId
        ? (held.get(ownerUserId) ?? new Set<string>())
        : new Set([workspaceId]);
    if (
      (accountVisits.get(visitor.userId) ?? 0) >= ACCOUNT_VISITS_PER_ACCOUNT ||
      (!mine.has(workspaceId) && mine.size >= ACCOUNT_VISITS_PER_ACCOUNT)
    ) {
      throw busy(
        visitor,
        "Your account is already reading as many workspaces as it can. Try again later.",
      );
    }
    if ((callerVisits.get(visitor.caller) ?? 0) >= ACCOUNT_VISITS_PER_CALLER) {
      throw busy(
        visitor,
        "This sign-in is already reading as many workspaces as it can. Try again later.",
      );
    }
    const accountHeld = new Set([
      ...[...visits].filter(([, visit]) => visit.accountActions > 0).map(([id]) => id),
      ...publishing,
    ]);
    for (const id of running) accountHeld.delete(id);
    if (
      !running.has(workspaceId) &&
      !accountHeld.has(workspaceId) &&
      accountHeld.size >= ACCOUNT_VISIT_WORKSPACES
    ) {
      throw busy(visitor, "Your server has as many workspaces open as it can. Try again later.");
    }
  }

  /** Resolves once the copy is ready for the visitor, or refuses after COPY_OPEN_MS. */
  function opened(workspaceId: string, visitor: CopyVisitor): Promise<void> {
    const ready = () =>
      visitor.reason === "automation"
        ? (automations?.ready(workspaceId) ?? false)
        : isOpen(workspaceId) && !(visitor.filled && replicas.filling(workspaceId));
    const signal = visitor.reason === "account" ? visitor.signal : undefined;
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        waiters.delete(check);
        signal?.removeEventListener("abort", abort);
      };
      const check = () => {
        if (!ready()) return;
        done();
        resolve();
      };
      const abort = () => {
        done();
        reject(signal!.reason);
      };
      const timer = setTimeout(() => {
        done();
        reject(busy(visitor, "Your server is opening its copy of this workspace. Try again."));
      }, COPY_OPEN_MS);
      timer.unref?.();
      waiters.add(check);
      if (signal?.aborted) abort();
      else {
        signal?.addEventListener("abort", abort, { once: true });
        check();
      }
    });
  }

  /**
   * Runs `work` on the owner's copy of a workspace, opening it for the
   * visit. An automation visit needs a copy the server already keeps, for
   * run history and Undo; one of a copy kept after the workspace left it
   * runs no schedules, Group triggers or presses, and leaves again a day
   * after the visit. An account visit can open any workspace the account
   * owns that has a sync identity, and a phone's visit only one that shows
   * on the phone. The copy's owner is checked again once it is open.
   */
  async function withServerCopy<T>(
    ownerUserId: string,
    workspaceId: string,
    visitor: CopyVisitor,
    work: (replica: AutomationReplica) => Promise<T>,
  ): Promise<T> {
    if (!storage.workspaces.isOwnedBy(workspaceId, ownerUserId)) throw notFound();
    const account = visitor.reason === "account";
    const kept = storage.listAutomationWorkspaces().find((row) => row.workspaceId === workspaceId);
    if (
      visitor.reason === "account"
        ? storage.getWorkspaceIdentity(workspaceId) === null ||
          (visitor.phone && !storage.showsOnPhone(visitor.userId, workspaceId))
        : kept?.ownerUserId !== ownerUserId
    )
      throw notFound();
    admit(ownerUserId, workspaceId, visitor);
    // Every visit holds the copy open, one waiting to leave included, until
    // it ends. An automation visit puts the copy's times back afterwards.
    // An account visit keeps the copy for the account's own reason, so the
    // copy's wait to leave starts again when the visit ends.
    const visit = visits.get(workspaceId);
    const own = account && visitor.userId === ownerUserId;
    visits.set(workspaceId, {
      ownerUserId,
      actions: (visit?.actions ?? 0) + 1,
      accountActions: (visit?.accountActions ?? 0) + (account ? 1 : 0),
      ownerActions: (visit?.ownerActions ?? 0) + (own ? 1 : 0),
      times: account
        ? null
        : visit
          ? visit.times
          : kept === undefined || kept.unwantedSinceMs === null
            ? null
            : {
                incarnation: kept.incarnation,
                unwantedSinceMs: kept.unwantedSinceMs,
                leftAtMs: kept.leftAtMs,
              },
    });
    if (visitor.reason === "account") {
      count(callerVisits, visitor.caller, 1);
      count(accountVisits, visitor.userId, 1);
    }
    try {
      replicas.reconcile(workspaceId);
      await opened(workspaceId, visitor);
      const replica = replicas.replica(workspaceId);
      if (
        replica === undefined ||
        replica.ownerUserId !== ownerUserId ||
        !storage.workspaces.isOwnedBy(workspaceId, ownerUserId)
      )
        throw notFound();
      return await work(replica);
    } finally {
      if (visitor.reason === "account") {
        count(callerVisits, visitor.caller, -1);
        count(accountVisits, visitor.userId, -1);
      }
      // Deleting the workspace forgets its visits while they run.
      const current = visits.get(workspaceId);
      if (current !== undefined) {
        const accountActions = current.accountActions - (account ? 1 : 0);
        const ownerActions = current.ownerActions - (own ? 1 : 0);
        // The pass this visit joined may have kept the reason "Show on phone" ended meanwhile.
        if (
          visitor.reason === "account" &&
          visitor.phone &&
          accountActions === 0 &&
          !storage.showsOnPhone(ownerUserId, workspaceId)
        ) {
          storage.endCopyReason(workspaceId, "account");
        }
        if (current.actions > 1) {
          visits.set(workspaceId, {
            ...current,
            actions: current.actions - 1,
            accountActions,
            ownerActions,
          });
        } else {
          visits.delete(workspaceId);
          if (current.times !== null && !(automations?.wanted() ?? []).includes(workspaceId)) {
            storage.restoreAutomationWorkspaceTimes({ workspaceId, ...current.times });
          }
        }
      }
      replicas.reconcile();
    }
  }

  /**
   * Keeps the copy a while after a read, for the account that read it. Each account holds at most its visit limit.
   * With `opening`, a copy that is not open yet stays too if it opens meanwhile.
   */
  function hold(userId: string, workspaceId: string, opening = false): void {
    const key = holdKey(workspaceId, userId);
    release(key);
    const mine = [...holds].filter(([, entry]) => entry.userId === userId);
    const over = Math.max(0, mine.length + 1 - ACCOUNT_VISITS_PER_ACCOUNT);
    for (const [id] of mine.slice(0, over)) release(id);
    const timer = setTimeout(() => {
      holds.delete(key);
      replicas.reconcile();
    }, READ_HOLD_MS);
    timer.unref?.();
    holds.set(key, { workspaceId, userId, opening, timer });
  }

  return {
    withServerCopy,
    hold,
    /** The open copy of this workspace, or undefined. */
    replica: (workspaceId: string) => replicas.replica(workspaceId),
    /** Whether a copy a visit waits for is still being filled, so asking again will find it further along. */
    filling: (workspaceId: string) => replicas.filling(workspaceId),
    /** Ask for a pass; a visit can retry its workspace immediately. */
    reconcile: (workspaceId?: string) => replicas.reconcile(workspaceId),
    /** Ends this account's hold on the copy. Another account's hold keeps it. */
    endHold(workspaceId: string, userId: string) {
      release(holdKey(workspaceId, userId));
      replicas.reconcile();
    },
    /** A copy became ready for automation visits. */
    notifyReady: recheck,
    async deleteWorkspaces(workspaceIds: readonly string[]) {
      for (const id of workspaceIds) {
        visits.delete(id);
        releaseWorkspace(id);
      }
      await replicas.deleteWorkspaces(workspaceIds);
    },
    /** Whether this server's copies of workspaces keep failing to open or sync. */
    get unavailable(): boolean {
      return replicas.unavailable;
    },
    close: () => {
      for (const id of [...holds.keys()]) release(id);
      return replicas.close();
    },
  };
}
