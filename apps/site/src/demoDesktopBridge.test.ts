// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_USER_SETTINGS } from "../../desktop/src/settings/userSettings";
import {
  answerDemoJoinedLane,
  configureDemoDesktopBridge,
  demoExplorerMenu,
  demoLinkEdges,
  demoUserSettings,
  resolveDemoWorkspaceAssetUrl,
  searchDemoDocuments,
  type DemoBridgeDocument,
} from "./demoDesktopBridge";

const documents: DemoBridgeDocument[] = [
  {
    path: "projects/launch.md",
    title: "Launch work",
    body: "## Checklist\nworkflow work WORK",
  },
  {
    path: "research/notes.md",
    title: "Research",
    body: "## Findings\nwork",
  },
];

describe("demoLinkEdges", () => {
  it("links each page to the pages its [[links]] name, in order, skipping links to no page", () => {
    const pages: DemoBridgeDocument[] = [
      {
        path: "Trip plan.md",
        title: "Trip plan",
        body: "Type **[[** to link.\n## Days\n[[Day 1]], [[Budget|money]], [[Nowhere]]",
      },
      { path: "Days/Day 1.md", title: "Day 1", body: "Back to [[Trip plan#Days]]" },
      { path: "Budget.md", title: "Budget", body: "" },
    ];
    expect(demoLinkEdges(pages)).toEqual([
      { source: "Trip plan.md", target: "Days/Day 1.md", kind: "wikilink", ordinal: 0 },
      { source: "Trip plan.md", target: "Budget.md", kind: "wikilink", ordinal: 1 },
      { source: "Days/Day 1.md", target: "Trip plan.md", kind: "wikilink", ordinal: 0 },
    ]);
  });
});

describe("searchDemoDocuments", () => {
  it("honors regex and case sensitivity", () => {
    expect(
      searchDemoDocuments(documents, {
        query: "^## [A-Z]",
        regex: true,
        caseSensitive: true,
      }).map((entry) => entry.preview),
    ).toEqual(["## Checklist", "## Findings"]);
  });
});

describe("answerDemoJoinedLane", () => {
  it("answers exactly the wire ids the caller named", () => {
    expect(answerDemoJoinedLane(["wire-general", "wire-projects"])).toEqual([
      { channelWireId: "wire-general", joined: null },
      { channelWireId: "wire-projects", joined: null },
    ]);
  });

  it("answers no grant, which is what makes an owned local channel writable", () => {
    // null is "asked, and this workspace holds no grant". Absent would be
    // "nobody asked", and that fails closed.
    const [answer] = answerDemoJoinedLane(["wire-general"]);
    expect(answer).toHaveProperty("joined", null);
  });
});

describe("demoExplorerMenu", () => {
  const fixed = ["trip-planner/index.html", "guests/dataset.json"];
  const rows = (input: Parameters<typeof demoExplorerMenu>[0]) =>
    demoExplorerMenu(input, fixed).map((entry) => (entry.kind === "item" ? entry.label : "—"));

  it("offers the desktop's rows the demo can run, and no others", () => {
    expect(rows({ kind: "file", surface: "files", path: "Budget.md", pinned: false })).toEqual([
      "Rename",
      "Pin",
      "—",
      "Delete",
    ]);
    expect(rows({ kind: "folder", surface: "files", path: "Days", pinned: true })).toEqual([
      "New page",
      "New folder",
      "—",
      "Rename",
      "Unpin",
      "—",
      "Delete",
    ]);
    expect(rows({ kind: "root", surface: "files", pinned: false })).toEqual([
      "New page",
      "New folder",
    ]);
    expect(rows({ kind: "root", surface: "home", pinned: false })).toEqual(["New page"]);
    expect(
      rows({ kind: "file", surface: "files", path: "Budget.md", pinned: false, count: 2 }),
    ).toEqual(["Pin 2 items", "—", "Delete 2 items"]);
  });
});

describe("a delete's Undo", () => {
  function bridgeWith(paths: string[]) {
    const restore = vi.fn();
    configureDemoDesktopBridge({
      documents: paths.map((path) => ({ path, title: path, body: "" })),
      folders: [],
      fixedPaths: [],
      createFile: () => undefined,
      createFolder: () => undefined,
      movePath: () => undefined,
      deletePath: () => restore,
    });
    const bridge = window.dohcDesktop!;
    const listed = async () =>
      (await bridge.linksEdges({ workspaceId: "marketing-demo" } as never)).files.map(
        (file) => file.path,
      );
    return { bridge, restore, listed };
  }

  it("puts a deleted folder back once, and names no trash", async () => {
    const { bridge, restore, listed } = bridgeWith(["Budget.md", "Days/Day 1.md"]);
    const deleted = await bridge.deleteWorkspacePath({
      workspaceId: "marketing-demo",
      relativePath: "Days",
    });
    expect(deleted).toEqual({ operationId: expect.any(String), undo: { available: true } });
    expect(deleted).not.toHaveProperty("trashed");
    expect(await listed()).toEqual(["Budget.md"]);

    const undo = () =>
      bridge.undoHistoryOperation({
        workspaceId: "marketing-demo",
        operationId: deleted.operationId!,
      });
    await expect(undo()).resolves.toMatchObject({ ok: true, restored: ["Days"] });
    expect(restore).toHaveBeenCalledOnce();
    expect(await listed()).toEqual(["Budget.md", "Days/Day 1.md"]);
    await expect(undo()).resolves.toMatchObject({ ok: false });
    expect(restore).toHaveBeenCalledOnce();
  });

  it("refuses while something new holds the path, and runs once it is gone", async () => {
    const { bridge, restore } = bridgeWith(["Budget.md"]);
    const workspaceId = "marketing-demo";
    const { operationId } = await bridge.deleteWorkspacePath({
      workspaceId,
      relativePath: "Budget.md",
    });
    await bridge.createWorkspaceFile({ workspaceId, relativePath: "Budget.md", initialText: "" });
    const undo = () => bridge.undoHistoryOperation({ workspaceId, operationId: operationId! });
    await expect(undo()).resolves.toEqual({
      ok: false,
      reason: expect.any(String),
      refusal: { code: "old-path-occupied", path: "Budget.md" },
    });
    expect(restore).not.toHaveBeenCalled();

    await bridge.deleteWorkspacePath({ workspaceId, relativePath: "Budget.md" });
    await expect(undo()).resolves.toMatchObject({ ok: true });
    expect(restore).toHaveBeenCalledOnce();
  });
});

describe("copying a picture", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("gives the copy the same bytes, and refuses a source that is not there", async () => {
    const held = new Map<string, BlobPart[]>();
    vi.stubGlobal(
      "Blob",
      class {
        constructor(readonly parts: BlobPart[]) {}
      },
    );
    vi.stubGlobal(
      "URL",
      Object.assign(class extends URL {}, {
        createObjectURL: (blob: { parts: BlobPart[] }) => {
          const url = `blob:demo/${held.size}`;
          held.set(url, blob.parts);
          return url;
        },
        revokeObjectURL: (url: string) => held.delete(url),
      }),
    );
    vi.stubGlobal("fetch", async (url: string) => ({
      arrayBuffer: async () => held.get(url)![0],
    }));
    configureDemoDesktopBridge({
      documents: [],
      folders: [],
      fixedPaths: [],
      createFile: () => undefined,
      createFolder: () => undefined,
      movePath: () => undefined,
      deletePath: () => () => undefined,
    });
    const bridge = window.dohcDesktop!;
    const workspaceId = "marketing-demo";
    const bytes = new Uint8Array([1, 2, 3]);
    await bridge.writeWorkspaceAsset({ workspaceId, relativePath: "a.png", bytes });
    await bridge.writeWorkspaceAsset({ workspaceId, relativePath: "b.png", copyOf: "a.png" });

    const copy = held.get(resolveDemoWorkspaceAssetUrl("b.png")!)![0] as ArrayBuffer;
    expect([...new Uint8Array(copy)]).toEqual([1, 2, 3]);
    await expect(
      bridge.writeWorkspaceAsset({ workspaceId, relativePath: "c.png", copyOf: "gone.png" }),
    ).rejects.toThrow("gone.png");
  });
});

describe("a send that names its ids", () => {
  it("keeps the thread and message ids the composer chose, and says the session is settled", async () => {
    configureDemoDesktopBridge({
      documents: [],
      folders: [],
      fixedPaths: [],
      createFile: () => undefined,
      createFolder: () => undefined,
      movePath: () => undefined,
      deletePath: () => () => undefined,
    });
    const bridge = window.dohcDesktop!;
    const workspaceId = "marketing-demo";
    await expect(bridge.cloudStatus({})).resolves.toMatchObject({ settled: true });
    const channel = (await bridge.listChatChannels({ workspaceId })).channels[0]!;
    const threadId = "thread-0f8fad5b-d9cb-469f-a165-70867728950e";
    const started = await bridge.startChannelThread({
      workspaceId,
      channelId: channel.id,
      threadId,
      messageId: "message-0f8fad5b-d9cb-469f-a165-70867728950e",
      body: "Ferry at noon.",
    });
    expect(started.message).toMatchObject({
      id: "message-0f8fad5b-d9cb-469f-a165-70867728950e",
      threadId,
    });
    const reply = await bridge.sendChatMessage({
      workspaceId,
      threadId,
      messageId: "message-7c9e6679-7425-40de-944b-e07fc1f90ae7",
      body: "On it.",
    });
    expect(reply.message.id).toBe("message-7c9e6679-7425-40de-944b-e07fc1f90ae7");
    const { messages } = await bridge.listChatMessages({ workspaceId, threadId });
    expect(messages.map((message) => message.id)).toEqual([
      "message-0f8fad5b-d9cb-469f-a165-70867728950e",
      "message-7c9e6679-7425-40de-944b-e07fc1f90ae7",
    ]);
  });

  it("matches desktop DEFAULT_USER_SETTINGS when no chats are archived", () => {
    expect(demoUserSettings([])).toEqual(DEFAULT_USER_SETTINGS);
  });
});
