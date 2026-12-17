import { expect, it, vi } from "vitest";
import type { ChatChannelRecord } from "../../ipc/bridgeContract";
import {
  activityMovesSources,
  createCanvas,
  mergeLayout,
  OccupiedFolder,
  loadHome,
  openCanvas,
  saveCanvas,
  saveChanges,
  newCanvas,
  resolveCards,
} from "./canvasStore";

const desk = vi.hoisted(() => {
  const folders = new Set<string>();
  const files = new Map<string, string>();
  const channels: ChatChannelRecord[] = [];
  return {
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
    async describeWorkReferences(_input: unknown) {
      return { links: [] };
    },
  };
});
vi.mock("../bridge", () => ({ bridge: () => desk }));
const home = "home";
it("gives identically titled canvases distinct rooms and resumes only the marked creation", async () => {
  const plan = newCanvas("Print fair");
  const first = await createCanvas(home, plan);
  const second = await createCanvas(home, newCanvas("Print fair"));
  expect(first.channel.id).not.toEqual(second.channel.id);
  expect(first.channel.folderPath).not.toEqual(second.channel.folderPath);
  expect((await createCanvas(home, plan)).channel.id).toEqual(first.channel.id);
  const orphan = newCanvas("Print fair");
  desk.folders.add("canvas-" + orphan.id);
  await expect(createCanvas(home, orphan)).rejects.toThrow(/new folder/);
  expect(desk.channels).toHaveLength(2);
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
  expect((await openCanvas(home, first.layout.id, desk.channels)).layout).toEqual(saved.layout);
  await expect(saveChanges(home, first, { ...first.layout, title: "Conflicting" })).rejects.toThrow(
    /another edit/i,
  );
});
it("resumes a lost reply after room creation and refuses a later room substitution", async () => {
  const plan = newCanvas("Shop");
  const real = desk.createChatChannel;
  vi.spyOn(desk, "createChatChannel").mockImplementationOnce(async (input) => {
    await real(input);
    throw Error("reply lost");
  });
  await expect(createCanvas(home, plan)).rejects.toThrow("reply lost");
  const recovered = await createCanvas(home, plan);
  expect(desk.channels.filter((c) => c.folderPath === recovered.channel.folderPath)).toHaveLength(
    1,
  );
  await expect(
    openCanvas(home, plan.id, [{ ...recovered.channel, id: "another" }]),
  ).rejects.toThrow();
});
it("adds the planned Room only to an unfinished empty marker", async () => {
  const pending = newCanvas("Keep my name");
  vi.spyOn(desk, "createChatChannel").mockRejectedValueOnce(Error("interrupted"));
  await expect(createCanvas(home, pending)).rejects.toThrow("interrupted");
  const room = {
    id: crypto.randomUUID(),
    reference: "room" as const,
    bounds: { x: 0, y: 0, width: 434, height: 460 },
    z: 1,
  };
  const retry = { ...pending, cards: [room] };
  const saved = await createCanvas(home, retry);
  expect(saved.layout.cards).toEqual([room]);
  await saveCanvas(home, { ...saved.layout, cards: [] }, saved.hash);
  expect((await createCanvas(home, retry)).layout.cards).toEqual([]);
});
it("refuses to overwrite a concurrent layout and never treats a missing reference as an executable path", async () => {
  const first = await createCanvas(home, newCanvas("Shop"));
  await saveCanvas(home, { ...first.layout, title: "New title" }, first.hash);
  await expect(saveCanvas(home, first.layout, first.hash)).rejects.toThrow();
  const restored = await openCanvas(home, first.layout.id, desk.channels);
  expect(restored.layout.title).toBe("New title");
  expect((await resolveCards(home, ["x".repeat(43)])).size).toBe(0);
});

it("retries a temporary marker read failure without abandoning the original room", async () => {
  const plan = newCanvas("Order");
  const first = await createCanvas(home, plan);
  vi.spyOn(desk, "readWorkspaceText").mockRejectedValueOnce(new Error("busy"));
  await expect(createCanvas(home, plan)).rejects.toThrow("busy");
  expect((await createCanvas(home, plan)).channel.id).toBe(first.channel.id);
  const key = first.channel.folderPath + "/canvas.dohc.json";
  desk.files.delete(key);
  expect((await loadHome(home)).unavailable).toContain(plan.id);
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
it("keeps deliberate names when an automatic title lands during a layout edit", () => {
  const base = { ...newCanvas("Canvas"), autoTitle: "available" as const };
  const named = { ...base, title: "Japan Trip", autoTitle: "generated" as const };
  for (const title of ["Kyoto", "Canvas"]) {
    const manual = { ...base, title, autoTitle: undefined };
    expect(mergeLayout(base, manual, named)).toEqual(manual);
    expect(mergeLayout(base, manual, base)).toEqual(manual);
  }
  expect(mergeLayout(base, { ...base }, named)).toEqual(named);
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

// "map" stands for a card type from a newer dohc.
it.each(["browser", "map"])(
  "keeps %s cards through saves, merges and placement",
  async (reference) => {
    const first = await createCanvas(home, newCanvas("Research"));
    const bounds = { x: 0, y: 0, width: 400, height: 300 };
    const browser = (url: string) => ({
      id: crypto.randomUUID(),
      reference,
      bounds,
      z: 1,
      browser: { url, profile: "default" },
    });
    const docs = browser("https://example.com/docs");
    const work = { id: crypto.randomUUID(), reference: "w".repeat(43), bounds, z: 2 };
    const path = first.channel.folderPath + "/canvas.dohc.json";
    desk.files.set(path, JSON.stringify({ ...first.layout, cards: [docs, work] }));
    const opened = await openCanvas(home, first.layout.id, desk.channels);
    expect(opened.layout.cards).toEqual([docs, work]);

    // Another window moves the work card while this one renames the canvas: the newer card stays.
    const moved = { ...work, bounds: { ...bounds, x: 500 } };
    await saveCanvas(home, { ...opened.layout, cards: [docs, moved] }, opened.hash);
    const saved = await saveChanges(home, opened, { ...opened.layout, title: "Reading" });
    expect(saved.layout.cards).toEqual([docs, moved]);
    expect(JSON.parse(desk.files.get(path)!).cards).toEqual([docs, moved]);

    // These cards are preserved strictly by id even when their bounds and fields match.
    const base = { ...first.layout, cards: [] };
    const mine = { ...base, cards: [docs] };
    const sameFields = { ...docs, id: crypto.randomUUID(), z: 2 };
    const other = browser("https://example.com/other");
    expect(mergeLayout(base, mine, { ...base, cards: [sameFields] }).cards).toEqual([
      docs,
      sameFields,
    ]);
    expect(mergeLayout(base, mine, { ...base, cards: [other] }).cards).toEqual([docs, other]);
  },
);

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
  expect((await resolveCards(home, references)).size).toBe(64);
  const running = { kind: "app", path: "apps/stock" } as never;
  const kept = new Map([[references[64]!, running]]);
  expect((await resolveCards(home, references, kept)).get(references[64]!)).toBe(running);
  await expect(resolveCards(home, references.slice(64))).rejects.toThrow("could not read");
  describe.mockRestore();
});

it("looks widgets up again when the engine captures a widget's own file", () => {
  const sources = new Map([
    ["ref-price", { kind: "file" as const, path: "Price list.txt" }],
    ["ref-app", { kind: "app" as const, path: "orders" }],
  ]);
  // A rename outside dohc: the watcher's event starts a lookup that can still
  // find the old file, so the engine's capture of that file must start another.
  expect(
    activityMovesSources(
      { paths: ["Price list.txt", "Prices.txt"], pathSetChanged: false },
      sources,
      "darwin",
    ),
  ).toBe(true);
  expect(
    activityMovesSources({ paths: ["Notes.md"], pathSetChanged: false }, sources, "darwin"),
  ).toBe(false);
  expect(
    activityMovesSources({ paths: ["Notes.md"], pathSetChanged: true }, sources, "darwin"),
  ).toBe(true);
  expect(activityMovesSources({}, sources, "darwin")).toBe(true);
  expect(activityMovesSources({ paths: [".dohc/visibility.toml"] }, sources, "darwin")).toBe(true);
});
