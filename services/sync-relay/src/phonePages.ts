import { isDeepStrictEqual } from "node:util";
import type { AccountSession, AccountSessions } from "@dohc/workspace-auth/session";
import { LIVE_MARKDOWN_SEED_MAX_BYTES } from "@dohc/live-session-contract/limits";
import { liveDocumentKindForPath } from "@dohc/workspace-contracts/live-documents";
import type { NamedLiveBrowserLimits } from "@dohc/ydoc-projection/named-live-browser-transport";
import { validateUserWritePath } from "@dohc/workspace-core";
import { hiddenFile } from "./accountFeed";
import { openLivePage } from "./accountFileWrites";
import { badRequest, notFound, RelayError } from "./errors";
import { untilAborted } from "./namedLiveFrameHost";
import type { createLiveTickets } from "./liveTickets";
import { serviceHostReadiness, type ServiceHostReadinessHost } from "./serviceHostEnrollmentRoutes";
import { MAX_SHARE_PATH_CHARS } from "@dohc/security-contract/share-selector";
import type { SyncRelayStorage } from "./storage";
import type { LiveJournalHistoryAuthority } from "./storage/liveJournalHistory";
import { hostedSeedSource } from "./storage/objectIndex";
import { LiveHostingRefusal, type ServiceHostEnrollment } from "./storage/serviceHostEnrollment";

// The phone, or the owner's browser through share-web, opens one of its account's pages to edit it live. The account
// route has already checked the sign-in, its fence, the workspace's
// owner and, for a phone, Show on phone. This enrolls a page as the owner's open
// (marking bounded Markdown pages without prior Y.Doc lineage for safe server-side seeding on owner opens),
// and once the live host is ready, mints the one-use ticket the phone connection presents.

/** The account's documents the live host keeps for its owner's opens. Past it, a phone enrolls no new one. */
export const PHONE_OWNER_DOCUMENTS_PER_ACCOUNT = 16;
/** How long the open waits for the session table, and for the ticket's mint. */
export const PHONE_PAGE_WAIT_MS = 10_000;

export type PhonePageAnswer =
  | {
      status: "ready";
      objectId: string;
      lineageClaimId: string;
      /** The one-use ticket, which only the response body carries. */
      ticket: string;
      expiresAtMs: number;
      /** The bounds the owner connection holds the phone's editor to, as the desktop's admission sends them. */
      editorLimits: NamedLiveBrowserLimits;
    }
  | { status: "preparing" }
  /** A hidden page and a missing one both answer `missing`. */
  | { status: "refused"; reason: string; objectId?: string };

const preparing = { status: "preparing" } as const;
const refused = (reason: string) => ({ status: "refused", reason }) as const;

/** What the account route needs to open a page for the phone. */
export interface PhonePages {
  open(input: {
    caller: AccountSession;
    workspaceId: string;
    args: unknown;
    /** The route's checks of the sign-in, owner and Show on phone. Throws notFound() for any loss. */
    authorize(): Promise<void>;
    signal: AbortSignal;
  }): Promise<PhonePageAnswer>;
}

export function createPhonePages(options: {
  storage: SyncRelayStorage;
  history: LiveJournalHistoryAuthority;
  host: ServiceHostReadinessHost & { reconcile(): void };
  /** Whether the self-hosted live host is the configured host now. */
  supported(): boolean;
  tickets: Pick<ReturnType<typeof createLiveTickets>, "mint">;
  /** Read uncached for the mint. */
  sessions: Pick<AccountSessions, "read">;
  nowMs(): number;
  editorLimits: NamedLiveBrowserLimits;
}): PhonePages {
  const { storage, host } = options;
  const { canResume, diverged, state } = serviceHostReadiness({
    storage,
    history: options.history,
    host,
    activation: storage.createServiceActivationStore(options.history),
  });

  function phonePause(row: ServiceHostEnrollment | null, userId: string, path: string) {
    return row && row.ownerUserId === userId && row.ownerStop !== null && canResume(row, path)
      ? ({ status: "refused", reason: "paused", objectId: row.objectId } as const)
      : refused("document-unavailable");
  }

  function parsePage(args: unknown) {
    if (
      !args ||
      typeof args !== "object" ||
      Array.isArray(args) ||
      !("path" in args) ||
      typeof args.path !== "string" ||
      args.path.length > MAX_SHARE_PATH_CHARS ||
      Object.keys(args).some((key) => key !== "path" && key !== "expectedObjectId")
    )
      throw badRequest("the arguments do not fit openPage");
    const expected = "expectedObjectId" in args ? args.expectedObjectId : undefined;
    if (
      expected !== undefined &&
      (typeof expected !== "string" || !expected.length || expected.length > 256)
    )
      throw badRequest("the arguments do not fit openPage");
    return { path: args.path, expected };
  }

  // The rich document at the path on main, or undefined for a path the phone can't reach.
  // A hidden path is classified first, so it answers exactly as a missing one, before anything else is read.
  function pageAt(workspaceId: string, path: string): string | undefined {
    if (hiddenFile(path)) return undefined;
    const checked = validateUserWritePath(path);
    if (!checked.ok || checked.normalized !== path || liveDocumentKindForPath(path) !== "richdoc")
      return undefined;
    return storage.objectIdAtPathInVersion({ workspaceId, versionId: "main", path });
  }

  return {
    async open({ caller, workspaceId, args, authorize, signal }) {
      if (
        caller.clientKind === "desktop" ||
        !storage.workspaces.isOwnedBy(workspaceId, caller.userId)
      )
        throw notFound();
      const { path, expected } = parsePage(args);
      const objectId = pageAt(workspaceId, path);
      if (objectId === undefined || (expected !== undefined && objectId !== expected))
        return refused("missing");
      if (!options.supported()) return refused("live_hosting_unsupported");
      // A page without prior Y.Doc lineage can be seeded server-side when it has a valid, bounded Markdown source.
      if (
        !storage.mainLiveLineageExists({ workspaceId, objectId }) &&
        hostedSeedSource(storage, { workspaceId, objectId, path }) === null
      ) {
        const moment = storage.objectMoment({ workspaceId, objectId, versionId: "main" });
        return refused(
          moment?.byteLength != null && moment.byteLength > LIVE_MARKDOWN_SEED_MAX_BYTES
            ? "live-document-too-large"
            : "live-document-without-lineage",
        );
      }
      let row: ServiceHostEnrollment | null;
      try {
        const base = {
          workspaceId,
          path,
          nowMs: options.nowMs(),
          guard: () => signal.throwIfAborted(),
        };
        // The owner's open, never their Resume: a Pause or Stop stays in force.
        row = openLivePage(storage, {
          ...base,
          intent: "owner-open",
          ownerUserId: caller.userId,
          allowServerSeed: true,
          ownerAccountLimit: PHONE_OWNER_DOCUMENTS_PER_ACCOUNT,
          diverged,
          reclaimableStarting: (enrollment) => host.blocked(enrollment) === "seed-fidelity",
        });
      } catch (error) {
        if (!(error instanceof LiveHostingRefusal)) throw error;
        // After a desktop rename, Stop stays with the object at its old path.
        // Only an explicit Resume may move that record to the new path.
        if (
          caller.clientKind === "phone" &&
          (error.reason === "paused" || error.movedObjectId === objectId)
        ) {
          const retained = storage.readServiceHostEnrollmentByObjectId(workspaceId, objectId);
          return phonePause(retained, caller.userId, path);
        }
        return refused(error.reason);
      }
      host.reconcile();
      if (!row) return preparing;
      if (row.objectId !== objectId) return refused("document-unavailable");
      const now = state(row);
      if (now.status === "ready")
        return await mint(caller, row, now.document.binding, authorize, signal);
      if (now.status === "paused")
        return caller.clientKind === "phone"
          ? phonePause(row, caller.userId, path)
          : refused("paused");
      // Preparing, unavailable without a reason, or holding a stale without-lineage block on a now-seedable owner page:
      // wait for the live host reconciliation pass to seed and activate it.
      if (
        now.status === "preparing" ||
        now.reason === undefined ||
        (now.reason === "live-document-without-lineage" &&
          hostedSeedSource(storage, { workspaceId, objectId: row.objectId, path: row.path }) !==
            null)
      )
        return preparing;
      return refused(now.reason);
    },
  };

  // Only after the page is ready and the phone's access is checked one last time.
  async function mint(
    caller: AccountSession,
    row: ServiceHostEnrollment,
    binding: { objectId: string; lineageClaimId: string; currentPath: string },
    authorize: () => Promise<void>,
    signal: AbortSignal,
  ): Promise<PhonePageAnswer> {
    await authorize();
    if (hiddenFile(binding.currentPath)) return refused("missing");
    if (binding.objectId !== row.objectId || binding.currentPath !== row.path)
      return refused("document-unavailable");
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(PHONE_PAGE_WAIT_MS)]);
    // The sign-in as its table holds it now, which also gives the ticket its end.
    const stored = (await within(() => options.sessions.read([caller.sessionId]), bounded)).get(
      caller.sessionId,
    );
    if (
      stored?.userId !== caller.userId ||
      stored.clientKind !== caller.clientKind ||
      stored.expiresAtMs <= options.nowMs()
    )
      throw notFound();
    let minted: Awaited<ReturnType<typeof options.tickets.mint>> = null;
    try {
      minted = await options.tickets.mint(
        { objectId: row.objectId },
        {
          kind: "owner",
          workspaceId: row.workspaceId,
          userId: caller.userId,
          sessionId: caller.sessionId,
          sessionExpiresAtMs: stored.expiresAtMs,
        },
        bounded,
      );
    } catch {
      // The live host changed while the ticket was minted, or the mint ran past its wait. The next open asks again.
      signal.throwIfAborted();
    }
    await authorize();
    // The mint reads the page's current binding itself, so the page is read again after it: a page moved to a
    // secret path meanwhile answers exactly as a missing one, whether or not its ticket was minted.
    const after = state(row);
    if (
      hiddenFile(storage.objectLastKnownPath(row.workspaceId, row.objectId)) ||
      (after.status === "ready" && hiddenFile(after.document.binding.currentPath))
    )
      return refused("missing");
    // Unless readiness still names the binding checked above, the ticket may be for another lineage, so the phone
    // opens again rather than connecting with this one.
    if (
      minted === null ||
      after.status !== "ready" ||
      !isDeepStrictEqual(after.document.binding, binding)
    )
      return preparing;
    return {
      status: "ready",
      objectId: binding.objectId,
      lineageClaimId: binding.lineageClaimId,
      ticket: minted.token,
      expiresAtMs: minted.expiresAtMs,
      editorLimits: options.editorLimits,
    };
  }
}

/** The work's answer, or a busy refusal once `signal` ends first. The work itself is left to finish on its own. */
async function within<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  try {
    return await untilAborted(work(), signal);
  } catch (error) {
    if (signal.aborted && error === signal.reason)
      throw new RelayError("server_busy", "Your server is slow to answer. Try again shortly.");
    throw error;
  }
}
