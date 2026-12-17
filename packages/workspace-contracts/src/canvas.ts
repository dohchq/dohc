import { z } from "zod";
import { WorkReference } from "./links";

export const canvasFolder = (id: string) => "canvas-" + id;
export const marker = (id: string) => canvasFolder(id) + "/canvas.dohc.json";

const fieldId = z.string().uuid();
const value = z.union([z.string().max(4096), z.number().finite(), z.boolean(), z.null()]);
const filter = z.strictObject({ fieldId, value: z.union([value, z.array(value).max(100)]) });
const order = z.strictObject({ fieldId, direction: z.enum(["asc", "desc"]) });
const view = {
  kind: z.enum(["table", "board", "calendar"]),
  search: z.string().max(200),
  filters: z.array(filter).max(20),
  sort: order.nullable(),
};
export const CollectionTableView = z.strictObject({
  viewId: fieldId,
  name: z.string().trim().min(1).max(100),
  kind: view.kind,
  search: view.search,
  groupBy: fieldId.optional(),
  dateField: fieldId.optional(),
  filters: view.filters,
  sort: view.sort,
});
export type CollectionTableView = z.infer<typeof CollectionTableView>;

const coordinate = z.number().min(-1_000_000).max(1_000_000);
const placed = {
  z: z.int().nonnegative(),
  bounds: z.strictObject({
    x: coordinate,
    y: coordinate,
    width: z.number().min(240).max(8000),
    height: z.number().min(160).max(8000),
  }),
};
export const KnownCard = z.strictObject({
  sticky: z.literal(true).optional(),
  view: z
    .strictObject({ ...view, field: fieldId.optional() })
    .partial({ search: true, filters: true, sort: true })
    .optional(),
  id: z.uuid(),
  reference: z.union([z.literal("room"), WorkReference]),
  ...placed,
});
export const isKnownReference = (reference: string) =>
  reference === "room" || WorkReference.safeParse(reference).success;
// A card type from a newer dohc. Keep every field it saved and show no widget for it.
const opaque = z.looseObject({
  id: z.uuid(),
  reference: z
    .string()
    .min(1)
    .max(128)
    .refine((reference) => !isKnownReference(reference)),
  ...placed,
});
const placement = z.union([KnownCard, opaque]);
export type KnownCard = z.infer<typeof KnownCard>;
export type Card = z.infer<typeof placement>;
export const isKnownCard = (card: Card): card is KnownCard => isKnownReference(card.reference);
/** The work references a canvas's widgets show. The Room and newer card types have none. */
export const workReferences = (cards: readonly Card[]) =>
  cards.flatMap((card) =>
    WorkReference.safeParse(card.reference).success ? [card.reference] : [],
  );

export const Layout = z.strictObject({
  version: z.literal(1),
  deleted: z.literal(true).optional(),
  id: z.uuid(),
  title: z.string().trim().min(1).max(64),
  // Absent for explicit names, including when someone saves the suggested default.
  autoTitle: z.enum(["available", "generated"]).optional(),
  channelName: z.string().min(1).max(80),
  roomId: z.string().min(1).max(256).nullable(),
  cards: z.array(placement).refine((cards) => {
    const seen = new Set<string>();
    let room = false;
    for (const card of cards) {
      if (seen.has(card.id)) return false;
      seen.add(card.id);
      if (card.reference === "room") {
        if (room) return false;
        room = true;
      }
    }
    return true;
  }),
});
export type Layout = z.infer<typeof Layout>;

// What a private Room run reads of the canvas that started it: its title, the
// folder for attachments, Sketch and current placements, excluding the Room.
export const CanvasReadInput = z.strictObject({});
export const CanvasReadResult = z.strictObject({
  title: z.string(),
  folder: z.string(),
  references: z.array(WorkReference),
  widgets: z.array(KnownCard.pick({ id: true, bounds: true }).extend({ reference: WorkReference })),
  drawing: z.string().optional(),
});
