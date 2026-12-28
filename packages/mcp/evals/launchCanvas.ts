// The launch rehearsal needs only live page widgets and the existing Room.
// Persist the same layout that the sample grader reopens, including after retries.
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { CanvasPlaceInput } from "@dohc/cli/protocol";
import {
  boundsBesideRoom,
  canvasFolder,
  type CanvasReadInput,
  type CanvasRemoveInput,
  type CanvasUpdateInput,
  isWorkCard,
  Layout,
  marker,
  newCanvas,
  nextZ,
  print,
  roomSize,
  widgetSize,
  WorkCard,
  type WidgetBounds,
} from "@dohc/workspace-contracts/canvas";
import { formatChatWorkReferenceToken } from "@dohc/workspace-contracts/chat-mentions";
import type { z } from "zod";
import { writeText } from "./desktop";

export const checklist = "p7hfRZs0S1oNSo9JYhFbAwTEojLpjzBL9XpxN8C9z8A";
export const initialLayout = Layout.parse({
  ...newCanvas("Launch", "942c9309-f82d-45ed-9521-81994c565487"),
  roomId: "channel-market",
  cards: [
    {
      id: "aed2efc8-c2ac-46f3-879b-b624a53dd451",
      reference: "room",
      bounds: { x: 0, y: 0, width: roomSize[0], height: roomSize[1] },
      z: 0,
    },
    {
      id: "24683740-20b8-4cd5-ac2d-cc2089b9b368",
      reference: checklist,
      bounds: { x: 464, y: 20, width: 400, height: 280 },
      z: 1,
    },
  ],
});
export const layoutPath = marker(initialLayout.id);
const folder = canvasFolder(initialLayout.id);
const revision = (card: WorkCard) =>
  createHash("sha256")
    .update(JSON.stringify(WorkCard.parse(card)))
    .digest("hex");

export async function launchCanvasDesktop(
  root: string,
  paths: ReadonlyMap<string, string>,
  onWrite?: (path: string, hash: string) => void,
) {
  let layout = Layout.parse(JSON.parse(await readFile(join(root, layoutPath), "utf8")));
  // Keep parallel placement calls in order on disk and in the harness's write log.
  let saved = Promise.resolve();
  function save(cards: Layout["cards"]) {
    layout = { ...layout, cards };
    const content = print(layout);
    saved = saved.then(() => writeText(root, layoutPath, content, onWrite));
    return saved;
  }
  function pages(canvas?: string) {
    if (canvas && canvas !== folder) throw Error("Canvas not found.");
    return layout.cards.filter(isWorkCard).filter((card) => card.reference !== "room");
  }
  type Target = z.infer<typeof CanvasRemoveInput>;
  function current(target: Target) {
    const card = pages(target.canvas).find((c) => c.id === target.widgetId);
    if (!card || revision(card) !== target.revision) throw Error("Read the canvas again.");
    return card;
  }
  const receipt = (card: WorkCard) => ({
    title: layout.title,
    widgetId: card.id,
    bounds: card.bounds,
    revision: revision(card),
  });
  return {
    canvasList: () => ({
      canvases: [{ title: layout.title, folder, widgetCount: pages().length }],
    }),
    canvasRead: ({ canvas }: z.infer<typeof CanvasReadInput>) => {
      const widgets = pages(canvas).map((card) => ({
        id: card.id,
        reference: card.reference,
        bounds: card.bounds,
        revision: revision(card),
      }));
      return {
        title: layout.title,
        folder,
        references: widgets.map((w) => w.reference),
        widgets,
        occupied: layout.cards
          .filter((c) => c.reference === "room")
          .map(({ bounds }) => ({ kind: "room", bounds })),
      };
    },
    canvasPlace: async ({ canvas, reference, bounds, view }: CanvasPlaceInput) => {
      const path = reference && paths.get(reference);
      if (!reference || !path || view) throw Error("Choose an available page without a view.");
      const found = pages(canvas).find((card) => card.reference === reference);
      const card = found ?? {
        id: randomUUID(),
        reference,
        bounds: bounds ?? boundsBesideRoom(layout.cards, widgetSize({ kind: "file", path })),
        z: nextZ(layout.cards),
      };
      if (!found) await save([...layout.cards, card]);
      return {
        ...receipt(card),
        status: found ? "already-present" : "placed",
        link: formatChatWorkReferenceToken(reference),
      };
    },
    canvasUpdate: async (target: z.infer<typeof CanvasUpdateInput>) => {
      const card = current(target);
      if (!target.bounds || target.view) throw Error("Pass only bounds for a page.");
      const next = { ...card, bounds: target.bounds };
      await save(layout.cards.map((c) => (c.id === card.id ? next : c)));
      return receipt(next);
    },
    canvasRemove: async (target: Target) => {
      const { id, reference, bounds } = current(target);
      await save(layout.cards.filter((c) => c.id !== id));
      return { title: layout.title, widgetId: id, reference, bounds };
    },
  };
}

function overlap(a: number, length: number, b: number, span: number) {
  return Math.min(a + length, b + span) - Math.max(a, b);
}

const across = (a: WidgetBounds, b: WidgetBounds) => overlap(a.x, a.width, b.x, b.width);
const down = (a: WidgetBounds, b: WidgetBounds) => overlap(a.y, a.height, b.y, b.height);

export function checkLaunchCanvas(raw: string | undefined, brief: string, invite: string) {
  let layout: Layout;
  try {
    layout = Layout.parse(JSON.parse(raw ?? ""));
  } catch {
    return [{ name: "reopens the saved Launch canvas", pass: false }];
  }
  const { cards, ...metadata } = layout;
  const { cards: existing, ...original } = initialLayout;
  const pair = [brief, invite].map((ref) => cards.find((c) => c.reference === ref));
  const [a, b] = pair.map((c) => c?.bounds);
  const anchor = existing.find((c) => c.reference === checklist)!.bounds;
  const page = widgetSize({ kind: "file", path: "Market/Invite.md" });
  return [
    {
      name: "preserves the Room, checklist and original layout",
      pass:
        isDeepStrictEqual(metadata, original) &&
        isDeepStrictEqual(
          cards.filter((c) => existing.some((old) => old.id === c.id)),
          existing,
        ),
    },
    {
      name: "adds just the two original pages once each",
      pass:
        cards.length === existing.length + 2 && pair.every((c) => c && isWorkCard(c) && !c.view),
    },
    {
      name: "leaves the Room and checklist visible",
      pass: pair.every(
        (c) =>
          c &&
          existing.every(
            ({ bounds }) => across(c.bounds, bounds) <= 0 || down(c.bounds, bounds) <= 0,
          ),
      ),
    },
    // Either order or side of the checklist works. Allow staggered tops and
    // a gutter up to half a page. Bound the span so both fit in one view.
    {
      name: "fits two readable pages side by side near the checklist",
      pass:
        !!a &&
        !!b &&
        [a, b].every(({ width, height }) => width >= page.width && height >= page.height) &&
        across(a, b) <= 0 &&
        across(a, b) >= -page.width / 2 &&
        down(a, b) >= Math.min(a.height, b.height) / 2 &&
        a.width + b.width - across(a, b) <= 4 * page.width &&
        a.height + b.height - down(a, b) <= 4 * page.height &&
        [a, b].some(
          (box) => across(box, anchor) >= -page.width && down(box, anchor) >= -page.height,
        ),
      detail: JSON.stringify({ brief: a, invite: b, checklist: anchor }),
    },
  ];
}
