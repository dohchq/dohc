import {
  ArrangeCanvas,
  DrawCanvas,
  arrangeCanvas,
  insertedWidget,
  canvasFolder,
  CreateCanvas,
  createdRoomId,
  inkPath,
  Layout,
  marker,
  newCanvas,
  roomSize,
} from "@dohc/workspace-contracts/canvas";
import { penLine } from "@dohc/excalidraw-scene/canvas";
import type { SketchScene } from "../server/phoneSketches";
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
const folder = canvasFolder(weekend.id);
const drawing = { path: inkPath(folder), objectId: "weekend-ink", page: false };
export const sampleFiles = [...sampleCanvases.map((c) => c.markerFile), ...samplePages, drawing];
export const sampleInk = {
  ...drawing,
  kind: "sketch",
  appState: {},
  files: {},
  missingAssets: 0,
  elements: [
    {
      id: "weekend-arrow",
      type: "arrow",
      version: 1,
      versionNonce: 1,
      isDeleted: false,
      x: 580,
      y: 240,
      width: 120,
      height: 240,
      strokeColor: "#b55b37",
      points: [
        [0, 0],
        [-120, 240],
      ],
      customData: { dohc: { version: 1, folder, end: { id: weekend.cards[0]!.id, u: 1, v: 0.3 } } },
    },
  ],
};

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

const at = (minute: number) => Date.UTC(2026, 9, 3, 8, minute);

/** What changed in the two pages `changingCanvasOps` marks, as a server answers it. */
function sampleFileChanges(objectId: unknown, nova: object) {
  if (objectId === "sample-budget")
    return {
      ok: true,
      path: "trip/budget.md",
      since: { atMs: at(0) },
      changes: [
        { id: "2", atMs: at(42), by: [nova] },
        { id: "1b", atMs: at(20), by: [{ kind: "you" }] },
        { id: "1a", atMs: at(12), by: [nova] },
      ],
      more: false,
      clashed: false,
      comparison: {
        kind: "text",
        before: "# Budget\n\nFlights are booked.\n\n- Hotel: 480\n- Food: 200\n- Trams: 30\n",
        after:
          "# Budget\n\nFlights are booked.\n\n- Hotel: 520\n- Food: 200\n- Trams: 30\n- Museum passes: 45\n",
      },
    };
  return objectId === "sample-journal"
    ? {
        ok: true,
        path: "trip/journal.md",
        since: { atMs: at(0) },
        changes: [{ id: "2", atMs: at(42), by: [] }],
        more: false,
        clashed: false,
        comparison: { kind: "too-large", limitBytes: 512 * 1024, actualBytes: 2_400_000 },
      }
    : { ok: false, refusal: "missing" };
}

/**
 * Design review and UI tests only: `sampleCanvasOps` where Nova edits the budget, and something unrecorded the journal,
 * three seconds after the canvas first asks. The next look at the canvas shows both.
 */
export function changingCanvasOps(nowMs: () => number): SampleOps {
  let first: number | null = null;
  const by = { kind: "agent", name: "Nova", yours: true };
  return (name, args) => {
    if (name === "fileChanges") return sampleFileChanges(args.objectId, by);
    const answer = sampleCanvasOps(name, args) as
      | { ok: true; references: Record<string, object | null> }
      | undefined;
    if (!answer) return undefined;
    first ??= nowMs();
    const later = nowMs() - first >= 3000;
    const references = Object.fromEntries(
      Object.entries(answer.references).map(([ref, file]) => {
        const edited = later && (ref === budget || ref === journal);
        const change = edited ? { id: "2", ...(ref === budget ? { by } : {}) } : { id: "1" };
        return [ref, file && { ...file, currentChange: change }];
      }),
    );
    return { ...answer, references };
  };
}

export function drawSampleCanvas(args: unknown, reads: Map<string, unknown>) {
  const { id, strokes } = DrawCanvas.parse(args);
  const folder = canvasFolder(id);
  const path = inkPath(folder);
  const key = "sketch:" + path;
  const prior = reads.get(key) as SketchScene | undefined;
  const objectId = prior?.objectId ?? "ink-" + id;
  const elements = [...(prior?.elements ?? [])];
  for (const stroke of strokes) {
    if (elements.some((e) => e.id === stroke.id)) continue;
    elements.push({
      ...penLine(stroke.points),
      id: stroke.id,
      version: 1,
      versionNonce: 1,
      isDeleted: false,
      customData: { dohc: { version: 1, folder } },
    });
  }
  reads.set(key, {
    kind: "sketch",
    path,
    objectId,
    elements,
    appState: {},
    files: {},
    missingAssets: 0,
  });
  return { key, path, objectId };
}

export function arrangeSampleCanvas(args: unknown, reads: Map<string, unknown>) {
  const edit = ArrangeCanvas.parse(args);
  const key = `canvas:${edit.id}:${edit.objectId}`;
  const value = reads.get(key) as { layout: Layout };
  const refs = new Map<string, string>();
  for (const { id, source } of edit.additions ?? []) {
    if (source.kind !== "file") continue;
    for (const [ref, file] of files)
      if (file.path === source.path && file.objectId === source.objectId) refs.set(id, ref);
  }
  const layout = arrangeCanvas(value.layout, edit, refs);
  reads.set(key, { status: "ready", layout });
  const insertedCard = insertedWidget(value.layout, layout, edit);
  return {
    key,
    path: marker(edit.id),
    objectId: edit.objectId,
    ...(insertedCard && { insertedCard }),
  };
}
