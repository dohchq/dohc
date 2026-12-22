import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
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
  it("saves nothing for a damaged share view, one without its account or server, or a folder that is gone", async () => {
    const { file, workspace, scratch } = await setup();
    const store = createForgottenShareViews({ file });
    await store.remember(workspace, {
      ...shareView,
      grantedSelector: { paths: [], versionId: null, access: "edit" },
    });
    await store.remember(workspace, { ...shareView, recipientUserId: undefined });
    await store.remember(workspace, { ...shareView, relayUrl: undefined });
    await store.remember({ ...workspace, rootPath: join(scratch, "gone") }, shareView);
    await expect(readFile(file, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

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

  it("opens a share with whether it came from a share link, or leaves that unknown", async () => {
    for (const fromLink of [true, false, undefined]) {
      const { file, workspace, register, registered } = await setup();
      const store = createForgottenShareViews({ file });
      await store.remember(workspace, {
        ...shareView,
        ...(fromLink === undefined ? {} : { fromLink }),
      });
      await store.reopen(workspace, register);
      expect(registered[0]?.shareView?.fromLink, String(fromLink)).toBe(fromLink);
    }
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

  it("runs Open and Forget one at a time, so an open that waits can't bring back an older record", async () => {
    const { workspace } = await setup();
    const files = new Map<string, string>();
    let hold: Promise<void> | null = null;
    let release!: () => void;
    const store = createForgottenShareViews({
      file: "forgotten.json",
      identify: async () => "folder",
      readText: async (file) => {
        const text = files.get(file);
        if (text === undefined) throw Object.assign(new Error("no file"), { code: "ENOENT" });
        const wait = hold;
        hold = null;
        await wait;
        return text;
      },
      writeText: async (file, text) => {
        files.set(file, text);
      },
    });
    const edit = {
      ...shareView,
      grantedSelector: { ...shareView.grantedSelector, access: "edit" as const },
    };
    await store.remember(workspace, edit);
    hold = new Promise((resolve) => {
      release = resolve;
    });
    const registered: RegistryEntry[] = [];
    const opening = store.reopen(workspace, (entry) => {
      registered.push(entry);
    });
    const forgetting = store.remember(workspace, shareView);
    // A Forget that doesn't wait for the open would finish in this turn.
    await new Promise((resolve) => setImmediate(resolve));
    release();
    await Promise.all([opening, forgetting]);
    expect(registered.map((entry) => entry.shareView?.grantedSelector.access)).toEqual(["edit"]);
    expect(
      (JSON.parse(files.get("forgotten.json")!) as { forgotten: unknown[] }).forgotten,
    ).toEqual([expect.objectContaining({ grantedSelector: shareView.grantedSelector })]);
  });

  it("keeps the share registered when its record can't be removed", async () => {
    const { file, workspace, register, registered, saved } = await setup();
    await createForgottenShareViews({ file }).remember(workspace, shareView);
    const warn = vi.fn();
    const store = createForgottenShareViews({
      file,
      warn,
      writeText: async () => {
        throw new Error("disk full");
      },
    });
    const entry = await store.reopen(workspace, register);
    expect(entry.shareView).toMatchObject({ shareId: "share-1" });
    expect(registered).toEqual([entry]);
    expect(warn).toHaveBeenCalledOnce();
    expect(await saved()).toHaveLength(1);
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
