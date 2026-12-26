import { EngineRequestError } from "@dohc/workspace-engine-client/daemon";
import { describe, expect, it, vi } from "vitest";
import { readOwnerDraftState } from "./ownerDraftRead";

const binding = (objectId: string, currentPath: string) => ({
  workspaceId: "workspace",
  mainVersionId: "main",
  objectId,
  lineageClaimId: "a".repeat(64),
  currentPath,
  selectorPaths: [currentPath],
  restoreFenceGeneration: 0,
});
const draft = (
  objectId: string,
  currentPath: string,
  revision = 1,
  state: "active" | "quarantined" | null = "active",
) => ({
  binding: binding(objectId, currentPath),
  relayDatabaseNamespace: "relay",
  revision,
  acceptedCursor: 0,
  nativeHeadSequence: 1,
  nativeUnsettled: true,
  outboxId: `outbox-${objectId}`,
  pendingBytes: 10,
  state,
});
const cursor = (objectId: string) => ({
  mainVersionId: "main",
  objectId,
  lineageClaimId: "a".repeat(64),
});
const main = async () => "main";

function client(pages: ReturnType<typeof draft>[][]) {
  return {
    ownerYDocListDrafts: vi.fn(
      async (_request: unknown, input: { after: { objectId: string } | null }) => {
        const index =
          input.after === null
            ? 0
            : pages.findIndex((page) => page.at(-1)?.binding.objectId === input.after!.objectId) +
              1;
        const page = pages[index]!;
        return {
          drafts: page,
          next: index + 1 < pages.length ? cursor(page.at(-1)!.binding.objectId) : null,
        };
      },
    ),
    ownerYDocOpenDraft: vi.fn(
      async (
        _request: unknown,
        input: { binding: { objectId: string }; expectedRevision: number },
      ) => ({
        draft: draft(input.binding.objectId, "unused", input.expectedRevision),
        initialUpdate: Buffer.from(`${input.binding.objectId}@${input.expectedRevision}`),
      }),
    ),
  };
}

describe("readOwnerDraftState", () => {
  it("opens the draft at the path, on whichever page lists it", async () => {
    const engine = client([
      [draft("a", "a.md"), draft("b", "b.md")],
      [draft("plan", "notes/plan.md", 3)],
    ]);
    const state = await readOwnerDraftState(engine as never, "handle", "notes/plan.md", main);
    expect(Buffer.from(state!).toString()).toBe("plan@3");
    expect(engine.ownerYDocListDrafts).toHaveBeenCalledTimes(2);
    expect(engine.ownerYDocOpenDraft).toHaveBeenCalledWith(
      expect.anything(),
      { binding: binding("plan", "notes/plan.md"), expectedRevision: 3 },
      undefined,
    );
  });

  it.each(["request queue busy", "owner delivery capacity"])(
    "propagates a draft list failure after a successful page (%s)",
    async (message) => {
      const engine = client([[draft("first", "one.md")], [draft("plan", "plan.md")]]);
      const failure = new EngineRequestError(2, {
        code: "OVERLOADED",
        message,
        retry: "no",
      });
      engine.ownerYDocListDrafts
        .mockResolvedValueOnce({
          drafts: [draft("first", "one.md")],
          next: cursor("first"),
        })
        .mockRejectedValueOnce(failure);
      await expect(readOwnerDraftState(engine as never, "handle", "plan.md", main)).rejects.toBe(
        failure,
      );
      expect(engine.ownerYDocOpenDraft).not.toHaveBeenCalled();
    },
  );

  it.each([
    new TypeError("Private live application transport is not configured."),
    new EngineRequestError(1, {
      code: "FORBIDDEN",
      message: "this engine hosts live editing, so it cannot also run owner calls",
      retry: "no",
    }),
    new EngineRequestError(1, {
      code: "OVERLOADED",
      message: "owner delivery capacity",
      retry: "no",
    }),
  ])("reads the file without owner delivery ($message)", async (error) => {
    const engine = client([]);
    engine.ownerYDocListDrafts.mockRejectedValueOnce(error);
    expect(await readOwnerDraftState(engine as never, "handle", "plan.md", main)).toBeNull();
    expect(engine.ownerYDocOpenDraft).not.toHaveBeenCalled();
  });

  it.each([
    new TypeError("Invalid draft page."),
    new EngineRequestError(1, { code: "FORBIDDEN", message: "workspace unavailable", retry: "no" }),
    new EngineRequestError(1, { code: "OVERLOADED", message: "request queue busy", retry: "no" }),
  ])("propagates a failed first page ($message)", async (error) => {
    const engine = client([]);
    engine.ownerYDocListDrafts.mockRejectedValueOnce(error);
    await expect(readOwnerDraftState(engine as never, "handle", "plan.md", main)).rejects.toBe(
      error,
    );
  });

  it("leaves the file as the text of a frozen draft or a fork", async () => {
    const frozen = client([[draft("plan", "plan.md", 1, "quarantined")]]);
    expect(await readOwnerDraftState(frozen as never, "handle", "plan.md", main)).toBeNull();
    const forked = client([[draft("plan", "plan.md")]]);
    expect(
      await readOwnerDraftState(forked as never, "handle", "plan.md", async () => "fork"),
    ).toBeNull();
    for (const engine of [frozen, forked]) expect(engine.ownerYDocOpenDraft).not.toHaveBeenCalled();
  });
});
