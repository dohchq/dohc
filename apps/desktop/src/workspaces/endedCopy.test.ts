import { expect, it, vi } from "vitest";
import { createEndedCopies, type ShareStanding } from "./endedCopy";
import type { UnsentFiles } from "./endedCopyFiles";
import { createPhysicalWorkspaceRemoval } from "./physicalWorkspaceRemoval";
import type { RegistryEntry } from "./registryStore";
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
    unsent: { paths: [], complete: true } as UnsentFiles,
    typing: false,
    secrets: false,
    clock: 0,
  };
  const find = (id: string) => world.rows.find((each) => each.workspaceId === id) ?? null;
  const calls: string[] = [];
  const owner = createWorkspaceAuthorityOwner<RegistryEntry, object>({
    findWorkspace: find,
    canonicalizeRoot: (path) => path,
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
  });
  const drop = vi.fn(async () => {
    calls.push("drop");
  });
  const removeSecrets = vi.fn(async () => {
    calls.push("secrets");
  });
  const removed = vi.fn();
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
    ...{ world, calls, copies, token, removeWorkspace, removeDrafts },
    ...{ trashItem, remember, drop, removeSecrets, removed },
  };
}

const membership = { ...view, grantedSelector: { ...view.grantedSelector, wholeWorkspace: true } };

it.each([
  ["a workspace of the person's own", { shareView: undefined }, "removed", "not-ended"],
  ["a share that never ended", { shareView: { ...view, ended: false } }, "removed", "not-ended"],
  ["a share that is open again", {}, "open", "still-shared"],
  ["a server that can't be asked", {}, "unknown", "unverified"],
  [
    "an earlier end of another share",
    { confirmedRemovedShares: [{ shareId: "share-0" }] },
    "unknown",
    "unverified",
  ],
  ["a rebuild in progress", { shareView: { ...view, rebuild: {} } }, "removed", "busy"],
] as const)("refuses %s and touches nothing", async (_name, entry, standing, code) => {
  const h = harness(entry as unknown as Partial<RegistryEntry>);
  h.world.standing = standing;
  expect(await h.copies.preview({ copyId })).toMatchObject({ ok: false, code });
  expect(h.calls).toEqual([]);
});

it("allows an end the server confirmed before, and says it wasn't checked now", async () => {
  const h = harness({
    shareView: membership,
    confirmedRemovedShares: [{ shareId: "share-1" }],
  } as unknown as Partial<RegistryEntry>);
  h.world.standing = "unknown";
  expect(await h.copies.preview({ copyId })).toMatchObject({
    ok: true,
    membership: true,
    checkedNow: false,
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
  h.world.unsent = { paths: ["mine.md"], complete: true };
  h.world.secrets = true;
  expect(await h.copies.preview({ copyId })).toMatchObject({ unsent: ["mine.md"], unsentTotal: 1 });
  expect(await h.copies.trash(await h.token())).toEqual({
    ok: true,
    name: "Trip",
    folder: "/files/Trip",
  });
  expect(h.calls).toEqual(["remember", "trash /files/Trip", "row", "secrets"]);
  expect(h.removeDrafts).not.toHaveBeenCalled();
  expect(h.removed).toHaveBeenCalledExactlyOnceWith(copyId);
});

it("keeps every file and moves only the copy's records", async () => {
  const base = await mkdtemp(join(tmpdir(), "dohc-ended-keep-"));
  try {
    await mkdir(join(base, ".dohc"));
    const h = harness({ rootPath: base });
    expect(await h.copies.keep(await h.token())).toMatchObject({ ok: true, folder: base });
    expect(h.calls).toEqual(["drop", `trash ${join(base, ".dohc")}`, "row"]);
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
  ["a new unsent file", { unsent: { paths: ["late.md"], complete: true } }, "preview-changed"],
  ["a check that stopped early", { unsent: { paths: [], complete: false } }, "preview-changed"],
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

it("keeps the copy and drops its new record when the trash refuses it", async () => {
  const h = harness();
  h.trashItem.mockRejectedValueOnce(new Error("in use"));
  expect(await h.copies.trash(await h.token())).toMatchObject({ ok: false, code: "failed" });
  expect(h.calls).toEqual(["remember", "drop"]);
  expect(h.world.rows).toHaveLength(1);
  expect(await h.copies.trash(await h.token())).toMatchObject({ ok: true });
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

  const other = harness();
  other.world.secrets = true;
  other.removeSecrets.mockRejectedValueOnce(new Error("vault is busy"));
  expect(await other.copies.trash(await other.token())).toMatchObject({
    ok: true,
    warning: expect.stringContaining("secrets"),
  });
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
