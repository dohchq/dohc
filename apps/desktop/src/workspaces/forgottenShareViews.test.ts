import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestScratch } from "./testTemp";
import { createForgottenShareViews } from "./forgottenShareViews";
import type { RegistryEntry, ShareViewIdentity } from "./registryStore";

const shareView: ShareViewIdentity = {
  shareId: "share-1",
  granterEmail: "alex@example.com",
  sharerName: "Alex",
  subjectName: "Trip",
  genericChatWritable: true,
  grantedSelector: { paths: ["itinerary.md"], versionId: null, access: "comment" },
  relayUrl: "https://relay.example.test",
  recipientUserId: "user-sam",
};

async function setup() {
  const scratch = await createTestScratch("forgotten-share-views-");
  const file = join(scratch, "profile", "forgotten-share-views.json");
  const rootPath = join(scratch, "trip");
  await mkdir(rootPath);
  const workspace = {
    workspaceId: "trip",
    rootPath,
    kind: "personal" as const,
    mode: "local-first" as const,
  };
  const registered: RegistryEntry[] = [];
  const register = (entry: RegistryEntry) => {
    registered.push(entry);
  };
  const saved = async () =>
    (JSON.parse(await readFile(file, "utf8")) as { forgotten: unknown[] }).forgotten;
  return { scratch, file, rootPath, workspace, registered, register, saved };
}

describe("forgotten share views", () => {
  it("opens an ended share ended, with the content its pulls skipped", async () => {
    const { file, workspace, register, registered } = await setup();
    const skippedOps = {
      ops: [
        {
          originId: "origin",
          originSeq: 4,
          opKind: "write",
          code: "outside_grant",
          detail: "notes.md",
          atMs: 1,
        },
      ],
      more: 1,
      counted: ["origin\u00004", "origin\u00005"],
      generation: 2,
      acknowledgedGeneration: 1,
      inexact: true,
      lastUncountedBatch: ["origin\u00006"],
    };
    const store = createForgottenShareViews({ file });
    await store.remember(workspace, { ...shareView, ended: true, skippedOps });
    await store.reopen(workspace, register);
    expect(registered[0]?.shareView).toMatchObject({ shareId: "share-1", ended: true, skippedOps });
  });

  // Without the reach it was built under, the next refresh would take the
  // listed reach as a first one and never rebuild a copy whose visible items
  // changed while it was forgotten.
  it("opens a membership with the reach its copy was built under", async () => {
    const { file, workspace, register, registered, saved } = await setup();
    const membership: ShareViewIdentity = {
      ...shareView,
      grantedSelector: { paths: [], versionId: null, access: "view", wholeWorkspace: true },
      reach: {
        signature: "sig-1",
        visibilitySignature: "vis-1",
        rootLevel: "view",
        groupDefault: "view",
        groups: [],
        folders: [{ path: "team", level: "edit" }],
      },
    };
    const store = createForgottenShareViews({ file });
    await store.remember(workspace, membership);
    await store.reopen(workspace, register);
    expect(registered[0]?.shareView?.reach).toEqual(membership.reach);

    // A record whose reach dohc can't read matches nothing, so the folder
    // opens as it is.
    await store.remember(workspace, membership);
    const [record] = (await saved()) as [Record<string, unknown>];
    await writeFile(
      file,
      JSON.stringify({ version: 1, forgotten: [{ ...record, reach: { signature: "sig-1" } }] }),
    );
    expect(await store.reopen(workspace, register)).toEqual(workspace);
  });

  it("doesn't open a folder that may hold private drafts as a share, and keeps its record", async () => {
    const { file, workspace, register, registered, saved } = await setup();
    let answer: () => Promise<boolean> = async () => true;
    const store = createForgottenShareViews({ file, holdsPrivateDrafts: () => answer() });
    await store.remember(workspace, shareView);
    await expect(store.reopen(workspace, register)).rejects.toThrow("private drafts");
    answer = async () => Promise.reject(new Error("unreadable"));
    await expect(store.reopen(workspace, register)).rejects.toThrow("private drafts");
    expect(registered).toEqual([]);
    expect(await saved()).toHaveLength(1);
    answer = async () => false;
    await store.reopen(workspace, register);
    expect(registered[0]?.shareView).toMatchObject({ shareId: "share-1" });
  });

  it("opens the person's own folder again with its private drafts", async () => {
    const { file, workspace, register, registered } = await setup();
    const store = createForgottenShareViews({ file, holdsPrivateDrafts: async () => true });
    await store.reopen(workspace, register);
    expect(registered).toEqual([workspace]);
  });

  it("keeps the record when registering fails", async () => {
    const { file, workspace, saved } = await setup();
    const store = createForgottenShareViews({ file });
    await store.remember(workspace, shareView);
    await expect(
      store.reopen(workspace, () => {
        throw new Error("Folder is already attached");
      }),
    ).rejects.toThrow("already attached");
    expect(await saved()).toHaveLength(1);
  });
});
