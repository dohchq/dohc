import { describe, expect, it } from "vitest";
import { EngineRequestError } from "@dohc/workspace-engine-client/daemon";
import { ShareUnavailableError } from "@dohc/workspace-contracts/relay";
import type { EngineYDocSessionReleaseOutcome } from "./engineYDocSessionOwner";
import {
  classifyShareViewRebuildError,
  closeLivePages,
  createShareViewRebuilds,
  LivePageUnkeptError,
  shareViewRebuildStop,
  type ShareViewRebuildAnswer,
  type ShareViewRebuildNotice,
  type ShareViewRebuildSteps,
} from "./shareViewRebuild";

type Reach = { signature: string; visibilitySignature: string };

class Unreachable extends Error {}
class Removed extends Error {}
class NotRebuilding extends Error {}

// One joined copy as main sees it: whether its window and engine sessions are
// open, what its view records, and what the engine's rebuild has done.
function copy(
  answers: Array<
    ShareViewRebuildAnswer<Reach> | Error | (() => Promise<ShareViewRebuildAnswer<Reach>>)
  >,
  listed: Reach[] = [{ signature: "r2", visibilitySignature: "v2" }],
) {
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
    slept: [] as number[],
    builtUnder: [] as Reach[],
    draftsRemoved: [] as string[],
    // How many installs fail before one lands, as a failed registry write does.
    installFails: 0,
    finishes: 0,
    // The engine's answer once it converged, which it gives again until finish.
    converged: undefined as ShareViewRebuildAnswer<Reach> | undefined,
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
    readReach: async () => (listed.length > 1 ? listed.shift()! : listed[0]!),
    rebuild: async (_id, rebuildId, reach) => {
      expect(state.held).toBe(true);
      expect(rebuildId).toBe(state.view.rebuild);
      if (state.manifest === "gone") throw new NotRebuilding();
      if (state.manifest === "converged" && state.converged) return state.converged;
      const next = answers.shift();
      if (next === undefined) throw new Error("no answer");
      if (next instanceof Error) throw next;
      const answer = typeof next === "function" ? await next() : next;
      state.builtUnder.push(reach);
      if (answer.state === "rebuilt") {
        state.manifest = "converged";
        state.converged = answer;
      }
      return answer;
    },
    // Like the engine: a rebuild already finished has nothing left to delete.
    finish: async (_id, _rebuildId, savedDrafts) => {
      state.finishes += 1;
      expect(state.manifest).not.toBe("closed");
      // Only once the view stored the result.
      expect(state.view.rebuild).toBeUndefined();
      state.manifest = "gone";
      state.draftsRemoved.push(...savedDrafts);
    },
    install: async (_id, rebuildId, result) => {
      if (state.installFails > 0) {
        state.installFails -= 1;
        throw new Error("the registry could not be written");
      }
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
    classify: (error) =>
      error instanceof Unreachable
        ? "unreachable"
        : error instanceof Removed
          ? "ended"
          : error instanceof NotRebuilding
            ? "finished"
            : "other",
    sleep: async (ms) => {
      state.slept.push(ms);
    },
  };
  return { state, rebuilds: createShareViewRebuilds(steps) };
}

const rebuilt = (
  reach: Reach,
  recovered = 0,
  savedDrafts: string[] = [],
): ShareViewRebuildAnswer<Reach> => ({
  state: "rebuilt",
  reach,
  recoveryFolder: recovered ? ".dohc/local/recovery/2026-11-16 10-00 UTC" : null,
  recovered,
  savedDrafts,
});

describe("rebuilding a joined copy", () => {
  it("reopens a clean copy under the reach it was rebuilt for", async () => {
    const { state, rebuilds } = copy([rebuilt({ signature: "r2", visibilitySignature: "v2" })]);
    await expect(rebuilds.run("w", "rebuild-1")).resolves.toEqual({
      kind: "rebuilt",
      recoveryFolder: null,
      recovered: 0,
    });
    expect(state).toMatchObject({
      open: true,
      held: false,
      manifest: "gone",
      view: { reach: { signature: "r2", visibilitySignature: "v2" }, rebuild: undefined },
    });
    expect(state.notices).toEqual([{ kind: "running" }, { kind: "clear" }]);
  });

  it("hands an ended membership back without reopening the copy", async () => {
    const { state, rebuilds } = copy([new Removed()]);
    await expect(rebuilds.run("w", "rebuild-1")).resolves.toEqual({ kind: "ended" });
    expect(state).toMatchObject({ open: false, held: false, view: { rebuild: "rebuild-1" } });
    expect(state.notices).toEqual([{ kind: "running" }, { kind: "ended" }]);
    expect(shareViewRebuildStop({ kind: "ended" })).toEqual({
      reason: "ended",
      detail:
        "Your membership ended. This copy stays on this computer. Ask the owner to invite you again to keep working in it.",
    });
  });

  // Main closes every joined live page of the copy and waits for each. A page
  // whose unsent edits could not be kept stops the close: nothing is rebuilt,
  // and Try again closes the pages again.
  it("stops the close with Try again when a live page can't keep its draft", async () => {
    const { state } = copy([rebuilt({ signature: "r2", visibilitySignature: "v2" })]);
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

describe("what stopped a rebuild", () => {
  const refused = (code: string, message: string) =>
    new EngineRequestError(
      1,
      { code, message, retry: "no" } as ConstructorParameters<typeof EngineRequestError>[1],
      "share.view.rebuild",
    );

  it("ends a membership the relay no longer has", () => {
    expect(classifyShareViewRebuildError(new ShareUnavailableError())).toBe("ended");
    expect(classifyShareViewRebuildError(refused("SHARE_UNAVAILABLE", "share-unavailable"))).toBe(
      "ended",
    );
  });
});
