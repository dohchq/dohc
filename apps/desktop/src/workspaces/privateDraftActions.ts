import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import type {
  MessageBoxOptions,
  MessageBoxReturnValue,
  SaveDialogOptions,
  SaveDialogReturnValue,
} from "electron";
import { runInKeyedLane } from "../keyedLane";
import { draftEnrollment, type DraftSession } from "./privateDraftEnrollment";

// Saves a pull replaced, which only the account that made them may see. This is
// the one place that lists them, saves a copy, or discards one. An engine error
// can name a file, so none leaves here or is logged.

/** How long after a listing a person can still act on it. */
export const PRIVATE_DRAFT_ACTION_MS = 10 * 60_000;

export interface PrivateDraft {
  id: string;
  path: string;
  keptAtMs: number;
  bytes: number;
}

/** The engine's private side. Every call rejects when it fails. */
export interface PrivateDraftEngine {
  privateDraftBinding(): Promise<{ binding: string }>;
  privateDrafts(input: {
    proof: string | null;
  }): Promise<{ drafts: PrivateDraft[]; blocked: boolean }>;
  preparePrivateDraft(input: {
    proof: string;
    id: string;
    destination: string;
  }): Promise<{ ticket: string }>;
  finishPrivateDraft(input: { proof: string; ticket: string; commit: boolean }): Promise<void>;
  discardPrivateDraft(input: { proof: string; id: string }): Promise<void>;
}

export type PrivateDraftAction = "saveAs" | "discard";
export type PrivateDraftStatus =
  | "saved"
  | "discarded"
  | "cancelled"
  /** The draft, its window or its account is no longer what was listed. Nothing was done. */
  | "changed"
  /** Nothing was done, and the draft is still there. */
  | "unavailable"
  /** The engine was asked and never confirmed. It may have happened. */
  | "uncertain";

/** A Notices window shows the workspace. A Forget review can be in any owner window. */
export type PrivateDraftPurpose = "notices" | "forget";

export interface PrivateDraftInventory {
  drafts: (PrivateDraft & { versionId: string })[];
  /** Something is kept that this account can't account for, or the check failed. Main only. */
  blocked: boolean;
  /** Equal only for the same drafts under the same proof. Null when the check failed. Main only. */
  fingerprint: string | null;
}

export interface PrivateDraftActionsDependencies<Window extends object> {
  /** Desktop state outside every workspace. */
  enrollmentDirectory(): string;
  /** The workspace, its attachment and the account now. Null when it isn't attached. */
  session(workspaceId: string): Omit<DraftSession, "binding"> | null;
  /**
   * What lets this window act now, compared by identity: its renderer
   * workspace session for Notices. Null when it is closed, untrusted, or shows
   * something else.
   */
  windowAuthority(window: Window, workspaceId: string, purpose: PrivateDraftPurpose): unknown;
  /**
   * Runs `work` on one engine session, under the active lease of exactly this
   * attachment. Rejects when either is gone. `assertCurrent` throws once the
   * engine session was replaced.
   */
  withEngine<Result>(
    workspaceId: string,
    attachmentId: symbol,
    work: (engine: PrivateDraftEngine, assertCurrent: () => void) => Promise<Result>,
  ): Promise<Result>;
  /** Holds back sign-in, sign-out and account switches while `work` runs. */
  withAccountHeld(work: () => Promise<void>): Promise<void>;
  /** The policy check right after the dialog. A rejection counts as "refused". */
  checkDestination(destination: string): Promise<"allowed" | "exists" | "refused">;
  /**
   * Holds the registration, mount and cross-profile locks, checks the
   * destination again, then runs `publish` once and waits for it. Rejects
   * without running it when the destination is no longer allowed.
   */
  withPublicationBarrier(destination: string, publish: () => Promise<void>): Promise<void>;
  /** A folder outside every cloud folder dohc detects. Null leaves the choice to the system. */
  saveFolder(): Promise<string | null>;
  showMessageBox(
    options: MessageBoxOptions,
    window: Window,
  ): Promise<Pick<MessageBoxReturnValue, "response">>;
  showSaveDialog(
    window: Window,
    options: SaveDialogOptions,
  ): Promise<Pick<SaveDialogReturnValue, "canceled" | "filePath">>;
  now?(): number;
}

interface Grant {
  workspaceId: string;
  purpose: PrivateDraftPurpose;
  authority: unknown;
  attachmentId: symbol;
  generation: number;
  /** Names the proof without holding it. */
  stamp: string;
  draft: PrivateDraft;
  expiresAtMs: number;
}

type Enrollment = NonNullable<Awaited<ReturnType<typeof draftEnrollment>>>;

const fileName = (path: string) => path.split(/[\\/]/u).pop() || "Kept copy";

const sameDraft = (a: PrivateDraft, b: PrivateDraft) =>
  a.id === b.id && a.path === b.path && a.keptAtMs === b.keptAtMs && a.bytes === b.bytes;

export function createPrivateDraftActions<Window extends object>(
  dependencies: PrivateDraftActionsDependencies<Window>,
) {
  const now = dependencies.now ?? Date.now;
  const lanes = new Map<string, Promise<void>>();
  let grants = new WeakMap<Window, Map<string, Grant>>();

  async function enrollmentFor(
    workspaceId: string,
    engine: PrivateDraftEngine,
  ): Promise<Enrollment | null> {
    const { binding } = await engine.privateDraftBinding();
    return await draftEnrollment(
      dependencies.enrollmentDirectory(),
      () => {
        const session = dependencies.session(workspaceId);
        return session && { ...session, binding };
      },
      "recover",
    );
  }

  function sessionStillIs(
    workspaceId: string,
    expected: Pick<DraftSession, "attachmentId" | "generation">,
  ): boolean {
    const session = dependencies.session(workspaceId);
    return (
      session?.attachmentId === expected.attachmentId && session.generation === expected.generation
    );
  }

  function stillAllowed(window: Window, grant: Grant): boolean {
    return (
      grant.expiresAtMs > now() &&
      dependencies.windowAuthority(window, grant.workspaceId, grant.purpose) === grant.authority &&
      sessionStillIs(grant.workspaceId, grant)
    );
  }

  /** Null when the account or attachment changed while it read. */
  async function read(workspaceId: string, given?: PrivateDraftEngine) {
    const session = dependencies.session(workspaceId);
    if (!session) return null;
    const work = async (engine: PrivateDraftEngine) => {
      const enrollment = await enrollmentFor(workspaceId, engine);
      const { drafts, blocked } = await engine.privateDrafts({ proof: enrollment?.proof ?? null });
      // Without a proof there is nobody to show a draft to.
      return enrollment
        ? { drafts, blocked, enrollment }
        : { drafts: [], blocked: blocked || drafts.length > 0, enrollment };
    };
    const result = await (given
      ? work(given)
      : dependencies.withEngine(workspaceId, session.attachmentId, work));
    if (!sessionStillIs(workspaceId, session)) return null;
    if (result.enrollment && !result.enrollment.stillCurrent()) return null;
    return { ...result, session };
  }

  type Found = NonNullable<Awaited<ReturnType<typeof read>>>;

  function fingerprintOf({ drafts, blocked, enrollment }: Found): string {
    const listed = drafts
      .map(({ id, path, keptAtMs, bytes }) => JSON.stringify([id, path, keptAtMs, bytes]))
      .sort();
    return createHash("sha256")
      .update(JSON.stringify([enrollment?.stamp ?? null, blocked, listed]))
      .digest("hex");
  }

  /** A draft listed again keeps its id, so a refresh never breaks a click. One no longer listed loses it. */
  function issue(
    window: Window,
    workspaceId: string,
    purpose: PrivateDraftPurpose,
    authority: unknown,
    { drafts, enrollment, session }: Found,
  ): PrivateDraft[] {
    const held = grants.get(window) ?? new Map<string, Grant>();
    const earlier: [string, Grant][] = [];
    for (const [token, grant] of held) {
      const replaced = grant.workspaceId === workspaceId && grant.purpose === purpose;
      if (replaced) earlier.push([token, grant]);
      if (replaced || grant.expiresAtMs <= now()) held.delete(token);
    }
    grants.set(window, held);
    if (!enrollment) return [];
    return drafts.map(({ id, path, keptAtMs, bytes }) => {
      const grant: Grant = {
        workspaceId,
        purpose,
        authority,
        attachmentId: session.attachmentId,
        generation: session.generation,
        stamp: enrollment.stamp,
        draft: { id, path, keptAtMs, bytes },
        expiresAtMs: now() + PRIVATE_DRAFT_ACTION_MS,
      };
      const token =
        earlier.find(
          ([, old]) =>
            old.expiresAtMs > now() &&
            old.authority === authority &&
            old.attachmentId === grant.attachmentId &&
            old.generation === grant.generation &&
            old.stamp === grant.stamp &&
            sameDraft(old.draft, grant.draft),
        )?.[0] ?? randomBytes(16).toString("hex");
      held.set(token, grant);
      return { id: token, path, keptAtMs, bytes };
    });
  }

  /** Takes the id, so it works once whatever comes of it. */
  function take(window: Window, workspaceId: string, token: string): Grant | null {
    const held = grants.get(window);
    const grant = held?.get(token);
    if (!held || !grant || grant.workspaceId !== workspaceId) return null;
    held.delete(token);
    return stillAllowed(window, grant) ? grant : null;
  }

  /**
   * Checks the draft again on one engine session, then lets `work` send one
   * irreversible request. Nothing sent is ever sent again.
   */
  async function perform(
    window: Window,
    grant: Grant,
    work: (context: {
      engine: PrivateDraftEngine;
      proof: string;
      wasSent(): boolean;
      /** Sends while the account can't change, if everything still holds. */
      commit(send: () => Promise<void>, done: "saved" | "discarded"): Promise<void>;
      /** Refuses a commit that comes late. */
      close(): void;
    }) => Promise<void>,
  ): Promise<PrivateDraftStatus> {
    const { workspaceId } = grant;
    const attempt: {
      result: PrivateDraftStatus | null;
      begun: boolean;
      sent: boolean;
      closed: boolean;
    } = { result: null, begun: false, sent: false, closed: false };
    try {
      await runInKeyedLane(lanes, workspaceId, () =>
        dependencies.withEngine(workspaceId, grant.attachmentId, async (engine, assertCurrent) => {
          // An engine runner may run its work again after a failure.
          if (attempt.begun) return;
          const enrollment = await enrollmentFor(workspaceId, engine);
          if (enrollment?.stamp !== grant.stamp) {
            attempt.result = "changed";
            return;
          }
          const { proof } = enrollment;
          const { drafts } = await engine.privateDrafts({ proof });
          if (
            !drafts.some((draft) => sameDraft(draft, grant.draft)) ||
            !enrollment.stillCurrent() ||
            !stillAllowed(window, grant)
          ) {
            attempt.result = "changed";
            return;
          }
          attempt.begun = true;
          await work({
            engine,
            proof,
            wasSent: () => attempt.sent,
            close: () => {
              attempt.closed = true;
            },
            commit: (send, done) =>
              dependencies.withAccountHeld(async () => {
                if (attempt.sent || attempt.closed) return;
                assertCurrent();
                if (!enrollment.stillCurrent() || !stillAllowed(window, grant)) {
                  attempt.result = "changed";
                  return;
                }
                attempt.sent = true;
                await send();
                attempt.result = done;
              }),
          });
        }),
      );
    } catch {
      // What was sent, and whether it was confirmed, decides below.
    }
    if (attempt.result) return attempt.result;
    if (attempt.sent) return "uncertain";
    return stillAllowed(window, grant) ? "unavailable" : "changed";
  }

  async function chooseDestination(
    window: Window,
    grant: Grant,
  ): Promise<{ destination: string } | "cancelled" | "changed"> {
    const name = fileName(grant.draft.path);
    for (;;) {
      const folder = await dependencies.saveFolder().catch(() => null);
      if (!stillAllowed(window, grant)) return "changed";
      const { canceled, filePath } = await dependencies.showSaveDialog(window, {
        title: "Save a copy",
        defaultPath: folder ? join(folder, name) : name,
        properties: ["dontAddToRecent"],
      });
      if (!stillAllowed(window, grant)) return "changed";
      if (canceled || !filePath) return "cancelled";
      const allowed = await dependencies.checkDestination(filePath).catch(() => "refused" as const);
      if (!stillAllowed(window, grant)) return "changed";
      if (allowed === "allowed") return { destination: filePath };
      const { response } = await dependencies.showMessageBox(
        {
          type: "info",
          message:
            allowed === "exists"
              ? "A file with this name is already there"
              : "dohc can’t save this copy there",
          detail:
            allowed === "exists"
              ? "dohc won’t replace it. Choose another name or folder."
              : "Choose a folder on this computer that is outside your workspaces and isn’t synced by a cloud service.",
          buttons: ["Choose Again", "Cancel"],
          defaultId: 0,
          cancelId: 1,
        },
        window,
      );
      if (!stillAllowed(window, grant)) return "changed";
      if (response !== 0) return "cancelled";
    }
  }

  async function saveAs(window: Window, grant: Grant): Promise<PrivateDraftStatus> {
    const chosen = await chooseDestination(window, grant);
    if (typeof chosen === "string") return chosen;
    const { destination } = chosen;
    const status = await perform(
      window,
      grant,
      async ({ engine, proof, commit, wasSent, close }) => {
        const { ticket } = await engine.preparePrivateDraft({
          proof,
          id: grant.draft.id,
          destination,
        });
        try {
          await dependencies.withPublicationBarrier(destination, () =>
            commit(() => engine.finishPrivateDraft({ proof, ticket, commit: true }), "saved"),
          );
        } finally {
          close();
          // Once publication was asked for, only the engine knows how it ended.
          if (!wasSent())
            await engine
              .finishPrivateDraft({ proof, ticket, commit: false })
              .catch(() => undefined);
        }
      },
    );
    // Only this dialog can name the place to look, and only to the same person.
    if (status === "uncertain" && stillAllowed(window, grant))
      await dependencies
        .showMessageBox(
          {
            type: "warning",
            message: "dohc could not confirm that the copy was saved",
            detail: `Look for “${fileName(destination)}” in the folder you chose before you save again. dohc still keeps the original.`,
            buttons: ["Close"],
            defaultId: 0,
            cancelId: 0,
          },
          window,
        )
        .catch(() => undefined);
    return status;
  }

  async function discard(window: Window, grant: Grant): Promise<PrivateDraftStatus> {
    const { path, keptAtMs, id } = grant.draft;
    const kept = new Date(keptAtMs).toLocaleString(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    });
    const { response } = await dependencies.showMessageBox(
      {
        type: "warning",
        message: `Discard this version of “${path}”?`,
        detail: `dohc kept it on this computer on ${kept}. dohc can’t restore this copy after you discard it. Save it somewhere else first if you may need it.`,
        buttons: ["Save As…", "Discard", "Cancel"],
        defaultId: 2,
        cancelId: 2,
      },
      window,
    );
    if (!stillAllowed(window, grant)) return "changed";
    if (response === 0) return await saveAs(window, grant);
    if (response !== 1) return "cancelled";
    return await perform(window, grant, ({ engine, proof, commit }) =>
      commit(() => engine.discardPrivateDraft({ proof, id }), "discarded"),
    );
  }

  return {
    /** For the renderer. It never says that something else is kept. */
    async list(
      window: Window,
      workspaceId: string,
    ): Promise<{ drafts: (PrivateDraft & { version: string })[] }> {
      const authority = dependencies.windowAuthority(window, workspaceId, "notices") ?? null;
      if (authority === null) return { drafts: [] };
      const found = await read(workspaceId).catch(() => {
        throw new Error("dohc could not check for kept copies. Try again.");
      });
      if (!found || dependencies.windowAuthority(window, workspaceId, "notices") !== authority)
        return { drafts: [] };
      // Keep the displayed version stable across token renewal. Neither
      // the path nor a timestamp distinguishes two saves of the same size.
      return {
        drafts: issue(window, workspaceId, "notices", authority, found).map((draft, index) => ({
          ...draft,
          version: createHash("sha256").update(found.drafts[index]!.id).digest("hex"),
        })),
      };
    },

    /**
     * For the Forget review, in main only. Its ids work with `act`. It never
     * rejects: a check that fails is blocked.
     */
    async inventory(window: Window, workspaceId: string): Promise<PrivateDraftInventory> {
      const failed = { drafts: [], blocked: true, fingerprint: null };
      const authority = dependencies.windowAuthority(window, workspaceId, "forget") ?? null;
      if (authority === null) return failed;
      const found = await read(workspaceId).catch(() => null);
      if (!found || dependencies.windowAuthority(window, workspaceId, "forget") !== authority)
        return failed;
      return {
        drafts: issue(window, workspaceId, "forget", authority, found).map((draft, index) => ({
          ...draft,
          versionId: found.drafts[index]!.id,
        })),
        blocked: found.blocked,
        fingerprint: fingerprintOf(found),
      };
    },

    /**
     * What is kept now, for the last look inside a workspace's retirement. Go
     * on only when it isn't blocked and the fingerprint is the reviewed one.
     * Pass the retiring session's engine when a new lease can't be taken.
     */
    async recheck(
      workspaceId: string,
      engine?: PrivateDraftEngine,
    ): Promise<Omit<PrivateDraftInventory, "drafts">> {
      const found = await read(workspaceId, engine).catch(() => null);
      return found
        ? { blocked: found.blocked, fingerprint: fingerprintOf(found) }
        : { blocked: true, fingerprint: null };
    },

    /** Never rejects. Every id works once, so list again after any answer. */
    async act(
      window: Window,
      workspaceId: string,
      id: string,
      action: PrivateDraftAction,
    ): Promise<{ status: PrivateDraftStatus }> {
      const grant = take(window, workspaceId, id);
      if (!grant) return { status: "changed" };
      try {
        return {
          status: await (action === "saveAs" ? saveAs(window, grant) : discard(window, grant)),
        };
      } catch {
        // `perform` never rejects, so only a dialog failed and nothing was sent.
        return { status: stillAllowed(window, grant) ? "unavailable" : "changed" };
      }
    },

    /** Ends every listed id, as when the account changes. Safe to call at any time. */
    revokeAll(): void {
      grants = new WeakMap();
    },
  };
}
