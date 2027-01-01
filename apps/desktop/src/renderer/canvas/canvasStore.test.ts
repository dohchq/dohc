import { expect, it, vi } from "vitest";
import { deferred } from "../../testing/deferred";
import { sourceCaptureAdapter } from "../../testing/sourceCaptureAdapter";
import { createDescribeWorkReferencesHandler } from "../../ipc/workLinksIpc";
import type { ChatChannelRecord } from "../../ipc/bridgeContract";
import {
  createCanvas,
  mergeLayout,
  LayoutVersionChanged,
  listHistoryCards,
  OccupiedFolder,
  loadHome,
  readCanvases,
  saveCanvas,
  saveChanges,
  newCanvas,
  resolveCardsReporting,
  referenceFor,
} from "./canvasStore";

const desk = vi.hoisted(() => {
  const folders = new Set<string>();
  const files = new Map<string, string>();
  const channels: ChatChannelRecord[] = [];
  return {
    makeWorkReference: vi.fn(async (_input: unknown) => "r".repeat(43)),
    folders,
    files,
    channels,
    async openWorkspace() {},
    async listWorkspaceFiles() {
      return {
        files: [...files.keys()].map((path) => ({ path })),
        folders: [...folders],
        visibility: { status: "ready" },
      };
    },
    async createWorkspaceFolder({ relativePath }: { relativePath: string }) {
      if (folders.has(relativePath)) throw Error("occupied");
      folders.add(relativePath);
    },
    async createWorkspaceFile({
      relativePath,
      initialText,
    }: {
      relativePath: string;
      initialText: string;
    }) {
      if (files.has(relativePath)) throw Error("occupied");
      files.set(relativePath, initialText);
    },
    async readWorkspaceText({ relativePath }: { relativePath: string }) {
      const text = files.get(relativePath);
      if (!text) throw Error("missing");
      return { text, contentHash: text, truncated: false };
    },
    async writeWorkspaceText({
      relativePath,
      text,
      expectedContentHash,
    }: {
      relativePath: string;
      text: string;
      expectedContentHash: string;
    }) {
      if (files.get(relativePath) !== expectedContentHash) return { status: "conflict" };
      files.set(relativePath, text);
      return { status: "written", contentHash: text };
    },
    async createChatChannel(input: Pick<ChatChannelRecord, "folderPath" | "name" | "type">) {
      const channel = {
        ...input,
        kind: "channel" as const,
        id: crypto.randomUUID(),
        slug: "slug",
        createdAtMs: 0,
        updatedAtMs: 0,
        unreadCount: 0,
        threadCount: 0,
      };
      channels.push(channel);
      return { channel };
    },
    async listChatChannels() {
      return { channels };
    },
    async listWorkspaceVersions() {
      return { versions: [{ id: "main", name: "Main" }], activeVersionId: "main" };
    },
    async describeWorkReferences(_input: unknown) {
      return { links: [] };
    },
  };
});
vi.mock("../bridge", () => ({ bridge: () => desk }));
// Earlier tests leave spies in place, so later ones call the unmocked desk through these.
const unmocked = {
  readWorkspaceText: desk.readWorkspaceText,
  createChatChannel: desk.createChatChannel,
};
const home = "home";
it("keeps the saved file identity on the way to the engine", async () => {
  const source = { kind: "file", path: "Plan.md", expectedObjectId: "plan-id" } as const;
  await referenceFor(home, source);
  expect(desk.makeWorkReference).toHaveBeenCalledWith({ workspaceId: home, target: source });
});
it("reuses links from another version or device only while they identify the same work", async () => {
  const reference = "d".repeat(43);
  const source = {
    kind: "table",
    path: "shows/dataset.json",
    datasetId: "shows",
    tableId: "times",
  } as const;
  const open = {
    to: "data",
    datasetPath: source.path,
    datasetId: source.datasetId,
    tableId: source.tableId,
  };
  const link = { reference, kind: "data", label: "Times", versionId: "main", open };
  const describe = vi.spyOn(desk, "describeWorkReferences");
  try {
    const note = { kind: "file", path: "Tickets.md" } as const;
    const file = {
      reference,
      kind: "file",
      label: "Tickets",
      versionId: "main",
      open: { to: "file", path: note.path },
    };
    describe.mockResolvedValue({ links: [file] } as never);
    await expect(referenceFor(home, note, reference)).resolves.toBe(reference);
    await expect(referenceFor(home, { ...note, path: "Old.md" }, reference)).rejects.toThrow();
    describe.mockResolvedValue({ links: [link] } as never);
    await expect(referenceFor(home, source, reference)).resolves.toBe(reference);
    expect(describe).toHaveBeenCalledWith({ workspaceId: home, references: [reference] });
    for (const change of [
      { open: { ...open, datasetId: "other" } },
      { open: { ...open, tableId: "tickets" } },
      { open: { ...open, recordId: 0 } },
      { open: { ...open, datasetPath: "elsewhere/dataset.json" } },
      { open: null },
      { versionId: "other" },
    ]) {
      describe.mockResolvedValue({ links: [{ ...link, ...change }] } as never);
      await expect(referenceFor(home, source, reference)).rejects.toThrow();
    }
  } finally {
    describe.mockRestore();
  }
});
it.each(["0", 0])(
  "keeps the record ID %j on the reference, separate from the layout",
  async (recordId) => {
    const source = {
      kind: "table",
      path: "plan/dataset.json",
      datasetId: "plan",
      tableId: "events",
      recordId,
    } as const;
    await referenceFor(home, source);
    expect(desk.makeWorkReference).toHaveBeenLastCalledWith({
      workspaceId: home,
      target: {
        kind: "data",
        datasetPath: source.path,
        expectedDatasetId: source.datasetId,
        tableId: source.tableId,
        recordId,
      },
    });
  },
);
it("gives identically titled canvases distinct rooms and resumes only the marked creation", async () => {
  const plan = newCanvas("Print fair");
  const prepare = vi.fn(async (folder: string) => {
    expect(desk.folders.has(folder)).toBe(true);
    expect(desk.files.has(folder + "/canvas.dohc.json")).toBe(true);
  });
  const first = await createCanvas(home, plan, "main", prepare);
  const second = await createCanvas(home, newCanvas("Print fair"));
  expect(first.channel.id).not.toEqual(second.channel.id);
  expect(first.channel.folderPath).not.toEqual(second.channel.folderPath);
  await expect(createCanvas(home, plan, "main", prepare)).rejects.toThrow("occupied");
  expect((await createCanvas(home, plan)).channel.id).toEqual(first.channel.id);
  expect(prepare).toHaveBeenCalledOnce();
  const orphan = newCanvas("Print fair");
  desk.folders.add("canvas-" + orphan.id);
  await expect(createCanvas(home, orphan)).rejects.toThrow(/new folder/);
  expect(desk.channels).toHaveLength(2);
});
it("never prepares notes or a pending round before its folder has a marker", async () => {
  const plan = newCanvas("Saturday");
  const prepare = vi.fn(async () => {});
  const marker = vi.spyOn(desk, "createWorkspaceFile").mockRejectedValueOnce(Error("full"));
  try {
    await expect(createCanvas(home, plan, "main", prepare)).rejects.toThrow("full");
    expect(prepare).not.toHaveBeenCalled();
  } finally {
    marker.mockRestore();
  }
});
it("reapplies edits to untouched cards when another window changes the title", async () => {
  const first = await createCanvas(home, newCanvas("Shop"));
  await saveCanvas(home, { ...first.layout, title: "Updated" }, first.hash);
  const card = {
    id: crypto.randomUUID(),
    reference: "room" as const,
    bounds: { x: 50, y: 80, width: 300, height: 400 },
    z: 1,
  };
  const saved = await saveChanges(home, first, { ...first.layout, cards: [card] });
  expect(saved.layout).toMatchObject({ title: "Updated", cards: [card] });
  const { records } = await readCanvases(home, [first.layout.id], desk.channels);
  expect(records[0]?.layout).toEqual(saved.layout);
  await expect(saveChanges(home, first, { ...first.layout, title: "Conflicting" })).rejects.toThrow(
    /another edit/i,
  );
});
it("reads a fresh marker while creating its Room, without listing Rooms", async () => {
  const plan = newCanvas("Shop");
  const list = vi.spyOn(desk, "listChatChannels");
  const { promise: gate, resolve: release } = deferred();
  const started: string[] = [];
  const read = vi.spyOn(desk, "readWorkspaceText").mockImplementation(async (input) => {
    started.push("read");
    await gate;
    return unmocked.readWorkspaceText(input);
  });
  const create = vi.spyOn(desk, "createChatChannel").mockImplementation(async (input) => {
    started.push("room");
    await gate;
    return unmocked.createChatChannel(input);
  });
  const pending = createCanvas(home, plan);
  await vi.waitFor(() => expect(started.sort()).toEqual(["read", "room"]));
  release();
  const created = await pending;
  expect(list).not.toHaveBeenCalled();
  expect(created.layout.roomId).toBe(created.channel.id);
  expect(JSON.parse(desk.files.get(`canvas-${plan.id}/canvas.dohc.json`)!).roomId).toBe(
    created.channel.id,
  );
  for (const spy of [list, read, create]) spy.mockRestore();
});
it("lets a fresh Room creation finish before reporting a failed marker read", async () => {
  const plan = newCanvas("Shop");
  const { promise: gate, resolve: release } = deferred();
  let roomStarted = false;
  let roomSettled = false;
  const read = vi.spyOn(desk, "readWorkspaceText").mockRejectedValueOnce(Error("read failed"));
  const create = vi.spyOn(desk, "createChatChannel").mockImplementationOnce(async (input) => {
    roomStarted = true;
    await gate;
    try {
      return await unmocked.createChatChannel(input);
    } finally {
      roomSettled = true;
    }
  });
  let rejected = false;
  const pending = createCanvas(home, plan).catch((error: unknown) => {
    rejected = true;
    throw error;
  });
  await vi.waitFor(() => expect(roomStarted).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(rejected).toBe(false);
  release();
  await expect(pending).rejects.toThrow("read failed");
  expect(roomSettled).toBe(true);
  read.mockRestore();
  create.mockRestore();
  // The marker came first, so a retry adopts the Room the first attempt made.
  const recovered = await createCanvas(home, plan);
  expect(desk.channels.filter((c) => c.folderPath === recovered.channel.folderPath)).toHaveLength(
    1,
  );
});

it("reads the layout again when an agent's write replaces it mid-read", async () => {
  const first = await createCanvas(home, newCanvas("Shop"));
  let replaced = false;
  const reads = vi.spyOn(desk, "readWorkspaceText").mockImplementation(async ({ relativePath }) => {
    if (!replaced && relativePath === `canvas-${first.layout.id}/canvas.dohc.json`) {
      replaced = true;
      throw new Error(
        "Error invoking remote method 'desktop:read-workspace-text': Error: This file changed while dohc was reading it. Try again.",
      );
    }
    const text = desk.files.get(relativePath)!;
    return { text, contentHash: text, truncated: false };
  });
  const read = await loadHome(home);
  reads.mockRestore();
  expect(replaced).toBe(true);
  expect(read.unavailable).not.toContain(first.layout.id);
  expect(read.records.map((r) => r.layout.id)).toContain(first.layout.id);
});
it("leaves a damaged unfinished marker intact and permits a fresh creation", async () => {
  const plan = newCanvas("Orders");
  const folder = "canvas-" + plan.id;
  desk.folders.add(folder);
  const path = folder + "/canvas.dohc.json";
  desk.files.set(path, "{");
  await expect(createCanvas(home, plan)).rejects.toBeInstanceOf(OccupiedFolder);
  expect(desk.files.get(path)).toBe("{");
  expect(desk.channels.some((c) => c.folderPath === folder)).toBe(false);
});
it("rejects a foreign Room as an occupied folder on retry", async () => {
  const plan = newCanvas("Order");
  const first = await createCanvas(home, plan);
  const key = first.channel.folderPath + "/canvas.dohc.json";
  desk.files.set(key, JSON.stringify({ ...first.layout, roomId: "different" }));
  await expect(createCanvas(home, plan)).rejects.toBeInstanceOf(OccupiedFolder);
});

it("merges simultaneous default placements only once and retains distinct views", async () => {
  const base = (await createCanvas(home, newCanvas("Orders"))).layout;
  const card = {
    id: crypto.randomUUID(),
    reference: "z".repeat(43),
    bounds: { x: 0, y: 0, width: 400, height: 300 },
    z: 1,
  };
  const mine = { ...base, cards: [card] };
  const other = { ...card, id: crypto.randomUUID() };
  expect(mergeLayout(base, mine, { ...base, cards: [other] }).cards).toEqual([card]);
  const moved = { ...other, bounds: { ...other.bounds, x: 100 } };
  expect(mergeLayout(base, mine, { ...base, cards: [moved] }).cards).toEqual([card, moved]);
  expect(
    mergeLayout(base, mine, {
      ...base,
      cards: [{ ...other, view: { kind: "table", search: "paid" } }],
    }).cards,
  ).toHaveLength(2);
});

it("keeps the widgets a lookup answered when another batch of them fails", async () => {
  const references = Array.from({ length: 65 }, (_, i) => String(i).padStart(43, "r"));
  const describe = vi
    .spyOn(desk, "describeWorkReferences")
    .mockImplementation(async (input: unknown) => {
      const asked = (input as { references: string[] }).references;
      if (asked.length === 1) throw new Error("engine could not read this object");
      return {
        links: asked.map((reference) => ({
          reference,
          kind: "file",
          label: "flyer.pdf",
          open: { to: "file", path: "flyer.pdf" },
        })),
      } as never;
    });
  // A reader that must not lose a widget learns that a batch went unread.
  const reported = await resolveCardsReporting(home, references);
  expect(reported.sources.size).toBe(64);
  expect(reported.missed).toBe(true);
  expect(reported.unread).toEqual(new Set([references[64]]));
  expect((await resolveCardsReporting(home, references.slice(0, 64))).missed).toBe(false);
  const running = { kind: "app", path: "apps/stock" } as never;
  const kept = new Map([[references[64]!, running]]);
  expect((await resolveCardsReporting(home, references, kept)).sources.get(references[64]!)).toBe(
    running,
  );
  await expect(resolveCardsReporting(home, references.slice(64))).rejects.toThrow("could not read");
  describe.mockRestore();
});
it("keeps the cached source for a failed reference beside a missing and a valid widget", async () => {
  const adapter = sourceCaptureAdapter(new Map());
  vi.spyOn(adapter, "getActiveVersion").mockResolvedValue(null);
  const failed = "A".repeat(43),
    gone = "B".repeat(43),
    present = "C".repeat(43);
  vi.spyOn(adapter, "resolveWorkReference").mockImplementation(async ({ reference }) => {
    if (reference === failed) throw Error("Capture interrupted");
    if (reference === gone) return { status: "unknown" };
    return {
      reference,
      status: "found",
      registration: "registered",
      state: "live",
      createdAtMs: 1,
      target: { kind: "file", objectId: "flowers", versionId: "main" },
      path: "Flowers.md",
    };
  });
  const describe = createDescribeWorkReferencesHandler({
    withEngineAdapter: async (_, work) => work(adapter),
  });
  const operation = { workspace: home, signal: new AbortController().signal };
  const spy = vi.spyOn(desk, "describeWorkReferences").mockImplementation(
    async (input) =>
      (await describe(input as { workspaceId: string; references: string[] }, {
        operation,
      })) as never,
  );
  try {
    const cached = { kind: "file" as const, path: "Garden.md" };
    const result = await resolveCardsReporting(
      home,
      [failed, gone, present],
      new Map([
        [failed, cached],
        [gone, cached],
      ]),
    );
    expect(result.unread).toEqual(new Set([failed]));
    expect(result.sources.get(failed)).toBe(cached);
    expect(result.sources.has(gone)).toBe(false);
    expect(result.sources.get(present)).toMatchObject({ path: "Flowers.md" });
  } finally {
    spy.mockRestore();
  }
});

it("names the version an app comes from only when it is not Main", async () => {
  const reference = "v".repeat(43);
  const spy = vi.spyOn(desk, "describeWorkReferences");
  const app = { kind: "app", path: "garden" };
  try {
    for (const [versionId, source] of [
      ["main", app],
      ["draft", { ...app, versionId: "draft" }],
    ] as const) {
      const link = { reference, kind: "app", label: "garden", versionId };
      spy.mockResolvedValue({ links: [{ ...link, open: { to: "app", path: "garden" } }] } as never);
      expect((await resolveCardsReporting(home, [reference])).sources.get(reference)).toEqual(
        source,
      );
    }
  } finally {
    spy.mockRestore();
  }
});

it("reads canvases while the file walk runs and reports a marker without a Room as unavailable", async () => {
  const roomed = await createCanvas(home, newCanvas("Shop"));
  const lone = newCanvas("No room");
  desk.folders.add("canvas-" + lone.id);
  desk.files.set("canvas-" + lone.id + "/canvas.dohc.json", JSON.stringify(lone));
  const walk = deferred<Awaited<ReturnType<typeof desk.listWorkspaceFiles>>>();
  const real = desk.listWorkspaceFiles;
  const listing = vi.spyOn(desk, "listWorkspaceFiles").mockImplementationOnce(() => walk.promise);
  const reads = vi.spyOn(desk, "readWorkspaceText");
  const loading = loadHome(home);
  const roomedMarker = `canvas-${roomed.layout.id}/canvas.dohc.json`;
  await vi.waitFor(() =>
    expect(reads.mock.calls.some(([{ relativePath }]) => relativePath === roomedMarker)).toBe(true),
  );
  walk.resolve(await real());
  const loaded = await loading;
  listing.mockRestore();
  reads.mockRestore();
  expect(loaded.records.map((r) => r.layout.id)).toContain(roomed.layout.id);
  expect(loaded.unavailable).toContain(lone.id);
  expect(loaded.unavailable).not.toContain(roomed.layout.id);
  expect(loaded.files.files.some(({ path }) => path.includes(lone.id))).toBe(true);
});

it("reads at most 16 canvases at once, and reports each in order", async () => {
  const ids = Array.from({ length: 40 }, () => crypto.randomUUID());
  let open = 0;
  let most = 0;
  const gates: (() => void)[] = [];
  const reads = vi.spyOn(desk, "readWorkspaceText").mockImplementation(async () => {
    open += 1;
    most = Math.max(most, open);
    await new Promise<void>((resolve) => gates.push(resolve));
    open -= 1;
    throw Error("missing");
  });
  const reading = readCanvases(home, ids, []);
  await vi.waitFor(() => expect(gates).toHaveLength(16));
  while (gates.length) {
    gates.shift()!();
    await new Promise((resolve) => setTimeout(resolve));
  }
  const read = await reading;
  expect(most).toBe(16);
  expect(read.unavailable).toEqual(ids);
  expect(read.records).toEqual([]);
  reads.mockRestore();
});

it("stops starting canvas reads once the home load is aborted", async () => {
  for (let i = 0; i < 20; i += 1) await createCanvas(home, newCanvas(`Canvas ${i}`));
  const gates: (() => void)[] = [];
  const reads = vi.spyOn(desk, "readWorkspaceText").mockImplementation(async () => {
    await new Promise<void>((resolve) => gates.push(resolve));
    throw Error("missing");
  });
  const cancel = new AbortController();
  const loading = loadHome(home, cancel.signal);
  await vi.waitFor(() => expect(gates).toHaveLength(16));
  cancel.abort();
  for (const release of gates.splice(0)) release();
  await expect(loading).rejects.toThrow();
  await new Promise((resolve) => setTimeout(resolve));
  expect(reads).toHaveBeenCalledTimes(16);
  reads.mockRestore();
});

it("offers each current table once and hides stale, protected, deleted, mounted and other canvas lists", () => {
  const paths = [
    "Orders",
    "Orders",
    "Orders",
    "Old",
    "Gone",
    "shared-with-me/Sales",
    "Private",
    ".env",
    "Removed",
    "Booking",
    "Other",
  ];
  const cards = paths.map((_, i) => ({
    id: String(i),
    reference: String(i).repeat(43),
    bounds: { x: 0, y: 0, width: 400, height: 400 },
    z: i,
  }));
  const sources = new Map(
    cards.map(({ reference }, i) => [
      reference,
      {
        kind: "table" as const,
        path: paths[i] + "/dataset.json",
        datasetId: paths[i]!,
        ...(paths[i] === "Booking" && { recordId: 0 }),
        tableId: i === 2 ? "second" : "first",
      },
    ]),
  );
  const lookup = { sources, unread: new Set([cards[3]!.reference]) };
  const files = new Set(
    [...sources.values()].map((s) => s.path).filter((p) => !p.startsWith("Gone/")),
  );
  const offers = new Map(cards.map(({ id }) => [id, { name: "Table " + id, open: vi.fn() }]));
  const current = cards.slice(0, -1);
  const deleted = new Set(["Removed"]);
  const rules = [{ path: "private/**", visibility: "hidden" as const }];
  const names = (ignoresCase: boolean) =>
    listHistoryCards(
      current,
      lookup,
      { status: "ready", rules, ignoresCase },
      files,
      deleted,
      offers,
    ).map((row) => row.name);
  expect(names(true)).toEqual(["Table 0", "Table 2"]);
  expect(names(false)).toEqual(["Table 0", "Table 2", "Table 6"]);
  expect(
    listHistoryCards(current, lookup, { status: "degraded", rules: [] }, files, deleted, offers),
  ).toEqual([]);
});

// A new home opens while the engine still imports its files, and the engine refuses most reads until
// that ends. Before adding a request here, check that the engine answers it then: see
// `fresh_import_opens_early_fences_partial_reads_and_preserves_foreign_heads` in its capture tests.
it("opens a home with only what the engine answers during its first import", async () => {
  await createCanvas(home, newCanvas("Shop"));
  const asked = new Set<string>();
  const spies = Object.entries(desk).flatMap(([name, value]) =>
    typeof value === "function"
      ? [
          vi.spyOn(desk, name as "openWorkspace").mockImplementation((...args) => {
            asked.add(name);
            return Reflect.apply(value, desk, args);
          }),
        ]
      : [],
  );
  try {
    await loadHome(home);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  expect([...asked].sort()).toEqual([
    "listChatChannels",
    "listWorkspaceFiles",
    "listWorkspaceVersions",
    "openWorkspace",
    "readWorkspaceText",
  ]);
});

it("opens the home with the version it read, taken before the canvases, and saves only into that one", async () => {
  const made = await createCanvas(home, newCanvas("Shop"));
  let active = "draft";
  const versions = vi.spyOn(desk, "listWorkspaceVersions").mockImplementation(async () => {
    const now = active;
    // The version changes while the rest of the home loads.
    active = "main";
    return { versions: [{ id: "draft", name: "Cheaper trip" }], activeVersionId: now };
  });
  const channels = vi.spyOn(desk, "listChatChannels").mockImplementation(async () => {
    expect(active).toBe("main");
    return { channels: desk.channels };
  });
  expect((await loadHome(home)).version).toEqual({ id: "draft", name: "Cheaper trip" });
  versions.mockRestore();
  channels.mockRestore();
  const write = vi
    .spyOn(desk, "writeWorkspaceText")
    .mockResolvedValue({ status: "version-changed" } as never);
  await expect(
    saveChanges(home, made, { ...made.layout, title: "Late" }, "draft"),
  ).rejects.toBeInstanceOf(LayoutVersionChanged);
  expect(write).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ expectedVersionId: "draft" }),
  );
  write.mockClear();
  const start = vi.spyOn(desk, "createWorkspaceFile");
  const plan = newCanvas("Started late");
  await expect(createCanvas(home, plan, "draft")).rejects.toBeInstanceOf(LayoutVersionChanged);
  expect(start).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ exclusive: true, expectedVersionId: "draft" }),
  );
  start.mockRestore();
  expect(write).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ expectedVersionId: "draft" }),
  );
  write.mockRestore();
});

it("checks the version again before resuming a marked creation", async () => {
  const plan = newCanvas("Draft canvas");
  const room = vi.spyOn(desk, "createChatChannel").mockRejectedValueOnce(Error("interrupted"));
  await expect(createCanvas(home, plan, "draft")).rejects.toThrow("interrupted");
  // The folder remains in Main, but its draft marker is absent there. An occupied
  // folder would make the shell discard the pending draft.
  const main = await desk.listWorkspaceFiles();
  const files = vi.spyOn(desk, "listWorkspaceFiles").mockResolvedValueOnce({ ...main, files: [] });
  await expect(createCanvas(home, plan, "draft")).rejects.toBeInstanceOf(LayoutVersionChanged);
  files.mockRestore();
  const read = vi.spyOn(desk, "readWorkspaceText").mockRejectedValueOnce(Error("Version changed"));
  await expect(createCanvas(home, plan, "draft")).rejects.toThrow("Version changed");
  expect(read).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ expectedVersionId: "draft" }),
  );
  expect(room).toHaveBeenCalledOnce();
  read.mockRestore();
  room.mockRestore();
  expect((await createCanvas(home, plan, "draft")).layout.roomId).toBeTruthy();
});
