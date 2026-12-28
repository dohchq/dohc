import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  createPrivateDraftActions,
  PRIVATE_DRAFT_ACTION_MS,
  type PrivateDraft,
  type PrivateDraftActionsDependencies,
  type PrivateDraftEngine,
} from "./privateDraftActions";
import { draftEnrollment, type DraftSession } from "./privateDraftEnrollment";
import { createPrivateDraftReview } from "./privateDraftReview";
import { createTestScratch } from "./testTemp";

type Dependencies = PrivateDraftActionsDependencies<object>;

async function setup({ enroll = true } = {}) {
  const root = await createTestScratch("draft-actions-");
  const rootPath = join(root, "workspace");
  const enrollments = join(root, "enrollments");
  const destination = join(root, "out", "saved.md");
  await mkdir(rootPath);
  const serverUrl = "https://original.example";
  const owner = { serverUrl, userId: "a", email: "a@example.com", token: "session" };
  const session: DraftSession = {
    home: { workspaceId: "w", rootPath, remote: { serverUrl, ownerUserId: "a" } },
    binding: "a".repeat(64),
    generation: 1,
    attachmentId: Symbol("one"),
    credentials: owner,
  };
  if (enroll) await draftEnrollment(enrollments, () => session, "enroll");

  const window = { name: "one" };
  const authorities = new Map<object, unknown>([[window, Symbol("renderer")]]);
  const draft: PrivateDraft = { id: "engine-1", path: "docs/notes.md", keptAtMs: 5, bytes: 12 };
  const kept = { drafts: [draft], blocked: false };
  const clock = { now: 1_000 };
  const held = { barrier: false, account: false, engine: 0 };
  const calls: string[] = [];

  const engine = {
    privateDraftBinding: vi.fn(async () => ({ binding: session.binding })),
    privateDrafts: vi.fn(async ({ proof }: { proof: string | null }) =>
      proof
        ? { drafts: kept.drafts.map((entry) => ({ ...entry })), blocked: kept.blocked }
        : { drafts: [], blocked: kept.blocked || kept.drafts.length > 0 },
    ),
    preparePrivateDraft: vi.fn(async () => {
      calls.push(`prepare ${held.engine}`);
      return { ticket: "ticket" };
    }),
    finishPrivateDraft: vi.fn(async ({ commit }: { commit: boolean }) => {
      calls.push(`${commit ? "commit" : "abort"} ${held.engine}`);
      if (commit) expect(held).toMatchObject({ barrier: true, account: true });
    }),
    discardPrivateDraft: vi.fn(async () => {
      calls.push("discard");
      expect(held.account).toBe(true);
    }),
  } satisfies PrivateDraftEngine;

  const box = vi.fn<Dependencies["showMessageBox"]>(async () => ({ response: 1 }));
  const picker = vi.fn<Dependencies["showSaveDialog"]>(async () => ({
    canceled: false,
    filePath: destination,
  }));
  const dependencies: Dependencies = {
    enrollmentDirectory: () => enrollments,
    session: (workspaceId) => (workspaceId === "w" ? { ...session } : null),
    windowAuthority: (candidate) => authorities.get(candidate) ?? null,
    withEngine: async (_workspaceId, attachmentId, work) => {
      if (attachmentId !== session.attachmentId) throw new Error("retired");
      held.engine += 1;
      return await work(engine, () => undefined);
    },
    withAccountHeld: async (work) => {
      held.account = true;
      await work().finally(() => (held.account = false));
    },
    checkDestination: vi.fn(async () => "allowed" as const),
    withPublicationBarrier: async (_destination, publish) => {
      held.barrier = true;
      await publish().finally(() => (held.barrier = false));
    },
    saveFolder: async () => join(root, "out"),
    showMessageBox: box,
    showSaveDialog: picker,
    now: () => clock.now,
  };
  const actions = createPrivateDraftActions(dependencies);
  const first = async (from: object = window) => (await actions.list(from, "w")).drafts[0]!.id;
  const act = async (action: "saveAs" | "discard", id?: string) =>
    (await actions.act(window, "w", id ?? (await first()), action)).status;
  /** Changes that end an action wherever it is. */
  const switches: Record<string, () => unknown> = {
    account: () => {
      session.generation += 1;
      session.credentials = { ...owner, userId: "b" };
    },
    "sign-out": () => {
      session.generation += 1;
      session.credentials = null;
    },
    attachment: () => (session.attachmentId = Symbol("two")),
    window: () => authorities.set(window, Symbol("another renderer")),
    "closed window": () => authorities.delete(window),
  };
  return {
    ...{ actions, act, authorities, box, calls, clock, dependencies, destination, draft, engine },
    ...{ first, kept, owner, picker, rootPath, session, switches, window },
  };
}

const nothingSent = (engine: Awaited<ReturnType<typeof setup>>["engine"]) => {
  expect(engine.finishPrivateDraft).not.toHaveBeenCalledWith(
    expect.objectContaining({ commit: true }),
  );
  expect(engine.discardPrivateDraft).not.toHaveBeenCalled();
};

it("expires while the discard confirmation is open or an export is prepared", async () => {
  const { act, clock, box, engine } = await setup();
  box.mockImplementationOnce(async () => {
    clock.now += PRIVATE_DRAFT_ACTION_MS;
    return { response: 1 };
  });
  expect(await act("discard")).toBe("changed");
  engine.preparePrivateDraft.mockImplementationOnce(async () => {
    clock.now += PRIVATE_DRAFT_ACTION_MS;
    return { ticket: "stale" };
  });
  expect(await act("saveAs")).toBe("changed");
  nothingSent(engine);
  expect(engine.finishPrivateDraft).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ ticket: "stale", commit: false }),
  );
});

const SWITCHES = ["account", "sign-out", "attachment", "window", "closed window"];

it("lists drafts under its own ids, and never says that something else is kept", async () => {
  const { actions, draft, kept, window } = await setup();
  kept.blocked = true;
  const listed = await actions.list(window, "w");
  expect(listed).toEqual({
    drafts: [
      { ...draft, version: expect.any(String), id: expect.stringMatching(/^[a-f0-9]{32}$/u) },
    ],
  });
  // A refresh keeps the id that a click may already carry.
  expect(await actions.list(window, "w")).toEqual(listed);
  expect(await actions.list({}, "w")).toEqual({ drafts: [] });
  expect(await actions.list(window, "other")).toEqual({ drafts: [] });
});

it("lists nothing for another account, a signed-out one, or a folder it never enrolled", async () => {
  const { actions, owner, session, window } = await setup();
  for (const credentials of [null, { ...owner, userId: "b" }]) {
    session.credentials = credentials;
    expect(await actions.list(window, "w")).toEqual({ drafts: [] });
    expect(await actions.inventory(window, "w")).toMatchObject({ drafts: [], blocked: true });
  }
  const unenrolled = await setup({ enroll: false });
  expect(await unenrolled.actions.list(unenrolled.window, "w")).toEqual({ drafts: [] });
});

it("lists nothing when the account changes while it reads", async () => {
  const { actions, engine, switches, window } = await setup();
  engine.privateDrafts.mockImplementationOnce(async () => {
    switches.account!();
    return { drafts: [{ id: "x", path: "secret.md", keptAtMs: 1, bytes: 1 }], blocked: false };
  });
  expect(await actions.list(window, "w")).toEqual({ drafts: [] });
});

it("keeps the engine's error, which can name a file, out of the listing's", async () => {
  const { actions, engine, window } = await setup();
  engine.privateDrafts.mockRejectedValue(new Error("C:/secret/notes.md"));
  const error = await actions.list(window, "w").catch((caught: unknown) => caught);
  expect(error).toEqual(new Error("dohc could not check for kept copies. Try again."));
  expect((error as Error).cause).toBeUndefined();
});

it("prepares and publishes a copy once, on one engine session", async () => {
  const { act, box, calls, destination, engine, first, picker, window } = await setup();
  const id = await first();
  expect(await act("saveAs", id)).toBe("saved");
  // One session for the listing, one for the save.
  expect(calls).toEqual(["prepare 2", "commit 2"]);
  expect(engine.preparePrivateDraft).toHaveBeenCalledWith({
    proof: expect.stringMatching(/^[a-f0-9]{64}$/u),
    id: "engine-1",
    destination,
  });
  expect(picker.mock.calls[0]![0]).toBe(window);
  expect(picker.mock.calls[0]![1].defaultPath).toMatch(/[\\/]out[\\/]notes\.md$/u);
  expect(box).not.toHaveBeenCalled();
  expect(await act("saveAs", id)).toBe("changed");
  expect(picker).toHaveBeenCalledTimes(1);
});

it("refuses an id that is old, another window's, another workspace's or revoked", async () => {
  const { actions, authorities, clock, engine, first, picker, window } = await setup();
  const second = { name: "two" };
  authorities.set(second, Symbol("renderer two"));
  const status = async (from: object, workspaceId: string, id: string) =>
    (await actions.act(from, workspaceId, id, "saveAs")).status;
  expect(await status(second, "w", await first())).toBe("changed");
  expect(await status(window, "other", await first())).toBe("changed");
  expect(await status(window, "w", "engine-1")).toBe("changed");
  const late = await first();
  clock.now += PRIVATE_DRAFT_ACTION_MS;
  expect(await status(window, "w", late)).toBe("changed");
  const revoked = await first();
  actions.revokeAll();
  expect(await status(window, "w", revoked)).toBe("changed");
  expect(picker).not.toHaveBeenCalled();
  nothingSent(engine);
});

it("does nothing when a dialog is cancelled", async () => {
  const { act, box, engine, picker } = await setup();
  picker.mockResolvedValueOnce({ canceled: true, filePath: "" });
  expect(await act("saveAs")).toBe("cancelled");
  box.mockResolvedValueOnce({ response: 2 });
  expect(await act("discard")).toBe("cancelled");
  expect(engine.preparePrivateDraft).not.toHaveBeenCalled();
  nothingSent(engine);
});

it("asks before a discard, with Save As first and Cancel as the default", async () => {
  const { act, box, calls, engine } = await setup();
  expect(await act("discard")).toBe("discarded");
  expect(box.mock.calls[0]![0]).toMatchObject({
    message: "Discard this version of “docs/notes.md”?",
    detail: expect.stringContaining("dohc can’t restore this copy after you discard it"),
    buttons: ["Save As…", "Discard", "Cancel"],
    defaultId: 2,
    cancelId: 2,
  });
  expect(engine.discardPrivateDraft).toHaveBeenCalledWith({
    proof: expect.any(String),
    id: "engine-1",
  });
  calls.length = 0;
  box.mockResolvedValueOnce({ response: 0 });
  expect(await act("discard")).toBe("saved");
  expect(calls.map((call) => call.split(" ")[0])).toEqual(["prepare", "commit"]);
});

it.each(SWITCHES)("stops when the %s changes during a dialog", async (name) => {
  for (const action of ["saveAs", "discard"] as const) {
    const { act, box, destination, engine, picker, switches } = await setup();
    picker.mockImplementationOnce(async () => {
      switches[name]!();
      return { canceled: false, filePath: destination };
    });
    box.mockImplementationOnce(async () => {
      switches[name]!();
      return { response: 1 };
    });
    expect(await act(action)).toBe("changed");
    expect(engine.preparePrivateDraft).not.toHaveBeenCalled();
    nothingSent(engine);
  }
});

it.each(SWITCHES)(
  "drops the prepared copy when the %s changes before publication",
  async (name) => {
    const { act, calls, dependencies, engine, switches } = await setup();
    const hold = dependencies.withAccountHeld;
    dependencies.withAccountHeld = async (work) => {
      switches[name]!();
      await hold(work);
    };
    expect(await act("saveAs")).toBe("changed");
    expect(calls).toEqual(["prepare 2", "abort 2"]);
    nothingSent(engine);
  },
);

it.each(SWITCHES)("discards nothing when the %s changes before the commit", async (name) => {
  const { act, dependencies, engine, switches } = await setup();
  const hold = dependencies.withAccountHeld;
  dependencies.withAccountHeld = async (work) => {
    switches[name]!();
    await hold(work);
  };
  expect(await act("discard")).toBe("changed");
  nothingSent(engine);
});

it("stops when the draft, its proof or the folder is not what was listed", async () => {
  const changes: ((made: Awaited<ReturnType<typeof setup>>) => unknown)[] = [
    ({ kept }) => (kept.drafts = []),
    ({ kept, draft }) => (kept.drafts = [{ ...draft, bytes: 13 }]),
    ({ session }) => (session.binding = "b".repeat(64)),
    async ({ rootPath }) => {
      await rename(rootPath, `${rootPath}-old`);
      await mkdir(rootPath);
    },
  ];
  for (const change of changes) {
    const made = await setup();
    made.box.mockImplementationOnce(async () => {
      await change(made);
      return { response: 1 };
    });
    expect(await made.act("discard")).toBe("changed");
    nothingSent(made.engine);
  }
});

it("asks again for a folder that can't take the copy", async () => {
  const { act, box, dependencies, engine, picker } = await setup();
  vi.mocked(dependencies.checkDestination)
    .mockResolvedValueOnce("exists")
    .mockRejectedValueOnce(new Error("probe failed"));
  box.mockResolvedValue({ response: 0 });
  expect(await act("saveAs")).toBe("saved");
  expect(picker).toHaveBeenCalledTimes(3);
  expect(box.mock.calls.map(([options]) => options.message)).toEqual([
    "A file with this name is already there",
    "dohc can’t save this copy there",
  ]);
  vi.mocked(dependencies.checkDestination).mockResolvedValueOnce("refused");
  box.mockResolvedValueOnce({ response: 1 });
  expect(await act("saveAs")).toBe("cancelled");
  expect(engine.preparePrivateDraft).toHaveBeenCalledTimes(1);
});

it("reports that nothing happened when it stops before the commit", async () => {
  const { act, calls, dependencies, engine } = await setup();
  engine.preparePrivateDraft.mockRejectedValueOnce(new Error("busy"));
  expect(await act("saveAs")).toBe("unavailable");
  expect(calls).toEqual([]);
  // A destination the barrier refuses, and an abort that fails too.
  dependencies.withPublicationBarrier = async () => {
    throw new Error("a workspace is here now");
  };
  engine.finishPrivateDraft.mockRejectedValueOnce(new Error("gone"));
  expect(await act("saveAs")).toBe("unavailable");
  expect(engine.finishPrivateDraft).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ commit: false }),
  );
});

it("never sends an unconfirmed commit again, and says where to look", async () => {
  const { act, box, dependencies, destination, engine } = await setup();
  // A runner that runs its work again after a failure.
  const run = dependencies.withEngine;
  dependencies.withEngine = (workspaceId, attachmentId, work) =>
    run(workspaceId, attachmentId, work).catch(() => run(workspaceId, attachmentId, work));
  engine.finishPrivateDraft.mockRejectedValue(new Error(`lost ${destination}`));
  expect(await act("saveAs")).toBe("uncertain");
  expect(engine.finishPrivateDraft).toHaveBeenCalledTimes(1);
  expect(box).toHaveBeenCalledTimes(1);
  expect(box.mock.calls[0]![0].detail).toContain("“saved.md”");

  engine.discardPrivateDraft.mockRejectedValue(new Error("lost"));
  expect(await act("discard")).toBe("uncertain");
  expect(engine.discardPrivateDraft).toHaveBeenCalledTimes(1);
});

it("names no destination to an account that signed in during the commit", async () => {
  const { act, box, engine, switches } = await setup();
  engine.finishPrivateDraft.mockImplementationOnce(async () => {
    switches.account!();
    throw new Error("lost");
  });
  expect(await act("saveAs")).toBe("uncertain");
  expect(box).not.toHaveBeenCalled();
});

it("stays saved when only the cleanup after a confirmed commit fails", async () => {
  const { act, dependencies } = await setup();
  const barrier = dependencies.withPublicationBarrier;
  dependencies.withPublicationBarrier = async (destination, publish) => {
    await barrier(destination, publish);
    throw new Error("unlock failed");
  };
  expect(await act("saveAs")).toBe("saved");
});

it("refuses a publication that the barrier starts after it gave up", async () => {
  const { act, dependencies, engine } = await setup();
  let late: (() => Promise<void>) | undefined;
  dependencies.withPublicationBarrier = async (_destination, publish) => {
    late = publish;
    throw new Error("timed out");
  };
  expect(await act("saveAs")).toBe("unavailable");
  await late!();
  nothingSent(engine);
});

it("gives the Forget review the same actions and an exact last look", async () => {
  const { actions, box, draft, engine, kept, window } = await setup();
  const review = await actions.inventory(window, "w");
  expect(review).toMatchObject({ drafts: [{ path: draft.path }], blocked: false });
  expect(await actions.recheck("w")).toEqual({
    blocked: false,
    fingerprint: review.fingerprint,
  });
  // A Notices refresh leaves the review's ids alone.
  await actions.list(window, "w");
  box.mockImplementationOnce(async () => {
    kept.drafts = [draft, { ...draft, id: "engine-2" }];
    return { response: 1 };
  });
  expect(await actions.act(window, "w", review.drafts[0]!.id, "discard")).toEqual({
    status: "discarded",
  });
  const later = await actions.recheck("w", engine);
  expect(later.blocked).toBe(false);
  expect(later.fingerprint).not.toBe(review.fingerprint);
  kept.blocked = true;
  expect((await actions.inventory(window, "w")).blocked).toBe(true);
});

it("counts a Forget check that fails as blocked", async () => {
  const { actions, engine, window } = await setup();
  const failed = { blocked: true, fingerprint: null };
  engine.privateDrafts.mockRejectedValue(new Error("damaged"));
  expect(await actions.inventory(window, "w")).toEqual({ drafts: [], ...failed });
  expect(await actions.recheck("w")).toEqual(failed);
  expect(await actions.recheck("missing")).toEqual(failed);
  expect(await actions.inventory({}, "w")).toEqual({ drafts: [], ...failed });
});

it("lets a signed-out Forget through only when nothing is kept", async () => {
  const { actions, kept, session, window } = await setup();
  session.credentials = null;
  expect(await actions.inventory(window, "w")).toMatchObject({ drafts: [], blocked: true });
  kept.drafts = [];
  expect(await actions.inventory(window, "w")).toMatchObject({ drafts: [], blocked: false });
});

it("requires an enrolled home's engine inventory even when its private folder is missing", async () => {
  const { actions, session, window, dependencies, kept, rootPath } = await setup();
  const target = { workspaceId: "w", rootPath, attachmentId: session.attachmentId };
  const review = createPrivateDraftReview({
    actions,
    checkOriginals: async () => {
      throw new Error("no originals expected");
    },
    connected: () => false,
    directory: dependencies.enrollmentDirectory,
    window: () => window,
    generation: () => session.generation,
    current: () => true,
  });
  const check = () => review.list(target, "open");
  expect(await check()).toEqual({ status: "unverified" });
  kept.drafts = [];
  kept.blocked = true;
  expect(await check()).toEqual({ status: "unverified" });
  kept.blocked = false;
  expect(await check()).toEqual({ status: "verified", drafts: [] });
});
