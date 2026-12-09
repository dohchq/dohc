// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import {
  answerDemoJoinedLane,
  configureDemoDesktopBridge,
  demoExplorerMenu,
  demoLinkEdges,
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

  it("honors whole-word matching", () => {
    const results = searchDemoDocuments(documents, {
      query: "work",
      wholeWord: true,
      caseSensitive: true,
    });
    expect(results.map((entry) => entry.preview)).toEqual([
      "Launch work",
      "workflow work WORK",
      "work",
    ]);
    expect(results[1]).toMatchObject({ matchStart: 9, matchEnd: 13 });
  });

  it("honors include and exclude globs", () => {
    expect(
      searchDemoDocuments(documents, {
        query: "##",
        includeGlob: "**/*.md",
        excludeGlob: "research/**",
      }).map((entry) => entry.path),
    ).toEqual(["projects/launch.md"]);
  });

  it("returns no results for an invalid regular expression", () => {
    expect(searchDemoDocuments(documents, { query: "[", regex: true })).toEqual([]);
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

  it("answers nothing for a caller that named nothing", () => {
    expect(answerDemoJoinedLane([])).toEqual([]);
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

  it("offers no rename or delete for the app and Collection the demo keeps", () => {
    expect(rows({ kind: "folder", surface: "files", path: "trip-planner", pinned: false })).toEqual(
      ["New page", "New folder", "—", "Pin"],
    );
    expect(
      rows({ kind: "folder", surface: "home-object", path: "trip-planner", pinned: false }),
    ).toEqual(["Pin"]);
    expect(
      rows({ kind: "file", surface: "files", path: "guests/dataset.json", pinned: false }),
    ).toEqual(["Pin"]);
    expect(
      rows({
        kind: "folder",
        surface: "files",
        path: "guests",
        pinned: false,
        object: "data-collection",
      }),
    ).toEqual(["Pin"]);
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

  it("refuses while a file holds a folder the deleted page was in", async () => {
    const { bridge, restore } = bridgeWith(["Days/Day 1.md"]);
    const workspaceId = "marketing-demo";
    const { operationId } = await bridge.deleteWorkspacePath({
      workspaceId,
      relativePath: "Days/Day 1.md",
    });
    await bridge.createWorkspaceFile({ workspaceId, relativePath: "Days", initialText: "" });
    await expect(
      bridge.undoHistoryOperation({ workspaceId, operationId: operationId! }),
    ).resolves.toEqual({
      ok: false,
      reason: expect.any(String),
      refusal: { code: "old-path-occupied", path: "Days" },
    });
    expect(restore).not.toHaveBeenCalled();
  });
});

describe("Chats Home", () => {
  it("lists each Group's opening post", async () => {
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
    const { items } = await bridge.listPersonalChatFeed({ workspaceId });
    expect(items.map((item) => [item.channel?.name ?? null, item.message.body])).toEqual([
      ["lisbon-trip", "Who's sorting the Sintra cottage? It goes fast on weekends."],
      ["lisbon-trip", "Asked my agent for a page that shows who lands when."],
      ["bookings", "Flat's booked for the 14th to the 17th."],
    ]);
    // A post in a Group reaches Home and its thread.
    const channel = (await bridge.listChatChannels({ workspaceId })).channels.find(
      (each) => each.name === "bookings",
    )!;
    const started = await bridge.startChannelThread({
      workspaceId,
      channelId: channel.id,
      body: "Train tickets are in.",
    });
    if (!("thread" in started)) throw new Error("The post did not start a thread.");
    const { thread } = started;
    const feed = await bridge.listPersonalChatFeed({ workspaceId });
    expect(feed.items.map((item) => item.message.body)).toContain("Train tickets are in.");
    const { messages } = await bridge.listChatMessages({ workspaceId, threadId: thread.id });
    expect(messages.map((message) => message.body)).toEqual(["Train tickets are in."]);
    // A reply keeps the comment it answers.
    const reply = await bridge.sendChatMessage({
      workspaceId,
      threadId: thread.id,
      parentMessageId: messages[0]!.id,
      body: "Thanks!",
    });
    if (!("message" in reply)) throw new Error("The reply did not post.");
    const listed = await bridge.listChatMessages({ workspaceId, threadId: thread.id });
    expect(listed.messages.find((each) => each.id === reply.message.id)).toMatchObject({
      parentMessageId: messages[0]!.id,
    });
    // A poll is refused rather than posted without its choices.
    await expect(
      bridge.startChannelThread({
        workspaceId,
        channelId: channel.id,
        body: "Dinner?",
        needsDecision: true,
        options: ["Alfama", "Sintra"],
      }),
    ).rejects.toThrow("Polls and questions work in the dohc app.");
    // lisbon-trip has a Chat lane apart from its posts.
    const trip = (await bridge.listChatChannels({ workspaceId })).channels.find(
      (each) => each.name === "lisbon-trip",
    )!;
    expect(trip.type).toBe("both");
    const chatLane = await bridge.listChannelThreads({
      workspaceId,
      channelId: trip.id,
      lane: "chat",
    });
    const posts = await bridge.listChannelThreads({ workspaceId, channelId: trip.id });
    expect(chatLane.threads.map((each) => each.title)).toEqual([
      "Landing 9:40 on Saturday. Anyone else on that flight?",
    ]);
    expect(posts.threads).toHaveLength(2);
    await expect(
      bridge.workspaceMembers({ workspaceId, request: { action: "list" } }),
    ).resolves.toEqual({
      status: "refused",
    });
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
});
