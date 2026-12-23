import { expect, it, vi } from "vitest";
import { createEndedCopies, type ShareStanding } from "./endedCopy";
import type { UnsentFiles } from "./endedCopyFiles";
import { createPhysicalWorkspaceRemoval } from "./physicalWorkspaceRemoval";
import type { RegistryEntry, ShareViewIdentity } from "./registryStore";
import { createWorkspaceAuthorityOwner } from "./workspaceAuthorityOwner";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const view = {
  shareId: "share-1",
  granterEmail: "alex@example.com",
  genericChatWritable: false,
  grantedSelector: { paths: ["itinerary.md"], versionId: null, access: "view" as const },
  relayUrl: "https://relay.example.test",
  recipientUserId: "user-sam",
  ended: true,
};
const copyId = "copy";

const files = (paths: string[] = [], rest: Partial<UnsentFiles> = {}): UnsentFiles => ({
  ...{ paths, recovery: [], complete: true },
  ...rest,
});

function harness(entry: Partial<RegistryEntry> = {}) {
  const row = {
    workspaceId: copyId,
    rootPath: "/files/Trip",
    kind: "personal",
    mode: "local-first",
    shareView: view,
    ...entry,
  } as RegistryEntry;
  const world = {
    rows: [row] as RegistryEntry[],
    standing: "removed" as ShareStanding,
    identity: "folder-1" as string | null,
    unsent: files(),
    typing: false,
    secrets: false,
    clock: 0,
    // Where the list's path led when the copy was opened.
    openedAt: null as string | null,
  };
  const find = (id: string) => world.rows.find((each) => each.workspaceId === id) ?? null;
  const calls: string[] = [];
  const owner = createWorkspaceAuthorityOwner<RegistryEntry, object>({
    findWorkspace: find,
    canonicalizeRoot: () => world.openedAt ?? row.rootPath,
    createState: () => ({}),
  });
  const removeWorkspace = vi.fn((id: string) => {
    calls.push("row");
    world.rows = world.rows.filter((each) => each.workspaceId !== id);
  });
  const removeDrafts = vi.fn(async () => {});
  const trashItem = vi.fn(async (path: string) => {
    calls.push(`trash ${path}`);
  });
  const remember = vi.fn(async () => {
    calls.push("remember");
    return true;
  });
  const drop = vi.fn(async () => {
    calls.push("drop");
  });
  const removeSecrets = vi.fn(async () => {
    calls.push("secrets");
  });
  const removed = vi.fn();
  const setShareView = vi.fn(async (id: string, shareView: ShareViewIdentity) => {
    calls.push(`mark ${shareView.detached ?? "none"}`);
    world.rows = world.rows.map((each) =>
      each.workspaceId === id ? { ...each, shareView } : each,
    );
  });
  const copies = createEndedCopies({
    findWorkspace: find,
    listWorkspaces: () => world.rows,
    shareStanding: async () => world.standing,
    folderIdentity: async () => world.identity,
    isInside: async (parent, child) => child.startsWith(`${parent}/`),
    unsentFiles: async () => world.unsent,
    hasTyping: async () => world.typing,
    hasSecrets: async () => world.secrets,
    removeSecrets,
    setShareView,
    currentBinding: (id) => owner.currentBinding(id),
    removePhysicalWorkspace: createPhysicalWorkspaceRemoval({
      retireBinding: (binding, retirement) => owner.retireBinding(binding, retirement),
      findWorkspace: find,
      removeWorkspace,
      removeDrafts,
      removeSecrets: async () => {},
      onError: vi.fn(),
    }),
    forgottenShareViews: { remember, drop },
    trashItem,
    removed,
    logError: vi.fn(),
    now: () => world.clock,
  });
  const token = async () => {
    const preview = await copies.preview({ copyId });
    if (!preview.ok) throw new Error(preview.reason);
    return { copyId, previewToken: preview.previewToken };
  };
  return {
    ...{ world, calls, copies, token, setShareView, removeWorkspace, removeDrafts },
    ...{ trashItem, remember, drop, removeSecrets, removed },
  };
}

const membership = {
  ...view,
  grantedSelector: { ...view.grantedSelector, paths: [], wholeWorkspace: true },
};

it.each([
  ["a workspace of the person's own", { shareView: undefined }, "removed", "not-ended"],
  ["a share that never ended", { shareView: { ...view, ended: false } }, "removed", "not-ended"],
  ["a share that is open again", {}, "open", "still-shared"],
  ["a server that can't be asked", {}, "unknown", "unverified"],
  [
    "an end the server recorded before, when it can't be asked now",
    { confirmedRemovedShares: [{ shareId: "share-1" }] },
    "unknown",
    "unverified",
  ],
  [
    "a damaged share record",
    { shareView: { ...view, grantedSelector: { paths: 1 } } },
    "removed",
    "unverified",
  ],
  ["a rebuild in progress", { shareView: { ...view, rebuild: {} } }, "removed", "busy"],
] as const)("refuses %s and touches nothing", async (_name, entry, standing, code) => {
  const h = harness(entry as unknown as Partial<RegistryEntry>);
  h.world.standing = standing;
  expect(await h.copies.preview({ copyId })).toMatchObject({ ok: false, code });
  expect(h.calls).toEqual([]);
});

it("names the folders that hold recovery copies", async () => {
  const h = harness({ shareView: membership } as unknown as Partial<RegistryEntry>);
  const copy = (name: string) => `.dohc/local/recovery/2026-12-01 10-00 UTC/${name}`;
  h.world.unsent = files([], {
    recovery: [copy("0001 a.md"), copy("0002 b.md"), ".dohc/engine/displaced/c"],
  });
  expect(await h.copies.preview({ copyId })).toMatchObject({
    ...{ ok: true, membership: true, unsentTotal: 0, recoveryCopies: 3 },
    recoveryFolders: [".dohc/local/recovery", ".dohc/engine/displaced"],
  });
});

it("refuses a folder that isn't the copy, or that holds another workspace", async () => {
  const h = harness();
  h.world.identity = null;
  expect(await h.copies.preview({ copyId })).toMatchObject({ ok: false, code: "folder" });
  h.world.identity = "folder-1";
  h.world.rows.push({ ...h.world.rows[0]!, workspaceId: "own", rootPath: "/files/Trip/Own" });
  expect(await h.copies.preview({ copyId })).toMatchObject({ ok: false, code: "folder" });
});

it("moves the whole folder to the trash once it is closed, then takes the row away", async () => {
  const h = harness();
  h.world.unsent = files(["mine.md"]);
  h.world.secrets = true;
  expect(await h.copies.preview({ copyId })).toMatchObject({ unsent: ["mine.md"], unsentTotal: 1 });
  expect(await h.copies.trash(await h.token())).toEqual({
    ok: true,
    name: "Trip",
    folder: "/files/Trip",
  });
  expect(h.calls).toEqual(["remember", "mark trash", "trash /files/Trip", "secrets", "row"]);
  expect(h.removeDrafts).not.toHaveBeenCalled();
  expect(h.removed).toHaveBeenCalledExactlyOnceWith(copyId);
});

it("keeps every file and moves only the copy's records", async () => {
  const base = await mkdtemp(join(tmpdir(), "dohc-ended-keep-"));
  try {
    await mkdir(join(base, ".dohc"));
    const h = harness({ rootPath: base });
    expect(await h.copies.keep(await h.token())).toMatchObject({ ok: true, folder: base });
    expect(h.calls).toEqual([
      ...["drop", "mark keep", `trash ${join(base, ".dohc")}`],
      ...["secrets", "row"],
    ]);
    expect(h.remember).not.toHaveBeenCalled();
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

it("needs a fresh token for this copy, and spends it", async () => {
  const h = harness();
  const input = await h.token();
  expect(await h.copies.trash({ copyId, previewToken: "guess" })).toMatchObject({
    code: "preview-changed",
  });
  h.world.clock = 10 * 60_000 + 1;
  expect(await h.copies.trash(input)).toMatchObject({ code: "preview-changed" });
  h.trashItem.mockRejectedValueOnce(new Error("in use"));
  const again = await h.token();
  expect(await h.copies.trash(again)).toMatchObject({ code: "failed" });
  expect(await h.copies.trash(again)).toMatchObject({ code: "preview-changed" });
  expect(h.world.rows).toHaveLength(1);
});

it.each([
  ["a new unsent file", { unsent: files(["late.md"]) }, "preview-changed"],
  ["a check that stopped early", { unsent: files([], { complete: false }) }, "preview-changed"],
  ["a new recovery copy", { unsent: files([], { recovery: ["r.md"] }) }, "preview-changed"],
  ["new typing", { typing: true }, "preview-changed"],
  ["new secrets", { secrets: true }, "preview-changed"],
  ["another folder in its place", { identity: "folder-2" }, "preview-changed"],
  ["a share that opened again", { standing: "open" }, "still-shared"],
  ["a server it can no longer ask", { standing: "unknown" }, "unverified"],
] as const)("stops at %s since the preview", async (_name, change, code) => {
  const h = harness();
  const input = await h.token();
  Object.assign(h.world, change);
  expect(await h.copies.trash(input)).toMatchObject({ ok: false, code });
  expect(h.calls).toEqual([]);
  expect(h.world.rows).toHaveLength(1);
});

it("stops at an unsent file the preview didn't reach", async () => {
  const h = harness();
  h.world.unsent = files([], { complete: false });
  const input = await h.token();
  h.world.unsent = files(["found later.md"]);
  expect(await h.copies.trash(input)).toMatchObject({ ok: false, code: "preview-changed" });
  expect(h.calls).toEqual([]);
});

it("moves nothing when the copy was opened in another folder", async () => {
  const h = harness();
  h.world.openedAt = "/files/Backup";
  expect(await h.copies.trash(await h.token())).toMatchObject({ ok: false, code: "folder" });
  expect(h.calls).toEqual([]);
  expect(h.world.rows).toHaveLength(1);
});

it("stops when the share resumes while the copy is closing", async () => {
  const h = harness();
  const input = await h.token();
  let looks = 0;
  Object.defineProperty(h.world, "identity", {
    get: () => {
      if ((looks += 1) > 1) h.world.rows[0]!.shareView = { ...view, ended: false } as never;
      return "folder-1";
    },
  });
  expect(await h.copies.trash(input)).toMatchObject({ ok: false, code: "preview-changed" });
  expect(h.calls).toEqual([]);
});

it("leaves a folder swapped while the copy was closing", async () => {
  const h = harness();
  const input = await h.token();
  let looks = 0;
  Object.defineProperty(h.world, "identity", {
    get: () => ((looks += 1) > 1 ? "folder-2" : "folder-1"),
  });
  expect(await h.copies.trash(input)).toMatchObject({ ok: false, code: "folder" });
  expect(h.calls).toEqual([]);
  expect(h.world.rows).toHaveLength(1);
});

it("keeps the copy and takes back its mark when the trash refuses it", async () => {
  const h = harness();
  h.trashItem.mockRejectedValueOnce(new Error("in use"));
  expect(await h.copies.trash(await h.token())).toMatchObject({ ok: false, code: "failed" });
  expect(h.calls).toEqual(["remember", "mark trash", "mark none"]);
  expect(h.world.rows[0]!.shareView).toEqual(view);
  expect(await h.copies.trash(await h.token())).toMatchObject({ ok: true });
});

it("moves nothing until the record of a copy for the trash is saved", async () => {
  const h = harness();
  h.remember.mockResolvedValueOnce(false);
  expect(await h.copies.trash(await h.token())).toMatchObject({ ok: false, code: "failed" });
  h.remember.mockRejectedValueOnce(new Error("disk is full"));
  expect(await h.copies.trash(await h.token())).toMatchObject({ ok: false, code: "failed" });
  expect(h.calls).toEqual([]);
  expect(h.world.rows[0]!.shareView).toEqual(view);
});

it.each(["trash", "keep"] as const)(
  "stops %s when the share opens again while the copy's record is being settled",
  async (action) => {
    const h = harness();
    const resume = async () => {
      h.world.rows[0]!.shareView = { ...view, ended: false } as never;
      return true;
    };
    h.remember.mockImplementationOnce(resume);
    h.drop.mockImplementationOnce(async () => void (await resume()));
    expect(await h.copies[action](await h.token())).toMatchObject({ code: "preview-changed" });
    expect(h.calls).toEqual([]);
    expect(h.world.rows[0]!.shareView).toEqual({ ...view, ended: false });
  },
);

it("clears an earlier mark for the trash before keeping the files changes the record", async () => {
  const h = harness({ shareView: { ...view, detached: "trash" } });
  h.setShareView.mockRejectedValueOnce(new Error("disk is full"));
  expect(await h.copies.keep(await h.token())).toMatchObject({ code: "failed" });
  expect(h.calls).toEqual([]);

  // The copy is an ordinary ended one again when only the new mark fails.
  h.drop.mockImplementationOnce(async () => {
    h.setShareView.mockRejectedValueOnce(new Error("disk is full"));
  });
  expect(await h.copies.keep(await h.token())).toMatchObject({ code: "failed" });
  expect(h.calls).toEqual(["mark none"]);
  expect(h.world.rows[0]!.shareView).toEqual(view);
});

it("says whether the copy left its share when saving its mark fails after the write", async () => {
  const h = harness();
  const written = h.setShareView.getMockImplementation()!;
  h.setShareView.mockImplementationOnce(async (id, next) => {
    await written(id, next);
    throw new Error("could not sync the folder");
  });
  expect(await h.copies.keep(await h.token())).toMatchObject({
    reason: expect.stringContaining("nothing changed"),
  });
  expect(h.world.rows[0]!.shareView).toEqual(view);

  h.setShareView.mockImplementationOnce(async (id, next) => {
    await written(id, next);
    h.setShareView.mockRejectedValueOnce(new Error("disk is full"));
    throw new Error("could not sync the folder");
  });
  expect(await h.copies.keep(await h.token())).toMatchObject({
    code: "failed",
    reason: expect.stringContaining("no longer belongs to the share"),
  });
  expect(h.world.rows[0]!.shareView).toMatchObject({ detached: "keep" });

  const other = harness();
  const saved = other.setShareView.getMockImplementation()!;
  other.setShareView.mockImplementationOnce(async (id, next) => {
    await saved(id, next);
    other.setShareView.mockRejectedValueOnce(new Error("disk is full"));
    throw new Error("could not sync the folder");
  });
  expect(await other.copies.trash(await other.token())).toMatchObject({
    code: "failed",
    reason: expect.stringContaining("until you restart dohc"),
  });
  expect(other.world.rows[0]!.shareView).toMatchObject({ detached: "trash" });
  expect([...h.trashItem.mock.calls, ...other.trashItem.mock.calls]).toEqual([]);
});

it("never gives kept files their record back, even when the trash refuses them later", async () => {
  const h = harness({ shareView: { ...view, detached: "keep" } });
  h.trashItem.mockRejectedValueOnce(new Error("in use"));
  expect(await h.copies.trash(await h.token())).toMatchObject({ ok: false, code: "failed" });
  expect(h.calls).toEqual(["drop", "mark keep"]);
  expect(h.world.rows[0]!.shareView).toMatchObject({ detached: "keep" });
});

it("undoes at startup the mark of a whole copy meant for the trash, and never that of kept files", async () => {
  const h = harness({ shareView: { ...view, detached: "trash" } });
  h.world.identity = null;
  await h.copies.restoreInterrupted();
  expect(h.world.rows[0]!.shareView).toMatchObject({ detached: "trash" });
  h.world.identity = "folder-1";
  await h.copies.restoreInterrupted();
  expect(h.world.rows[0]!.shareView).toEqual(view);

  const kept = harness({ shareView: { ...view, detached: "keep" } });
  await kept.copies.restoreInterrupted();
  expect(kept.world.rows[0]!.shareView).toMatchObject({ detached: "keep" });
});

it("says the files moved when only the row or the secrets stayed", async () => {
  const h = harness();
  h.removeWorkspace.mockImplementationOnce(() => {
    throw new Error("registry is read-only");
  });
  expect(await h.copies.trash(await h.token())).toMatchObject({
    ok: true,
    warning: expect.stringContaining("Remove from list"),
  });

  // The row stays, so the window keeps the warning and Remove from list can try again.
  const other = harness();
  other.world.secrets = true;
  other.removeSecrets.mockRejectedValueOnce(new Error("vault is busy"));
  expect(await other.copies.trash(await other.token())).toMatchObject({
    ok: true,
    warning: expect.stringContaining("secrets"),
  });
  expect(other.world.rows[0]!.shareView).toMatchObject({ ended: true, detached: "trash" });
  expect(other.removed).not.toHaveBeenCalled();
});

it("runs one removal of a copy at a time", async () => {
  const h = harness();
  const input = await h.token();
  let release = () => {};
  h.trashItem.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)));
  const first = h.copies.trash(input);
  await vi.waitFor(() => expect(h.trashItem).toHaveBeenCalledOnce());
  expect(await h.copies.keep(input)).toMatchObject({ code: "busy" });
  const forget = vi.fn(async () => {});
  await expect(h.copies.removeFromList(copyId, forget)).rejects.toThrow("already changing");
  expect(forget).not.toHaveBeenCalled();
  release();
  expect(await first).toMatchObject({ ok: true });
  expect(h.trashItem).toHaveBeenCalledOnce();
});
