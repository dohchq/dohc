import { describe, expect, it } from "vitest";
import type { EngineYDocSessionReleaseOutcome } from "./engineYDocSessionOwner";
import {
  closeLivePages,
  createShareViewRebuilds,
  LivePageUnkeptError,
  shareViewRebuildStop,
  type ShareViewRebuildAnswer,
  type ShareViewRebuildNotice,
  type ShareViewRebuildSteps,
} from "./shareViewRebuild";

type Reach = { signature: string; visibilitySignature: string };

// One joined copy as main sees it: whether its window and engine sessions are
// open, what its view records, and what the engine's rebuild has done.
function copy(recoveryFolder: string | null = null) {
  const state = {
    open: true,
    held: false,
    view: {
      reach: { signature: "r1", visibilitySignature: "v1" } as Reach,
      rebuild: "rebuild-1" as string | undefined,
      saved: undefined as { folder: string; count: number } | undefined,
    },
    manifest: "closed" as "closed" | "converged" | "gone",
    notices: [] as ShareViewRebuildNotice[],
  };
  const steps: ShareViewRebuildSteps<Reach> = {
    hold: async () => {
      const reopen = state.open;
      state.held = true;
      state.open = false;
      return { reopen };
    },
    release: async (_id, reopen) => {
      state.held = false;
      if (reopen) state.open = true;
    },
    readReach: async () => ({ signature: "r2", visibilitySignature: "v2" }),
    rebuild: async (_id, rebuildId, reach) => {
      expect(state.held).toBe(true);
      expect(rebuildId).toBe(state.view.rebuild);
      expect(state.manifest).toBe("closed");
      state.manifest = "converged";
      return rebuilt(reach, recoveryFolder);
    },
    // Like the engine: a rebuild already finished has nothing left to delete.
    finish: async (_id, _rebuildId, savedDrafts) => {
      expect(state.manifest).not.toBe("closed");
      // Only once the view stored the result.
      expect(state.view.rebuild).toBeUndefined();
      expect(state.view.saved?.folder ?? null).toBe(recoveryFolder);
      expect(savedDrafts).toEqual(recoveryFolder ? ["draft-1"] : []);
      state.manifest = "gone";
    },
    install: async (_id, rebuildId, result) => {
      if (state.view.rebuild === rebuildId) {
        state.view = {
          reach: result?.reach ?? state.view.reach,
          rebuild: undefined,
          saved: result?.recovered ?? undefined,
        };
      }
    },
    notice: (_id, notice) => {
      state.notices.push(notice);
    },
    classify: () => "other",
    sleep: async () => undefined,
  };
  return { state, rebuilds: createShareViewRebuilds(steps) };
}

const rebuilt = (
  reach: Reach,
  recoveryFolder: string | null = null,
): ShareViewRebuildAnswer<Reach> => ({
  state: "rebuilt",
  reach,
  recoveryFolder,
  recovered: recoveryFolder ? 2 : 0,
  savedDrafts: recoveryFolder ? ["draft-1"] : [],
});

describe("rebuilding a joined copy", () => {
  it("stores the recovery notice before finishing the saved drafts", async () => {
    const folder = ".dohc/local/recovery/copy";
    const { state, rebuilds } = copy(folder);
    await rebuilds.run("w", "rebuild-1");
    expect(state.view.saved).toEqual({ folder, count: 2 });
    expect(state.manifest).toBe("gone");
  });

  it("reopens a clean copy under the reach it was rebuilt for", async () => {
    const { state, rebuilds } = copy();
    await expect(rebuilds.run("w", "rebuild-1")).resolves.toEqual({
      kind: "rebuilt",
    });
    expect(state).toMatchObject({
      open: true,
      held: false,
      manifest: "gone",
      view: {
        reach: { signature: "r2", visibilitySignature: "v2" },
        rebuild: undefined,
        saved: undefined,
      },
    });
    expect(state.notices).toEqual([{ kind: "running" }, { kind: "clear" }]);
  });

  // Main closes every joined live page of the copy and waits for each. A page
  // whose unsent edits could not be kept stops the close: nothing is rebuilt,
  // and Try again closes the pages again.
  it("stops the close with Try again when a live page can't keep its draft", async () => {
    const { state } = copy();
    const unwritable = new Error("EACCES: the draft folder refused the write");
    let pages: EngineYDocSessionReleaseOutcome[] = [
      { kind: "released" },
      { kind: "failed", error: unwritable },
    ];
    let rebuiltCalls = 0;
    const rebuilds = createShareViewRebuilds<Reach>({
      hold: async () => {
        state.held = true;
        try {
          await closeLivePages(async () => pages);
        } catch (error) {
          state.held = false;
          throw error;
        }
        return { reopen: true };
      },
      release: async () => {
        state.held = false;
      },
      readReach: async () => state.view.reach,
      rebuild: async (_id, _rebuildId, reach) => {
        rebuiltCalls += 1;
        return rebuilt(reach);
      },
      finish: async () => undefined,
      install: async () => undefined,
      notice: (_id, notice) => {
        state.notices.push(notice);
      },
      classify: () => "other",
      sleep: async () => undefined,
    });
    const stopped = await rebuilds.run("w", "rebuild-1");
    expect(stopped).toMatchObject({ kind: "failed", error: expect.any(LivePageUnkeptError) });
    expect(rebuiltCalls).toBe(0);
    expect(state.held).toBe(false);
    const notice = state.notices.at(-1);
    expect(shareViewRebuildStop(notice!)).toEqual({
      reason: "failed",
      detail:
        "dohc could not keep the unsent edits of a page you had open, so access is not updated yet. Your edits are still open in dohc.",
    });

    pages = [{ kind: "released" }];
    await expect(rebuilds.run("w", "rebuild-1")).resolves.toMatchObject({ kind: "rebuilt" });
    expect(rebuiltCalls).toBe(1);
  });
});
