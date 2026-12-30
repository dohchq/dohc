import { isSafeRelativePath } from "./workspacePaths";
import { fileKindForPath } from "./kinds";
import { z } from "zod";
import { BROWSER_URL_MAX, cleanStartPageUrl, isWebAddress, parseUrl } from "./browserUrl";
import { WorkRecordId, WorkReference } from "./links";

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

/** The view a list widget saves. A missing view is a table. */
export const WidgetView = z
  .strictObject({ ...view, field: fieldId.optional() })
  .partial({ search: true, filters: true, sort: true });

const coordinate = z.number().min(-1_000_000).max(1_000_000);
export const WidgetBounds = z.strictObject({
  x: coordinate,
  y: coordinate,
  width: z.number().min(240).max(8000),
  height: z.number().min(160).max(8000),
});
export type WidgetBounds = z.infer<typeof WidgetBounds>;
const placed = {
  z: z.int().nonnegative(),
  bounds: WidgetBounds,
};
// A layout and its Room, work and browser cards keep fields this version doesn't know, so a canvas a newer dohc saved
// still opens and is saved whole by older ones. Everything else here refuses them. For that to keep working:
// - Save something new as a new optional field on the layout or a card, declared last. A new value in an old field, a
//   new field inside bounds, view or browser, or a new version closes the canvas on every older dohc.
// - Never give a card a field another card type has, or `source`, `choice` or `privateThread`, which the apps add to a
//   card in memory.
// - Invited people get only the fields services/sync-relay/src/sharedLayout.ts names.
/** The Room or a widget for a work reference. */
export const WorkCard = z.looseObject({
  sticky: z.literal(true).optional(),
  view: WidgetView.optional(),
  id: z.uuid(),
  reference: z.union([z.literal("room"), WorkReference]),
  ...placed,
});
/** A page's title on one line, as a heading or a card's saved title. */
export const pageTitle = (title: string | undefined) =>
  (title ?? "")
    .replace(/[\p{Cc}\s]+/gu, " ")
    .trim()
    .slice(0, 200)
    .trim();

/** A page's own title, or "" when Chromium made it from the address, which can carry sign-in tokens. */
export function safeBrowserTitle(raw: string | undefined, current: string): string {
  const title = pageTitle(raw);
  let url: URL | undefined;
  try {
    url = new URL(current);
  } catch {}
  const host = url?.host ?? "";
  // The query or fragment, which a title made from the address shows.
  const tails = [url?.search, url?.hash].map((tail) => tail?.slice(1) ?? "");
  const derived =
    title.toLowerCase() === "about:blank" ||
    /^[a-z][a-z\d+.-]*:\/\//i.test(title) ||
    (!!host && title.startsWith(host) && /^([/?#]|$)/.test(title.slice(host.length))) ||
    tails.some((tail) => tail.length > 3 && title.includes(tail.slice(0, 40)));
  return derived ? "" : title;
}

// Only a web address the person can visit. A saved name or password would sync with the canvas.
const BrowserStartUrl = z
  .string()
  .min(1)
  .max(BROWSER_URL_MAX)
  .refine(
    (value) => isWebAddress(parseUrl(value)),
    "Use an http or https address without a name or password.",
  );
/** A web page placed on the canvas. Each card is its own browser, even for the same address. */
export const BrowserCard = z.looseObject({
  id: z.uuid(),
  reference: z.literal("browser"),
  ...placed,
  sticky: z.literal(true).optional(),
  browser: z.strictObject({
    url: BrowserStartUrl,
    title: z.string().trim().min(1).max(200).optional(),
    profile: z.enum(["default", "incognito"]).optional(),
  }),
});
export const KnownCard: z.ZodType<KnownCard> = z.union([WorkCard, BrowserCard]);
const isWork = (reference: string) => WorkReference.safeParse(reference).success;
const isKnownReference = (reference: string) =>
  reference === "room" || reference === "browser" || isWork(reference);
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
// Code sees only the fields it knows. The others travel with the object.
type Known<T> = { [K in keyof T as string extends K ? never : K]: T[K] };
export type WorkCard = Known<z.infer<typeof WorkCard>>;
export type BrowserCard = Known<z.infer<typeof BrowserCard>>;
export type KnownCard = WorkCard | BrowserCard;
export type Card = z.infer<typeof placement>;
export const isKnownCard = (card: Card): card is KnownCard => isKnownReference(card.reference);
export const isWorkCard = (card: Card): card is WorkCard =>
  card.reference === "room" || isWork(card.reference);
export const isBrowserCard = (card: Card): card is BrowserCard => card.reference === "browser";
/** The work references a canvas's widgets show. The Room, browsers and newer card types have none. */
export const workReferences = (cards: readonly Pick<Card, "reference">[]) =>
  cards.flatMap((card) => (isWork(card.reference) ? [card.reference] : []));

export const Layout = z.looseObject({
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
export type Layout = Known<z.infer<typeof Layout>>;

export const print = (layout: Layout) => JSON.stringify(Layout.parse(layout), null, 2) + "\n";

export function starterTitle(titles: readonly string[], source?: string) {
  const used = new Set(titles.map((title) => title.toLowerCase()));
  for (let n = 1; ; n++) {
    const suffix = (source ? " copy" : "") + (n === 1 ? "" : " " + n);
    const title =
      (source
        ? source
            .slice(0, 64 - suffix.length)
            .replace(/\p{Cs}/gu, "\uFFFD")
            .trimEnd()
        : "Canvas") + suffix;
    if (!used.has(title.toLowerCase())) return title;
  }
}

export function newCanvas(title: string, id: string = crypto.randomUUID()): Layout {
  return Layout.parse({
    version: 1,
    id,
    title,
    roomId: null,
    channelName: title.trim() + " " + id.slice(0, 12),
    cards: [],
  });
}

export const roomSize = [434, 610] as const;

/** Only for a fresh phone creation. Read existing Room IDs from the layout. */
export const createdRoomId = (requestId: string) => "channel-" + requestId;

export const CreateCanvas = z
  .strictObject({
    autoTitle: z.literal("available").optional(),
    requestId: z.uuidv4().lowercase(),
    title: Layout.shape.title
      .normalize()
      .max(64)
      .refine((value) => !/[\p{Cc}\p{Cs}]/u.test(value)),
  })
  .refine(({ autoTitle, title }) => !autoTitle || /^Canvas(?: \d+)?$/.test(title));
export type CreateCanvas = z.infer<typeof CreateCanvas>;

const folderPattern = /^canvas-[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/iu;
export const CanvasFolder = z.string().regex(folderPattern);

export const inkPath = (folder: string) =>
  folder + "/Drawing-" + folder.slice("canvas-".length) + ".excalidraw";

export const isCanvasFolder = (path: string | undefined) =>
  path !== undefined && folderPattern.test(path);

export function isCanvasFile(path: string) {
  const folder = path.split("/", 1)[0]!;
  return (
    isCanvasFolder(folder) && (path === folder + "/canvas.dohc.json" || path === inkPath(folder))
  );
}

// A canvas's own background: a page that runs, a picture, or both. The picture
// shows wherever the page doesn't run. An earlier picture format wins.
const backgroundPictures = ["svg", "png", "webp", "jpg", "jpeg"].map(
  (extension) => "canvas.background." + extension,
);
const backgroundPage = "canvas.background.html";

export type CanvasBackgroundPaths = { page?: string; picture?: string };

export function canvasBackground(
  folder: string,
  files: { has(path: string): boolean },
): CanvasBackgroundPaths | undefined {
  const present = (name: string) => files.has(folder + "/" + name);
  const picture = backgroundPictures.find(present);
  const page = present(backgroundPage) ? folder + "/" + backgroundPage : undefined;
  if (!page && !picture) return undefined;
  return { ...(page && { page }), ...(picture && { picture: folder + "/" + picture }) };
}

export function isCanvasBackground(path: string) {
  const [folder, name, ...rest] = path.split("/");
  return (
    rest.length === 0 &&
    name !== undefined &&
    isCanvasFolder(folder) &&
    (name === backgroundPage || backgroundPictures.includes(name))
  );
}

// What an owner's agent reads when listing canvases in a home.
export const CanvasListInput = z.strictObject({});
const CanvasListItem = z.strictObject({
  folder: CanvasFolder,
  title: z.string(),
  widgetCount: z.int().nonnegative(),
  drawing: z.string().optional(),
});
export const CanvasListResult = z.strictObject({
  canvases: z.array(CanvasListItem),
});

// What a Room run or owner's agent reads of a canvas: its title, the
// folder for attachments, Sketch and current placements, excluding the Room.
export const CanvasReadInput = z.strictObject({
  canvas: CanvasFolder.optional(),
});
/**
 * Says which state of a widget an edit was made from, so it can tell when someone changed it: a
 * hash of the saved card at home, and only its bounds on a canvas received from someone else.
 */
export const WidgetRevision = z.string().regex(/^[a-f\d]{64}$/);
// A canvas received from someone else never carries `view` or `occupied`: a
// saved search or filter is its owner's. It has `revision` only with Edit.
export const CanvasReadResult = z.strictObject({
  title: z.string(),
  folder: z.string(),
  references: z.array(WorkReference),
  widgets: z.array(
    WorkCard.pick({ id: true, bounds: true, view: true })
      .extend({
        reference: WorkReference,
        revision: WidgetRevision.optional(),
        filePath: z.string().min(1).optional(),
      })
      .strict(),
  ),
  // Space taken by other widgets, without addresses or question content.
  occupied: z
    .array(
      z.union([
        z.strictObject({ kind: z.literal("browser"), id: z.uuid(), bounds: WidgetBounds }),
        z.strictObject({ kind: z.enum(["room", "decision"]), bounds: WidgetBounds }),
      ]),
    )
    .optional(),
  drawing: z.string().optional(),
});

const existingWidget = {
  canvas: CanvasFolder.optional(),
  widgetId: z.uuid(),
  revision: WidgetRevision,
};
export const CanvasUpdateInput = z.strictObject({
  ...existingWidget,
  view: WidgetView.optional(),
  bounds: WidgetBounds.optional(),
});
export const CanvasUpdateResult = z.strictObject({
  title: z.string(),
  widgetId: z.uuid(),
  view: WidgetView.optional(),
  bounds: WidgetBounds,
  revision: WidgetRevision,
});
export const CanvasRemoveInput = z.strictObject(existingWidget);
// What placing the widget again needs.
export const CanvasRemoveResult = z.strictObject({
  title: z.string(),
  widgetId: z.uuid(),
  reference: WorkReference,
  view: WidgetView.optional(),
  bounds: WidgetBounds,
});

export class LayoutConflict extends Error {
  constructor() {
    super("Another edit changed this canvas.");
  }
}

function merge<T>(before: T, mine: T, theirs: T) {
  const prior = JSON.stringify(before);
  const next = JSON.stringify(mine);
  const saved = JSON.stringify(theirs);
  if (next === prior || next === saved) return theirs;
  if (saved === prior) return mine;
  throw new LayoutConflict();
}

/** What a newer dohc saved on a layout or a card, beside the fields this one knows. */
const newerFields = (known: { shape: object }, saved: object): Record<string, unknown> =>
  Object.fromEntries(Object.entries(saved).filter(([name]) => !Object.hasOwn(known.shape, name)));

/** Whether a newer dohc saved something here that this version can't see into. */
export const hasNewerSettings = (layout: Layout) =>
  [
    newerFields(Layout, layout),
    ...layout.cards.map((c) =>
      isDecisionCard(c)
        ? newerFields(DecisionCard, c)
        : isKnownCard(c)
          ? newerFields(isBrowserCard(c) ? BrowserCard : WorkCard, c)
          : c,
    ),
  ].some((fields) => Object.keys(fields).length > 0);

// Cards are independent. A concurrent edit or removal of the same card needs a choice.
export function sameCanvas(a: Layout, b: Pick<Layout, "id" | "roomId" | "channelName">) {
  return a.id === b.id && a.roomId === b.roomId && a.channelName === b.channelName;
}
export function mergeLayout(base: Layout, local: Layout, disk: Layout): Layout {
  if (
    base.deleted ||
    disk.deleted ||
    local.deleted ||
    !sameCanvas(base, disk) ||
    !sameCanvas(base, local)
  )
    throw new LayoutConflict();
  const index = (layout: Layout) => new Map(layout.cards.map((c) => [c.id, c]));
  const [before, mine, theirs] = [
    index(Layout.parse(base)),
    index(Layout.parse(local)),
    index(disk),
  ] as const;
  // Equivalent concurrent placements can differ only in generated identity.
  // Preserve the local widget and its mounted guest; keep browsers and unfamiliar card types by id.
  const placement = (c: WorkCard) =>
    JSON.stringify([
      c.reference,
      c.bounds,
      c.view ?? { kind: "table" },
      c.sticky,
      newerFields(WorkCard, c),
    ]);
  const added = new Set(
    [...mine.values()]
      .filter((c): c is WorkCard => !before.has(c.id) && isWorkCard(c))
      .map(placement),
  );
  // A poll has one pairing. Independently placing it must not make
  // opposite choices appear to refer to the same picture.
  const paired = [...mine.values()].filter(isDecisionCard);
  for (const c of theirs.values()) {
    if (!mine.has(c.id) && !before.has(c.id) && isDecisionCard(c)) {
      const existing = decisionOn(paired, c.decision);
      if (existing) {
        if (
          before.has(existing.id) ||
          JSON.stringify(existing.decision.images) !== JSON.stringify(c.decision.images) ||
          JSON.stringify(newerFields(DecisionCard, existing)) !==
            JSON.stringify(newerFields(DecisionCard, c))
        )
          throw new LayoutConflict();
        theirs.delete(c.id);
      }
    }
    if (!mine.has(c.id) && !before.has(c.id) && isWorkCard(c) && added.has(placement(c)))
      theirs.delete(c.id);
  }
  const cards = [...new Set([...mine.keys(), ...theirs.keys()])].flatMap(
    (id) => merge(before.get(id), mine.get(id), theirs.get(id)) ?? [],
  );
  if (cards.filter((c) => c.reference === "room").length > 1) throw new LayoutConflict();
  const was = newerFields(Layout, base);
  const ours = newerFields(Layout, local);
  const saved = newerFields(Layout, disk);
  // A field one side removed stays undefined here, which print leaves out.
  const newer = Object.fromEntries(
    Object.keys({ ...saved, ...ours }).map((name) => [
      name,
      merge(was[name], ours[name], saved[name]),
    ]),
  );
  const kept = { ...disk, ...newer, cards };
  // A person naming an automatic tab wins even if they kept its original text.
  if (base.autoTitle && !local.autoTitle && disk.autoTitle)
    return { ...kept, title: local.title, autoTitle: undefined };
  if (base.autoTitle && !disk.autoTitle && local.autoTitle) return kept;
  const name = ({ title, autoTitle }: Layout) => ({ title, autoTitle });
  return { ...kept, ...merge(name(base), name(local), name(disk)) };
}

/**
 * Combines two saved layouts that changed apart. Two computers holding the same pair get the same
 * text, whichever copy each calls its own. Throws when both changed one card, or a copy is unreadable.
 */
export function combineLayouts(base: string, one: string, other: string): string {
  const [first, second] = one < other ? [one, other] : [other, one];
  const read = (text: string) => Layout.parse(JSON.parse(text));
  return print(mergeLayout(read(base), read(first), read(second)));
}

type Shown = Pick<WorkCard, "reference" | "view">;
/**
 * Two cards are the same Widget when they show one source in the same kind of view, grouped or
 * dated by the same field. A missing view is a table. Saved search, filters and sort don't count.
 */
export const sameWidget = (a: Shown, b: Shown) =>
  a.reference === b.reference &&
  (a.view?.kind ?? "table") === (b.view?.kind ?? "table") &&
  a.view?.field === b.view?.field;

export const nextZ = (cards: readonly { z: number }[]) =>
  cards.reduce((top, c) => Math.max(top, c.z), 0) + 1;

const key = z.string().min(1).max(256);
const path = z.string().min(1).max(1024);
// A comparison is a view of a Room poll. Clients without that view keep the
// card opaque and answer in the Room. No path, reply or draft goes in the layout.
const option = z.string().min(1).max(200);
const question = { threadId: key, messageId: key };
export const DecisionPlacement = z.strictObject({
  ...question,
  images: z.array(z.strictObject({ option, path })).length(2),
});
export type DecisionPlacement = z.infer<typeof DecisionPlacement>;
export const DecisionCard = z.looseObject({
  id: z.uuid(),
  reference: z.literal("decision"),
  ...placed,
  decision: z.strictObject({
    ...question,
    images: z.array(z.strictObject({ option, attachmentId: key })).length(2),
  }),
});
export type DecisionCard = z.infer<typeof DecisionCard>;
export function isDecisionCard(card: Card): card is DecisionCard {
  return card.reference === "decision" && DecisionCard.safeParse(card).success;
}

type PictureMessage = {
  id: string;
  threadId: string;
  deletedAtMs?: number;
  attachments?: readonly {
    threadId: string;
    messageId: string;
    attachmentId: string;
    pathHint?: string;
    objectId?: string;
    headingAnchor?: string;
  }[];
};
type PicturePoll = {
  threadId: string;
  messageId: string;
  state: string;
  options?: readonly string[];
};
type Bound = DecisionCard["decision"];

// Match a path only at placement time. From then on, follow the exact
// attachment through renames and use the poll's own labels and order.
function pictures(input: DecisionPlacement | Bound, message: PictureMessage, poll: PicturePoll) {
  const { threadId, messageId, images } = input;
  if (
    message.deletedAtMs !== undefined ||
    message.threadId !== threadId ||
    message.id !== messageId ||
    poll.threadId !== threadId ||
    poll.messageId !== messageId ||
    poll.options?.length !== 2 ||
    poll.options[0] === poll.options[1] ||
    images.length !== 2
  )
    return;
  const frames = [];
  for (const option of poll.options) {
    const pick = images.find((i) => i.option === option);
    if (!pick) return;
    const matches = message.attachments?.filter(
      (a) =>
        a.threadId === threadId &&
        a.messageId === messageId &&
        ("path" in pick ? a.pathHint === pick.path : a.attachmentId === pick.attachmentId),
    );
    if (matches?.length !== 1) return;
    const { attachmentId, pathHint: path, objectId, headingAnchor } = matches[0]!;
    if (
      !path ||
      !objectId?.trim() ||
      headingAnchor ||
      !isSafeRelativePath(path) ||
      fileKindForPath(path).displayKind !== "image"
    )
      return;
    frames.push({ option, attachmentId, path, objectId });
  }
  if (frames[0]!.attachmentId === frames[1]!.attachmentId || frames[0]!.path === frames[1]!.path)
    return;
  return frames;
}
export function bindDecision(
  input: DecisionPlacement,
  message: PictureMessage,
  poll: PicturePoll,
): Bound | undefined {
  if (poll.state !== "open") return;
  const frames = pictures(input, message, poll);
  if (frames)
    return {
      threadId: input.threadId,
      messageId: input.messageId,
      images: frames.map(({ option, attachmentId }) => ({ option, attachmentId })),
    };
}
export function decisionImages(bound: Bound, message: PictureMessage, poll: PicturePoll) {
  return pictures(bound, message, poll);
}

export function decisionOn(cards: readonly Card[], ask: Pick<Bound, "threadId" | "messageId">) {
  return cards.find(
    (c): c is DecisionCard =>
      isDecisionCard(c) &&
      c.decision.threadId === ask.threadId &&
      c.decision.messageId === ask.messageId,
  );
}

/** The next free spot beside the Room, below anything already placed there. */
export function boundsBesideRoom(
  cards: readonly Card[],
  { width, height }: Pick<WidgetBounds, "width" | "height">,
) {
  const room = cards.find((c) => c.reference === "room")?.bounds;
  const x = room ? room.x + room.width + 24 : 0;
  let y = room?.y ?? 0;

  for (const { bounds: b } of [...cards].sort((a, b) => a.bounds.y - b.bounds.y)) {
    if (
      b.x < x + width + 16 &&
      x < b.x + b.width + 16 &&
      b.y < y + height + 16 &&
      y < b.y + b.height + 16
    )
      y = b.y + b.height + 24;
  }
  return { x, y, width, height };
}

export function placeDecision(layout: Layout, decision: Bound, bounds?: WidgetBounds) {
  const { cards } = layout;
  const existing = decisionOn(cards, decision);
  if (existing) {
    if (JSON.stringify(existing.decision.images) !== JSON.stringify(decision.images))
      throw new LayoutConflict();
    return { layout, card: existing, status: "already-present" as const };
  }
  bounds ??= boundsBesideRoom(cards, { width: 820, height: 560 });
  const card = DecisionCard.parse({
    id: crypto.randomUUID(),
    reference: "decision",
    decision,
    bounds,
    z: nextZ(cards),
  });
  return { layout: { ...layout, cards: [...cards, card] }, card, status: "placed" as const };
}

export const CanvasSource = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("room") }),
  z.strictObject({ kind: z.literal("file"), path, objectId: key }),
  z.strictObject({
    kind: z.literal("app"),
    appRoot: path,
    publicationId: key,
    authorityRevision: z.int().nonnegative(),
  }),
  z.strictObject({
    kind: z.literal("table"),
    datasetId: key,
    tableId: key,
    recordId: WorkRecordId.optional(),
  }),
  z.strictObject({
    kind: z.literal("browser"),
    url: BrowserStartUrl.refine((url) => cleanStartPageUrl(url) === url),
  }),
]);
export type CanvasSource = z.infer<typeof CanvasSource>;
const sizes = {
  room: roomSize,
  app: [540, 560],
  table: [748, 470],
  file: [530, 490],
  browser: [760, 580],
} as const;
export function widgetSize(
  source:
    | { kind: "file"; path: string }
    | { kind: "table"; recordId?: WorkRecordId }
    | { kind: Exclude<CanvasSource["kind"], "file" | "table"> },
) {
  if (source.kind === "table" && source.recordId !== undefined) return { width: 360, height: 280 };
  const [width, height] =
    source.kind === "file" && fileKindForPath(source.path).displayKind === "markdown"
      ? ([336, 244] as const)
      : sizes[source.kind];
  return { width, height };
}

const addition = z.strictObject({ id: z.uuidv4(), bounds: placed.bounds, source: CanvasSource });
const change = z.strictObject({
  before: KnownCard,
  to: z.strictObject({ x: coordinate, y: coordinate }).nullable(),
});
const CanvasEdit = z.strictObject({
  requestId: z.uuidv4().lowercase(),
  id: Layout.shape.id,
  objectId: key,
  roomId: Layout.shape.roomId.unwrap(),
  channelName: Layout.shape.channelName,
});
export const CanvasStroke = z.strictObject({
  id: z.uuidv4(),
  points: z
    .array(z.strictObject({ x: coordinate, y: coordinate }))
    .min(2)
    .max(2000),
});
export type CanvasStroke = z.infer<typeof CanvasStroke>;
export const DrawCanvas = CanvasEdit.extend({
  drawingId: key.nullable(),
  strokes: z.array(CanvasStroke).min(1).max(100),
}).refine(({ strokes }) => new Set(strokes.map((s) => s.id)).size === strokes.length);
export type DrawCanvas = z.infer<typeof DrawCanvas>;

export const ArrangeCanvas = CanvasEdit.extend({
  changes: z.array(change).max(256),
  additions: z.array(addition).min(1).max(32).optional(),
}).refine(({ changes, additions = [] }) => {
  const ids = [...changes.map((c) => c.before.id), ...additions.map((c) => c.id)];
  return ids.length > 0 && new Set(ids).size === ids.length;
});
export type ArrangeCanvas = z.infer<typeof ArrangeCanvas>;

/**
 * What a person invited to a canvas may ask of its layout: new bounds for
 * widgets already on it, each with the bounds they last saw. It names nothing
 * else, so it can't add, remove or repoint a widget, or reach the Room's link.
 */
export const MoveWidgets = z.strictObject({
  canvasId: z.uuid(),
  moves: z
    .array(z.strictObject({ id: z.uuid(), from: WidgetBounds, to: WidgetBounds }))
    .min(1)
    .max(256)
    .refine((moves) => new Set(moves.map((move) => move.id)).size === moves.length),
});
export type MoveWidgets = z.infer<typeof MoveWidgets>;

const sameBounds = (a: WidgetBounds, b: WidgetBounds) =>
  a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

/**
 * The layout with every move made, the same layout when each was made already,
 * or a conflict when a widget is gone or has other bounds now. Only `bounds`
 * changes, so a caller can pass the owner's own saved copy.
 */
export function moveWidgets(disk: Layout, moves: MoveWidgets["moves"]): Layout {
  const wanted = new Map(moves.map((move) => [move.id, move]));
  let changed = false;
  const cards = disk.cards.map((card) => {
    const move = wanted.get(card.id);
    if (!move) return card;
    wanted.delete(card.id);
    if (sameBounds(card.bounds, move.to)) return card;
    if (!sameBounds(card.bounds, move.from)) throw new LayoutConflict();
    changed = true;
    return { ...card, bounds: move.to };
  });
  if (disk.deleted || wanted.size) throw new LayoutConflict();
  return changed ? { ...disk, cards } : disk;
}

/** A single Add can offer Undo only for the placement this write inserted.
 * A duplicate or replay also succeeds, but leaves the layout alone. */
export function insertedWidget(before: Layout, after: Layout, edit: ArrangeCanvas) {
  if (before === after || edit.changes.length || edit.additions?.length !== 1) return;
  const card = after.cards.at(-1);
  return card && card.id === edit.additions[0]!.id && isKnownCard(card) ? card : undefined;
}

/** Compare only the cards the phone touched. The saved order and every
 * other field come from the current layout. */
export function arrangeCanvas(
  disk: Layout,
  edit: ArrangeCanvas,
  references: ReadonlyMap<string, string> = new Map(),
): Layout {
  if (disk.deleted || !sameCanvas(disk, edit)) throw new LayoutConflict();
  const changes = new Map(edit.changes.map((c) => [c.before.id, c]));
  const cards: Card[] = [];
  for (const card of disk.cards) {
    const change = changes.get(card.id);
    if (!change) {
      cards.push(card);
      continue;
    }
    changes.delete(card.id);
    const { before, to } = change;
    const moved = to ? { ...before, bounds: { ...before.bounds, ...to } } : undefined;
    const result = merge<Card | undefined>(before, moved, card);
    if (result) cards.push(result);
  }
  for (const missing of changes.values()) if (missing.to) throw new LayoutConflict();
  let z = nextZ(cards);
  for (const { id, bounds, source } of edit.additions ?? []) {
    const reference =
      source.kind === "browser" || source.kind === "room" ? source.kind : references.get(id);
    if (!reference) throw new LayoutConflict();
    const existing = cards.find((c) => c.id === id);
    const parsed = KnownCard.safeParse({
      id,
      bounds,
      reference,
      z: existing?.z ?? z,
      ...(source.kind === "browser" && { browser: { url: source.url } }),
    });
    if (!parsed.success) throw new LayoutConflict();
    const card = parsed.data;
    if (existing) {
      if (JSON.stringify(existing) !== JSON.stringify(card)) throw new LayoutConflict();
      continue;
    }
    if (isWorkCard(card) && cards.some((c) => isWorkCard(c) && sameWidget(c, card))) continue;
    cards.push(card);
    z++;
  }
  return cards.length === disk.cards.length && cards.every((c, i) => c === disk.cards[i])
    ? disk
    : { ...disk, cards };
}
