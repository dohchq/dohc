import { errnoCode } from "@dohc/workspace-core/realPath";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { formatSize } from "./workspaceEngineCaptureLimits";

// A pull on Windows keeps the owner's version of a file it replaces or removes
// as a private draft in `.dohc/engine/private-pull`, with proof of who may
// open it. Taking a workspace off the list, rebuilding its data store and
// adding it again all leave the drafts, their proof and the root binding where
// they are, and stop when dohc can't confirm them.

/** One kept version. `id` is opaque and names exactly this version. */
export interface PrivateDraft {
  readonly id: string;
  readonly path: string;
  readonly keptAtMs: number;
  readonly bytes: number;
}

export type PrivateDraftAction = "saveAs" | "discard";

export interface PrivateDraftActionResult {
  readonly status: "saved" | "discarded" | "cancelled" | "changed" | "unavailable" | "uncertain";
}

/**
 * Every private draft of a workspace. "verified" says the list is complete and
 * each draft has its proof, so an empty list means there are none. Anything
 * dohc can't confirm is "unverified", never a shorter list.
 */
export type PrivateDraftInventory =
  | { readonly status: "verified"; readonly drafts: readonly PrivateDraft[] }
  | { readonly status: "unverified" };

export interface PrivateDraftTarget {
  readonly workspaceId: string;
  /** The folder's real path, or the listed path when the folder is missing. */
  readonly rootPath: string;
  /** Null when the workspace is listed and its folder is missing. */
  readonly attachmentId: symbol | null;
}

/**
 * When an inventory is read. "open" has its pulls fenced and the workspace
 * attached. "closed" runs inside retirement: the workspace is still listed, but
 * asking for its authority throws. "missing" has no folder to read, so only the
 * desktop's own records can answer.
 */
export type PrivateDraftPhase = "open" | "closed" | "missing";

export interface PrivateDraftRemoval {
  /** Reads a fresh inventory and throws unless it is what the review settled. */
  assertSettled(): Promise<void>;
  /** Lets pulls run again. Does nothing for an attachment that has retired. */
  release(): void;
}

export interface PrivateDraftRemovalGate {
  /**
   * Fences pulls, then settles every private draft. Without `review`, or with
   * the folder missing, any draft at all throws. Null means the person
   * cancelled, and pulls run again.
   */
  begin(
    target: PrivateDraftTarget,
    options: { review: boolean },
  ): Promise<PrivateDraftRemoval | null>;
}

export type PrivateDraftChoice = PrivateDraftAction | "cancel";

const KEPT_WORDS = {
  sync: "dohc couldn't pause sync to check this workspace's private drafts, so it stays in the list. Try again.",
  unverified:
    "dohc couldn't confirm this workspace's private drafts, so it stays in the list and nothing was removed. Sign in with the account that owns the workspace, then try again.",
  missing:
    "dohc can't find this workspace's folder, and it may hold private drafts. Put it back or connect its drive, then try again.",
  present:
    "This workspace has private drafts, so dohc left it as it is. Save or discard them first.",
  uncertain:
    "dohc couldn't confirm what happened to a private draft, so the workspace stays in the list. Check the place you chose, then try again.",
  changed:
    "This workspace's private drafts changed while dohc was removing it, so it stays in the list. Try again to review them.",
} as const;

/** The workspace stays listed, with its private drafts and their proof in place. */
export class PrivateDraftsKeptError extends Error {
  readonly reason: keyof typeof KEPT_WORDS;

  constructor(reason: keyof typeof KEPT_WORDS, cause?: unknown) {
    super(KEPT_WORDS[reason], cause === undefined ? undefined : { cause });
    this.name = "PrivateDraftsKeptError";
    this.reason = reason;
  }
}

function readable(drafts: readonly PrivateDraft[]): boolean {
  return (
    new Set(drafts.map(({ id }) => id)).size === drafts.length &&
    drafts.every(
      ({ id, path, keptAtMs, bytes }) =>
        id.length > 0 &&
        path.length > 0 &&
        Number.isFinite(keptAtMs) &&
        Number.isSafeInteger(bytes) &&
        bytes >= 0,
    )
  );
}

const same = (left: PrivateDraft | undefined, right: PrivateDraft): boolean =>
  left !== undefined &&
  left.path === right.path &&
  left.keptAtMs === right.keptAtMs &&
  left.bytes === right.bytes;

export function createPrivateDraftRemovalGate(dependencies: {
  /** Stops pulls, waits for the one that runs, and returns what lets them run again. */
  fencePulls(target: PrivateDraftTarget): Promise<() => void>;
  list(target: PrivateDraftTarget, phase: PrivateDraftPhase): Promise<PrivateDraftInventory>;
  /** Asks what to do with one draft. `previous` is what the last try came to. */
  choose(input: {
    draft: PrivateDraft;
    remaining: number;
    previous: "changed" | "unavailable" | null;
  }): Promise<PrivateDraftChoice>;
  /** Runs one action on exactly this draft, with its own picker or warning. */
  act(
    target: PrivateDraftTarget,
    draft: PrivateDraft,
    action: PrivateDraftAction,
  ): Promise<PrivateDraftActionResult>;
  onError(workspaceId: string, error: unknown): void;
}): PrivateDraftRemovalGate {
  async function inventory(
    target: PrivateDraftTarget,
    phase: PrivateDraftPhase,
  ): Promise<readonly PrivateDraft[]> {
    const refused = phase === "missing" ? "missing" : "unverified";
    let found: PrivateDraftInventory;
    try {
      found = await dependencies.list(target, phase);
    } catch (error) {
      throw new PrivateDraftsKeptError(refused, error);
    }
    if (found.status !== "verified" || !readable(found.drafts))
      throw new PrivateDraftsKeptError(refused);
    return found.drafts;
  }

  // Save As keeps the original, so a saved draft stays in every later list.
  // Returns the saved drafts, or null when the person cancels.
  async function review(
    target: PrivateDraftTarget,
  ): Promise<ReadonlyMap<string, PrivateDraft> | null> {
    const saved = new Map<string, PrivateDraft>();
    const discarded = new Set<string>();
    let previous: "changed" | "unavailable" | null = null;
    for (;;) {
      const drafts = await inventory(target, "open");
      if (drafts.some(({ id }) => discarded.has(id))) throw new PrivateDraftsKeptError("uncertain");
      const waiting = drafts.filter((draft) => !same(saved.get(draft.id), draft));
      const draft = waiting[0];
      if (!draft) return saved;
      const action = await dependencies.choose({ draft, remaining: waiting.length, previous });
      if (action === "cancel") return null;
      previous = null;
      let status: PrivateDraftActionResult["status"];
      try {
        ({ status } = await dependencies.act(target, draft, action));
      } catch (error) {
        throw new PrivateDraftsKeptError("uncertain", error);
      }
      if (status === "saved" && action === "saveAs") saved.set(draft.id, draft);
      else if (status === "discarded" && action === "discard") discarded.add(draft.id);
      else if (status === "changed" || status === "unavailable") previous = status;
      else if (status !== "cancelled") throw new PrivateDraftsKeptError("uncertain");
    }
  }

  return {
    async begin(target, options) {
      const missing = target.attachmentId === null;
      let resume: () => void = () => undefined;
      if (!missing) {
        try {
          resume = await dependencies.fencePulls(target);
        } catch (error) {
          throw new PrivateDraftsKeptError("sync", error);
        }
      }
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        try {
          resume();
        } catch (error) {
          dependencies.onError(target.workspaceId, error);
        }
      };
      try {
        let settled: ReadonlyMap<string, PrivateDraft> = new Map();
        if (options.review && !missing) {
          const reviewed = await review(target);
          if (reviewed === null) {
            release();
            return null;
          }
          settled = reviewed;
        } else if ((await inventory(target, missing ? "missing" : "open")).length > 0) {
          throw new PrivateDraftsKeptError(missing ? "missing" : "present");
        }
        return {
          async assertSettled() {
            const drafts = await inventory(target, missing ? "missing" : "closed");
            if (
              drafts.length !== settled.size ||
              drafts.some((draft) => !same(settled.get(draft.id), draft))
            )
              throw new PrivateDraftsKeptError("changed");
          },
          release,
        };
      } catch (error) {
        release();
        throw error;
      }
    },
  };
}

/**
 * Whether a folder may hold private drafts, judged from the folder alone.
 * Only Windows makes them. True for anything but a real, empty folder.
 */
export async function mayHoldPrivateDrafts(
  rootPath: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (platform !== "win32") return false;
  const folder = join(rootPath, ".dohc", "engine", "private-pull");
  try {
    const entry = await lstat(folder);
    if (!entry.isDirectory() || entry.isSymbolicLink()) return true;
    return (await readdir(folder)).length > 0;
  } catch (error) {
    return errnoCode(error) !== "ENOENT";
  }
}

/** Without proof to read, a workspace that may hold private drafts stays listed. */
export const unprovenPrivateDraftGate: PrivateDraftRemovalGate = {
  async begin(target) {
    const assertSettled = async () => {
      if (await mayHoldPrivateDrafts(target.rootPath))
        throw new PrivateDraftsKeptError("unverified");
    };
    await assertSettled();
    return { assertSettled, release: () => undefined };
  },
};

/** The native question about one draft. Cancel is the default. */
export function createPrivateDraftChooser(dependencies: {
  showMessageBox(options: {
    type: "warning";
    message: string;
    detail: string;
    buttons: string[];
    defaultId: number;
    cancelId: number;
  }): Promise<{ response: number }>;
}) {
  const choices = ["cancel", "saveAs", "discard"] as const;
  return async ({
    draft,
    remaining,
    previous,
  }: {
    draft: PrivateDraft;
    remaining: number;
    previous: "changed" | "unavailable" | null;
  }): Promise<PrivateDraftChoice> => {
    const { response } = await dependencies.showMessageBox({
      type: "warning",
      message: `Review your private draft of ${draft.path}`,
      detail: [
        ...(previous === "changed" ? ["This draft changed, so nothing was done. Try again."] : []),
        ...(previous === "unavailable" ? ["dohc couldn't do that. The draft is still here."] : []),
        `Kept ${new Date(draft.keptAtMs).toLocaleString()}, ${formatSize(draft.bytes)}. ${
          remaining === 1
            ? "This is the last draft to review."
            : `${remaining} drafts are left to review.`
        }`,
        "Sync kept your version here when it changed the file. Before dohc takes this workspace off the list, save a copy somewhere else or discard the draft. The folder stays.",
      ].join("\n\n"),
      buttons: ["Cancel", "Save As…", "Discard…"],
      defaultId: 0,
      cancelId: 0,
    });
    return choices[response] ?? "cancel";
  };
}
