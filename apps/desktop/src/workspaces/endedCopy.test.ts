import { expect, it, vi } from "vitest";
import { createEndedCopies, type ShareStanding } from "./endedCopy";
import type { UnsentFiles } from "./endedCopyFiles";
import { createPhysicalWorkspaceRemoval } from "./physicalWorkspaceRemoval";
import { PrivateDraftsKeptError, type PrivateDraftRemovalGate } from "./privateDraftLifecycle";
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

const files = (paths: string[] = []): UnsentFiles => ({ paths, recovery: [], complete: true });

function harness(entry: Partial<RegistryEntry> = {}, privateDrafts?: PrivateDraftRemovalGate) {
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
      privateDrafts,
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
    ...{ world, calls, copies, token, removeDrafts },
    ...{ trashItem, remember, removed },
  };
}

it.each([
  ["a workspace of the person's own", { shareView: undefined }, "removed", "not-ended"],
  ["a share that is open again", {}, "open", "still-shared"],
  ["a server that can't be asked", {}, "unknown", "unverified"],
] as const)("refuses %s and touches nothing", async (_name, entry, standing, code) => {
  const h = harness(entry as unknown as Partial<RegistryEntry>);
  h.world.standing = standing;
  expect(await h.copies.preview({ copyId })).toMatchObject({ ok: false, code });
  expect(h.calls).toEqual([]);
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
  ["new typing", { typing: true }, "preview-changed"],
  ["another folder in its place", { identity: "folder-2" }, "preview-changed"],
  ["a share that opened again", { standing: "open" }, "still-shared"],
] as const)("stops at %s since the preview", async (_name, change, code) => {
  const h = harness();
  const input = await h.token();
  Object.assign(h.world, change);
  expect(await h.copies.trash(input)).toMatchObject({ ok: false, code });
  expect(h.calls).toEqual([]);
  expect(h.world.rows).toHaveLength(1);
});

it("moves nothing when the copy was opened in another folder", async () => {
  const h = harness();
  h.world.openedAt = "/files/Backup";
  expect(await h.copies.trash(await h.token())).toMatchObject({ ok: false, code: "folder" });
  expect(h.calls).toEqual([]);
  expect(h.world.rows).toHaveLength(1);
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

it.each(["trash", "keep"] as const)(
  "moves nothing on %s when the closed copy has private drafts, and says why",
  async (action) => {
    const kept = new PrivateDraftsKeptError("changed");
    const release = vi.fn();
    const h = harness(
      {},
      { begin: async () => ({ assertSettled: () => Promise.reject(kept), release }) },
    );
    expect(await h.copies[action](await h.token())).toEqual({
      ok: false,
      code: "failed",
      reason: kept.message,
    });
    expect(h.calls).toEqual([]);
    expect(h.world.rows).toHaveLength(1);
    expect(release).toHaveBeenCalledOnce();
  },
);
