import { expect, it, vi } from "vitest";
import type { ChatChannelRecord } from "../../ipc/bridgeContract";
import {
  createCanvas,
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
    async describeWorkReferences() {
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
it("refuses to overwrite a concurrent layout and never treats a missing reference as an executable path", async () => {
  const first = await createCanvas(home, newCanvas("Shop"));
  await saveCanvas(home, { ...first.layout, title: "New title" }, first.hash);
  await expect(saveCanvas(home, first.layout, first.hash)).rejects.toThrow();
  const restored = await openCanvas(home, first.layout.id, desk.channels);
  expect(restored.layout.title).toBe("New title");
  expect((await resolveCards(home, ["x".repeat(43)])).size).toBe(0);
});
