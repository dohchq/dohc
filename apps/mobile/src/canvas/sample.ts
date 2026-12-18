import {
  canvasFolder,
  CreateCanvas,
  createdRoomId,
  Layout,
  marker,
  newCanvas,
  roomSize,
} from "@dohc/workspace-contracts/canvas";
import { LIVE_PAGE, OBJECT_ID } from "../pages/sample";
import type { SampleOps } from "../server/sample";

const packing = "P".repeat(43);
const budget = "B".repeat(43);
const journal = "J".repeat(43);
const missing = "X".repeat(43);

const files = new Map([
  [packing, { path: LIVE_PAGE, objectId: OBJECT_ID }],
  [budget, { path: "trip/budget.md", objectId: "sample-budget" }],
  [journal, { path: "trip/journal.md", objectId: "sample-journal" }],
]);

const plans = Layout.parse({
  version: 1,
  id: "f12c7907-b435-4209-af7a-2132d2703021",
  title: "Travel plans",
  channelName: "Travel plans f12c7907-b43",
  roomId: "sample-room-travel",
  cards: [
    {
      id: "883708da-5ec2-47ad-a83c-52ec87897bf7",
      reference: "room",
      bounds: { x: -140, y: 20, width: 680, height: 420 },
      z: 0,
    },
    {
      id: "026a0922-4595-43d0-afa6-ba220c67d0f5",
      reference: packing,
      bounds: { x: -140, y: 470, width: 310, height: 380 },
      z: 1,
    },
    {
      id: "dd666257-c514-4e40-bf93-ea5e32cc0072",
      reference: budget,
      bounds: { x: 210, y: 510, width: 330, height: 220 },
      z: 2,
    },
    {
      id: "dcabbceb-a391-42dd-8dc7-83d7dfad447a",
      reference: journal,
      sticky: true,
      bounds: { x: 100, y: 820, width: 350, height: 280 },
      z: 3,
    },
    {
      id: "6784ba2f-78c0-4620-84b4-0b609246bbda",
      reference: "browser",
      browser: { url: "https://en.wikipedia.org/wiki/Lisbon", title: "Lisbon" },
      bounds: { x: 100, y: 1140, width: 450, height: 320 },
      z: 4,
    },
  ],
});
const weekend = Layout.parse({
  version: 1,
  id: "fe42de8d-e501-41ea-9995-fa458cdcdab3",
  title: "Weekend",
  channelName: "Weekend fe42de8d-e50",
  roomId: "sample-room-weekend",
  cards: [
    {
      id: "026a0922-4595-43d0-afa6-ba220c67d0f5",
      reference: packing,
      bounds: { x: 80, y: 340, width: 380, height: 460 },
      z: 0,
    },
    {
      id: "5ab81418-0390-4555-97bc-b8ece4f6301a",
      reference: missing,
      bounds: { x: 80, y: 340, width: 380, height: 460 },
      z: 1,
    },
  ],
});

const sampleCanvas = (layout: Layout) => ({
  layout,
  markerFile: { path: marker(layout.id), objectId: "sample-" + layout.id, page: false },
  group: {
    id: "group-" + layout.id,
    name: layout.channelName,
    type: "chat" as const,
    kind: "group" as const,
    channelWireId: layout.roomId!,
    fileFolder: canvasFolder(layout.id),
  },
});

export const sampleCanvases = [plans, weekend].map(sampleCanvas);
export const samplePages = Array.from(files.values(), (file) => ({ ...file, page: true }));
export const sampleFiles = [...sampleCanvases.map((c) => c.markerFile), ...samplePages];

export function newSampleCanvas(args: unknown) {
  const { requestId: id, title, autoTitle } = CreateCanvas.parse(args);
  const [width, height] = roomSize;
  return sampleCanvas({
    ...newCanvas(title, id),
    autoTitle,
    roomId: createdRoomId(id),
    cards: [
      { id, reference: "room", z: 1, bounds: { x: -width / 2, y: -height / 2, width, height } },
    ],
  });
}

export const sampleCanvasOps: SampleOps = (name, args) => {
  if (name !== "workReferences" || !Array.isArray(args.references)) return undefined;
  return {
    ok: true,
    references: Object.fromEntries(
      args.references.map((ref: string) => {
        const file = files.get(ref);
        return [ref, file ? { kind: "file", ...file } : null];
      }),
    ),
  };
};
