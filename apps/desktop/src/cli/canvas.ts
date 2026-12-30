import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { datasetColumnFields } from "@dohc/security-contract/dataset";
import {
  WidgetBounds,
  WorkCard,
  bindDecision,
  boundsBesideRoom,
  placeDecision,
  decisionOn,
  isDecisionCard,
  type DecisionPlacement,
} from "@dohc/workspace-contracts/canvas";
import { formatChatWorkReferenceToken } from "@dohc/workspace-contracts/chat-mentions";
import type { CanvasPlaceInput, CliResultByVerb } from "@dohc/cli/protocol";
import { swapEnginePrefix } from "@dohc/cli/thread-markdown";
import { documentWords } from "@dohc/interface-words/documents";
import {
  type Bounds,
  type CanvasView,
  isBrowserCard,
  isWorkCard,
  type Layout,
  marker,
  print,
  type Source,
  widgetSource,
  workReferences,
} from "../canvasLayout";
import { inkPath, isCanvasFolder } from "../canvasFolder";
import { placeCards, removeCard, savedView, tableView, widgetSize } from "../canvasPlacement";
import { relationTarget, validateTableView } from "../collectionTableViews";
import {
  isGeneratedRecordIdField,
  parsePage,
  tableRead,
} from "../renderer/transactionalCollectionModel";
import { resolveWorkspaceFile } from "../workspaces/workspaceAssets";
import {
  canvasFileTooLargeWords,
  MAX_CANVAS_FILE_BYTES,
} from "../workspaces/workspaceEngineCaptureLimits";
import {
  WORKSPACE_TEXT_EDITOR_MAX_BYTES,
  workspaceTextLimitReason,
} from "../workspaces/workspaceTextLimits";
import {
  awaitingTitle,
  type CanvasLayoutRecord,
  listCanvasLayouts,
  readCanvasLayout,
  readRoomLayout,
} from "../workspaces/roomLayout";
import { agentRoomStanding, ownRoomMessage, roomChannel, roomOf } from "../workspaces/room";
import { HIDDEN_IN_NAMES } from "@dohc/workspace-contracts/names";
import { isAppFolder } from "@dohc/workspace-core/sites";
import type { CliServerOptions, CliWorkspaceContext } from "./cliServer";
import { CliCommandError, refuseOwnerOnlyIn } from "./socketAdmission";
import { datasetAgent, editOrigin } from "./socketWriter";

const roomRequired = "Ask a local agent in a private canvas Room to do this.";
const ownerRequired = "Only the owner's agents can use canvas commands in this home.";
const runRefused = "This agent run can't use canvas commands.";
const ownCanvasRequired = "A Room run can only work on its own canvas.";

type CanvasAccess = { mode: "room"; room: { wireId: string; folder: string } } | { mode: "owned" };

function assertCanvasAccess(context: CliWorkspaceContext, options: CliServerOptions): CanvasAccess {
  if (context.readOnly || context.joined) throw new CliCommandError(ownerRequired);
  if (context.unmatchedRunSecret)
    throw new CliCommandError("This agent run ended. Start a new run to try again.");
  if (context.chainedRun) throw new CliCommandError(runRefused);
  const caller = context.callerRun;
  if (caller !== undefined) {
    if (caller.depth !== 0 || caller.dispatch !== "run") throw new CliCommandError(runRefused);
    if (caller.room) {
      if (
        !context.run?.runId ||
        context.connected ||
        context.run.runId !== caller.agentRunId ||
        context.run.agentId !== caller.agentId
      )
        throw new CliCommandError(ownCanvasRequired);
      return { mode: "room", room: caller.room };
    }
    return { mode: "owned" };
  }
  if (context.run !== undefined) {
    const active = options.agentRunSlot(context.workspaceId)?.run;
    if (
      !context.run.runId ||
      !active ||
      active.agentRunId !== context.run.runId ||
      active.agentId !== context.run.agentId ||
      active.depth !== 0 ||
      active.dispatch !== "run"
    )
      throw new CliCommandError(runRefused);
    if (active.room) return { mode: "room", room: active.room };
  }
  return { mode: "owned" };
}

export function keepCanvasLayout(path: string) {
  const name = path.toLowerCase();
  const folder = name.split("/")[0]!;
  if (
    isCanvasFolder(folder) &&
    (name === folder || name === marker(folder.slice("canvas-".length)))
  )
    throw new Error(
      "Leave the canvas folder and layout file in place. Use canvas place, update or remove for widgets.",
    );
}

// Receipts live only as long as the authenticated run. A second run in
// this Room must never inherit the first one's new lists.
const createdLists = new WeakMap<object, Pick<RoomBuild, "runId" | "created">>();

export type RoomBuild = {
  runId: string;
  created: Map<string, string>;
  check: () => void;
};

// A migration this run approves on a list it created keeps that list its
// own, at the new revision. A list from before the run never becomes one.
export function advanceCreatedList(
  context: CliWorkspaceContext,
  options: CliServerOptions,
  revision: { datasetId: string; revisionSha256: string },
): void {
  const active = options.agentRunSlot(context.workspaceId)?.run;
  const receipts = active?.room && createdLists.get(active.room);
  if (
    receipts &&
    receipts.runId === active?.agentRunId &&
    receipts.runId === context.run?.runId &&
    receipts.created.has(revision.datasetId)
  )
    receipts.created.set(revision.datasetId, revision.revisionSha256);
}

// `check` runs again as the layout is written.
type Visited<T> = { result: T; layout?: Layout; check?: () => void };

export async function withRoomLayout<T>(
  context: CliWorkspaceContext,
  options: CliServerOptions,
  visit: (
    layout: Layout,
    folder: string,
    check: () => void,
    build: RoomBuild,
  ) => Promise<Visited<T>>,
): Promise<T> {
  const { workspaceId, rootPath, run, store } = context;
  const current = () => options.agentRunSlot(workspaceId);
  const active = current()?.run;
  const room = active?.room;
  if (
    !run?.runId ||
    !active?.threadId ||
    !room ||
    !isCanvasFolder(room.folder) ||
    active.agentRunId !== run.runId ||
    active.agentId !== run.agentId ||
    active.depth !== 0 ||
    active.dispatch !== "run" ||
    context.connected ||
    context.joined ||
    context.readOnly ||
    !context.checkRoom
  )
    throw new CliCommandError(roomRequired);
  const channel = roomChannel(await store.getThread({ workspaceId, threadId: active.threadId }));
  if (
    channel?.folder !== room.folder ||
    roomOf(channel, await store.getChannelWireId({ workspaceId, channelId: channel.channelId }))
      ?.wireId !== room.wireId
  )
    throw new CliCommandError("This Room changed. Open the canvas and ask again.");
  const checkRoom = context.checkRoom;
  return visitCanvasLayout<T>(
    context,
    options,
    room.folder,
    () => readRoomLayout(rootPath, room.folder, room.wireId),
    "The canvas and Room no longer match. Reopen the intended canvas.",
    async () => {
      const verify = await checkRoom(room);
      return () => {
        const slot = current();
        if (
          !slot?.secret ||
          slot.run.agentRunId !== active.agentRunId ||
          slot.run.room?.wireId !== room.wireId
        )
          throw new CliCommandError("This Room run ended. Ask again in the Room.");
        verify();
      };
    },
    (layout, folder, check) => {
      let receipts = createdLists.get(room);
      if (receipts?.runId !== active.agentRunId) {
        receipts = { runId: active.agentRunId, created: new Map() };
        createdLists.set(room, receipts);
      }
      return visit(layout, folder, check, { ...receipts, check });
    },
  );
}

function shortCanvasTitle(input: string) {
  if (input.length > 64 || input.search(HIDDEN_IN_NAMES) !== -1) return;
  const title = input
    .trim()
    .replace(/\s+/gu, " ")
    .replace(/^["“]|["”]$/gu, "")
    .trim();
  if (
    !/[\p{L}\p{N}]/u.test(title) ||
    /^(?:new )?canvas(?: \d+)?$|^untitled$/iu.test(title) ||
    title.split(" ").length > 3
  )
    return;
  // Reserve two spaces for wide glyphs in the 155px tab.
  const width = title.replace(
    /[MW@%]|[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Extended_Pictographic}\uFF01-\uFF60]/gu,
    "xx",
  );
  if (width.length <= 18) return title;
}

export async function nameRoomCanvas(
  context: CliWorkspaceContext,
  options: CliServerOptions,
  suggestion: string,
) {
  const title = shortCanvasTitle(suggestion);
  if (!title) return;
  await withRoomLayout(context, options, async (layout) => ({
    result: undefined,
    layout: awaitingTitle(layout) ? { ...layout, title, autoTitle: "generated" } : undefined,
  }));
}

// The window opens a layout only up to this size, so an agent never saves a larger one.
function layoutBase64(record: CanvasLayoutRecord, layout: Layout): string {
  if (record.notUtf8) throw new CliCommandError(documentWords.notUtf8);
  const bytes = Buffer.from(print(layout));
  if (bytes.length > WORKSPACE_TEXT_EDITOR_MAX_BYTES)
    throw new CliCommandError(workspaceTextLimitReason(bytes.length));
  return bytes.toString("base64");
}

async function withOwnedCanvasLayout<T>(
  context: CliWorkspaceContext,
  options: CliServerOptions,
  requestedCanvas: string | undefined,
  visit: (layout: Layout, folder: string, check: () => void) => Promise<Visited<T>>,
): Promise<T> {
  const { workspaceId, rootPath, run } = context;
  const access = assertCanvasAccess(context, options);
  if (access.mode === "room") {
    if (requestedCanvas !== undefined && requestedCanvas !== access.room.folder)
      throw new CliCommandError(ownCanvasRequired);
    return withRoomLayout(context, options, visit);
  }
  let folder = requestedCanvas;
  if (folder === undefined) {
    const { canvases, unreadable } = await listCanvasLayouts(rootPath);
    if (canvases.length > 1) {
      const choices = canvases.map((entry) => `${entry.folder} (${entry.layout.title})`).join(", ");
      throw new CliCommandError(
        `Multiple canvases exist in this workspace. Pass canvas (one of: ${choices}).`,
      );
    }
    if (unreadable.length > 0)
      throw new CliCommandError(
        "Could not inspect all canvases in this workspace. Pass canvas explicitly.",
      );
    if (canvases.length === 0)
      throw new CliCommandError("This workspace has no canvases yet. Open a canvas in dohc first.");
    folder = canvases[0]!.folder;
  }
  const check = () => {
    if (run !== undefined) {
      const slot = options.agentRunSlot(workspaceId);
      if (!slot?.secret || slot.run.agentRunId !== run.runId || slot.run.depth !== 0)
        throw new CliCommandError("This agent run ended. Start a new run to try again.");
    }
  };
  return visitCanvasLayout(
    context,
    options,
    folder,
    () => readCanvasLayout(rootPath, folder),
    "The canvas layout id does not match its folder. Check the file.",
    () => check,
    visit,
  );
}

async function visitCanvasLayout<T>(
  context: CliWorkspaceContext,
  options: CliServerOptions,
  folder: string,
  read: () => Promise<CanvasLayoutRecord | null>,
  mismatch: string,
  guard: () => (() => void) | Promise<() => void>,
  visit: (layout: Layout, folder: string, check: () => void) => Promise<Visited<T>>,
): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const check = await guard();
    check();
    const record = await read().catch(() => {
      throw new CliCommandError(
        "Could not read this canvas. It may need a newer dohc. If dohc is up to date, check its layout file and reopen it.",
      );
    });
    if (!record) throw new CliCommandError(mismatch);
    if (record.layout.deleted)
      throw new CliCommandError("This canvas was deleted. Restore it in Canvases before using it.");
    check();
    const { layout, path, hash } = record;
    const next = await visit(layout, folder, check);
    if (!next.layout) return next.result;
    if (!context.writeFiles)
      throw new CliCommandError(
        "Can't save canvas changes here. Open the owning home and try again.",
      );
    const saved = await context.writeFiles(
      [
        {
          path,
          expectedSha256: hash,
          contentBase64: layoutBase64(record, next.layout),
        },
      ],
      editOrigin(context.writer),
      randomUUID(),
      {
        expectedVersionId: "main",
        check(target) {
          check();
          next.check?.();
          if (target !== path) throw new Error("The layout path changed. Reopen the canvas.");
        },
      },
    );
    if (saved.ok) {
      try {
        await options.onWrite?.(context, { path });
      } catch (error) {
        options.onError?.(error);
      }
      return next.result;
    }
    if (saved.currentSha256 === undefined) throw new CliCommandError(saved.reason);
  }
  throw new CliCommandError(
    "The canvas is still changing. Try again when the other edit finishes.",
  );
}

async function receivedCanvas(context: CliWorkspaceContext, requested?: string) {
  if (context.joined || !context.receivedCanvas) throw new CliCommandError(ownerRequired);
  const canvas = await context.receivedCanvas();
  if (requested && requested !== canvas.folder)
    throw new CliCommandError("Choose the shared canvas from canvas list.");
  return canvas;
}

/**
 * A widget's revision on a canvas someone shared: its bounds, packed as four doubles. An agent
 * there can change only the bounds, and a revision made from the owner's whole card would show
 * that something hidden changed. The server compares these bounds with the owner's own.
 */
export function receivedRevision({ x, y, width, height }: Bounds): string {
  const bytes = Buffer.alloc(32);
  [x, y, width, height].forEach((value, i) => bytes.writeDoubleBE(value, i * 8));
  return bytes.toString("hex");
}

function receivedBounds(revision: string): Bounds | undefined {
  const bytes = Buffer.from(revision, "hex");
  const [x, y, width, height] = [0, 8, 16, 24].map((at) => bytes.readDoubleBE(at));
  return WidgetBounds.safeParse({ x, y, width, height }).data;
}

async function moveReceivedWidget(
  context: CliWorkspaceContext,
  target: ExistingWidget & { view?: CanvasView; bounds?: Bounds },
): Promise<CliResultByVerb["canvasUpdate"]> {
  const { widgetId, bounds } = target;
  const { title, folder, widgets } = await receivedCanvas(context, target.canvas);
  if (target.view || !bounds)
    throw new CliCommandError(
      "On a canvas someone shared with you, you can change only a widget's bounds. Its owner sets the view.",
    );
  if (!context.moveReceivedWidgets) throw new CliCommandError("Reopen this shared canvas.");
  const from = receivedBounds(target.revision);
  if (
    !from ||
    !widgets.some(({ id }) => id === widgetId) ||
    !(await context.moveReceivedWidgets({
      canvasId: folder.slice("canvas-".length),
      moves: [{ id: widgetId, from, to: bounds }],
    }))
  )
    throw new CliCommandError("This widget wasn't found or has changed. Read the canvas again.");
  return { title, widgetId, bounds, revision: receivedRevision(bounds) };
}

export async function listCanvases(
  context: CliWorkspaceContext,
  options: CliServerOptions,
): Promise<CliResultByVerb["canvasList"]> {
  if (context.readOnly) {
    const { title, folder, widgets, drawing } = await receivedCanvas(context);
    return {
      canvases: [{ folder, title, widgetCount: widgets.length, ...(drawing ? { drawing } : {}) }],
    };
  }
  const access = assertCanvasAccess(context, options);
  async function summary(folder: string, layout: Layout) {
    const drawing = inkPath(folder);
    const drawn = (await lstat(join(context.rootPath, drawing)).catch(() => null))?.isFile();
    const widgetCount = layout.cards.filter(
      (card) => (isWorkCard(card) && card.reference !== "room") || isDecisionCard(card),
    ).length;
    return { folder, title: layout.title, widgetCount, ...(drawn ? { drawing } : {}) };
  }
  if (access.mode === "room") {
    return withRoomLayout(context, options, async (layout, folder, check) => {
      const canvas = await summary(folder, layout);
      check();
      return { result: { canvases: [canvas] } };
    });
  }
  const { canvases, unreadable } = await listCanvasLayouts(context.rootPath);
  if (unreadable.length)
    throw new CliCommandError(
      "Could not inspect all canvases in this workspace. Check their layout files and try again.",
    );
  return {
    canvases: await Promise.all(canvases.map(({ folder, layout }) => summary(folder, layout))),
  };
}

// Parsed first, so a card just written and the same card read back agree.
const widgetRevision = (card: WorkCard) =>
  createHash("sha256")
    .update(JSON.stringify(WorkCard.parse(card)))
    .digest("hex");

async function canvasSource(context: CliWorkspaceContext, reference: string) {
  const link = await context.canvasLink?.(reference);
  return link?.reference === reference && link.open ? widgetSource(link.open) : undefined;
}

async function describeList(
  context: CliWorkspaceContext,
  source: Extract<Source, { kind: "table" }>,
) {
  const described = await context.dataset?.(
    {
      action: "describe",
      workspaceId: context.workspaceId,
      datasetPath: source.path,
      expectedDatasetId: source.datasetId,
    },
    datasetAgent(context.writer),
  );
  if (
    described?.kind !== "description" ||
    described.dataset.datasetId !== source.datasetId ||
    described.dataset.archived ||
    !described.dataset.operations.some(
      (op) => op.tableId === source.tableId && op.kind === "read" && op.readOnly,
    )
  )
    throw new CliCommandError(
      "This list is unavailable. Choose a current table with a read operation.",
    );
  return described.dataset;
}

// A work link can outlive the row. Verify just its typed key through an approved read.
// Only the opaque reference reaches the layout, even when a read returns more fields.
async function checkTablePlacement(
  context: CliWorkspaceContext,
  source: Extract<Source, { kind: "table" }>,
  check: () => void,
) {
  const dataset = await describeList(context, source);
  const { recordId, tableId } = source;
  if (recordId === undefined) return;
  const fieldId = dataset.tables.find((table) => table.tableId === tableId)?.primaryKeyFieldId;
  const read = tableRead(dataset.operations, tableId);
  if (!fieldId || !read?.fieldIds.includes(fieldId))
    throw new CliCommandError(
      "This list needs a read operation that includes its primary key to show one record.",
    );
  check();
  const reply = await context.dataset?.(
    {
      action: "invoke",
      workspaceId: context.workspaceId,
      datasetPath: source.path,
      expectedDatasetId: source.datasetId,
      revision: dataset.revision,
      revisionSha256: dataset.revisionSha256,
      operationId: read.operationId,
      input: { limit: 1, filters: [{ fieldId, value: recordId }] },
      idempotencyKey: randomUUID(),
    },
    datasetAgent(context.writer),
  );
  if (reply?.kind !== "invoked")
    throw new CliCommandError(
      "Could not check this record. Check the list and your access, then try again.",
    );
  if (parsePage(reply.result, read.fieldIds, 1).rows[0]?.id !== recordId)
    throw new CliCommandError(
      "This record is unavailable. Check its ID and type or choose a current record.",
    );
}

// The window offers only readable fields other than the record's own id, a date
// field for a calendar, and what validateTableView accepts.
async function listView(
  context: CliWorkspaceContext,
  source: Source | undefined,
  view: CanvasView,
): Promise<CanvasView> {
  if (source?.kind !== "table" || source.recordId !== undefined)
    throw new CliCommandError(
      "Only a list widget has a view. Omit view for a record, page or app.",
    );
  const dataset = await describeList(context, source);
  const table = dataset.tables.find((table) => table.tableId === source.tableId);
  const read = tableRead(dataset.operations, source.tableId);
  const fields = (table ? datasetColumnFields(table) : []).filter(
    (field) => read?.fieldIds.includes(field.fieldId) && !isGeneratedRecordIdField(field),
  );
  const used = [view.field, view.sort?.fieldId, ...(view.filters ?? []).map((f) => f.fieldId)];
  if (used.some((id) => id !== undefined && !fields.some((field) => field.fieldId === id)))
    throw new CliCommandError(
      "This view names a field this list can't show. Describe the list and use readable field IDs.",
    );
  if (view.kind === "table" && view.field !== undefined)
    throw new CliCommandError(
      "A table view doesn't use field. Omit field, or choose board or calendar.",
    );
  if (
    view.kind === "calendar" &&
    !fields.some((field) => field.fieldId === view.field && field.type === "date")
  )
    throw new CliCommandError(
      "A calendar view needs a date field. Pass a readable date field ID as field.",
    );
  // Without the related list's key type, a key the list's read refuses would look fine.
  const unknown = fields.find(
    (field) =>
      field.type === "relation" &&
      !relationTarget(field, dataset) &&
      view.filters?.some((filter) => filter.fieldId === field.fieldId && filter.value !== null),
  );
  if (unknown) throw new CliCommandError(`Choose a valid filter for ${unknown.name}.`);
  const shown = tableView("", view);
  try {
    validateTableView(shown, dataset, source.tableId);
  } catch (error) {
    throw new CliCommandError(error instanceof Error ? error.message : String(error));
  }
  return savedView(shown);
}

function savedWidget(layout: Layout, { widgetId, revision }: ExistingWidget): WorkCard {
  const card = layout.cards.find((card) => card.id === widgetId);
  if (card && (!isWorkCard(card) || card.reference === "room"))
    throw new CliCommandError(
      "Only a page, app, list or record widget can be changed or removed. Choose another widget ID.",
    );
  if (!card || widgetRevision(card) !== revision)
    throw new CliCommandError("This widget wasn't found or has changed. Read the canvas again.");
  return card;
}

type ExistingWidget = { canvas?: string; widgetId: string; revision: string };

export async function updateWidget(
  context: CliWorkspaceContext,
  options: CliServerOptions,
  target: ExistingWidget & { view?: CanvasView; bounds?: Bounds },
): Promise<CliResultByVerb["canvasUpdate"]> {
  if (!target.view && !target.bounds)
    throw new CliCommandError("Nothing to change. Pass view, bounds or both.");
  if (context.readOnly) return moveReceivedWidget(context, target);
  return withOwnedCanvasLayout(context, options, target.canvas, async (layout, _folder, check) => {
    const card = savedWidget(layout, target);
    const view = target.view
      ? await listView(context, await canvasSource(context, card.reference), target.view)
      : card.view;
    check();
    const bounds = target.bounds ?? card.bounds;
    const next: WorkCard = { ...card, bounds, ...(view ? { view } : {}) };
    const revision = widgetRevision(next);
    const result = {
      title: layout.title,
      widgetId: card.id,
      ...(view ? { view } : {}),
      bounds,
      revision,
    };
    if (revision === target.revision) return { result };
    return {
      result,
      layout: { ...layout, cards: layout.cards.map((c) => (c.id === card.id ? next : c)) },
    };
  });
}

export async function removeWidget(
  context: CliWorkspaceContext,
  options: CliServerOptions,
  target: ExistingWidget,
): Promise<CliResultByVerb["canvasRemove"]> {
  return withOwnedCanvasLayout(context, options, target.canvas, async (layout, _folder, check) => {
    const { id, reference, view, bounds } = savedWidget(layout, target);
    const source = await canvasSource(context, reference);
    // A source that no longer resolves may be an app that is still open.
    const assertClosed = () => {
      if (
        source?.kind !== "file" &&
        source?.kind !== "table" &&
        options.appOpen?.(context.workspaceId, id) !== false
      )
        throw new CliCommandError(
          "The app may still be open, so the widget wasn't removed. On the canvas, open the widget's … menu and choose Remove from canvas.",
        );
    };
    check();
    assertClosed();
    return {
      result: {
        title: layout.title,
        widgetId: id,
        reference,
        // A plain table saves no view. Naming it keeps a put-back from matching another view of the list.
        ...(view
          ? { view }
          : source?.kind === "table" && source.recordId === undefined
            ? { view: { kind: "table" } }
            : {}),
        bounds,
      },
      layout: removeCard(layout, id),
      check: assertClosed,
    };
  });
}

// A Room or automation can still read the placement geometry. It must never
// turn a work link from a conversation into a source address by placing it.
function ownerCanReadFiles(context: CliWorkspaceContext, options: CliServerOptions) {
  try {
    refuseOwnerOnlyIn(context, options);
    return true;
  } catch (error) {
    if (error instanceof CliCommandError) return false;
    throw error;
  }
}

export async function readCanvas(
  context: CliWorkspaceContext,
  options: CliServerOptions,
  canvas?: string,
): Promise<CliResultByVerb["canvasRead"]> {
  if (context.readOnly) return receivedCanvas(context, canvas);
  return withOwnedCanvasLayout(
    context,
    options,
    canvas,
    async ({ title, cards }, folder, check) => {
      const references = [...new Set(workReferences(cards))];
      const paths =
        references.length && context.canvasFiles && ownerCanReadFiles(context, options)
          ? await context.canvasFiles(references)
          : undefined;
      const drawing = inkPath(folder);
      const drawn = (await lstat(join(context.rootPath, drawing)).catch(() => null))?.isFile();
      check();
      const files = paths && ownerCanReadFiles(context, options) ? paths : undefined;
      const widgets = cards.flatMap((c) =>
        isWorkCard(c) && c.reference !== "room"
          ? [
              {
                id: c.id,
                bounds: c.bounds,
                ...(c.view ? { view: c.view } : {}),
                reference: c.reference,
                ...(files?.has(c.reference) ? { filePath: files.get(c.reference)! } : {}),
                revision: widgetRevision(c),
              },
            ]
          : [],
      );
      const occupied = cards.flatMap((c): NonNullable<CliResultByVerb["canvasRead"]["occupied"]> =>
        c.reference === "room"
          ? [{ kind: "room", bounds: c.bounds }]
          : isBrowserCard(c)
            ? [{ kind: "browser", id: c.id, bounds: c.bounds }]
            : isDecisionCard(c)
              ? [{ kind: "decision", bounds: c.bounds }]
              : [],
      );
      return {
        result: {
          title,
          folder,
          references: widgets.map((w) => w.reference),
          widgets,
          ...(occupied.length ? { occupied } : {}),
          ...(drawn ? { drawing } : {}),
        },
      };
    },
  );
}

// The Room question and its files already exist. Only their identities and
// the option bindings go on the canvas. No message is sent by this command.
async function comparePictures(
  context: CliWorkspaceContext,
  options: CliServerOptions,
  layout: Layout,
  folder: string,
  input: DecisionPlacement,
  bounds?: Bounds,
): Promise<Visited<CliResultByVerb["canvasPlace"]>> {
  const { workspaceId, store } = context;
  const threadId = swapEnginePrefix(input.threadId, "th_", "thread-");
  const messageId = swapEnginePrefix(input.messageId, "msg_", "message-");
  const channel = roomChannel(await store.getThread({ workspaceId, threadId }));
  const room =
    channel &&
    roomOf(channel, await store.getChannelWireId({ workspaceId, channelId: channel.channelId }));
  if (!room || room.folder !== folder || room.wireId !== layout.roomId)
    throw new CliCommandError("Choose a question from this canvas’s Room.");
  const check = () => {
    if (agentRoomStanding(options.roomHome?.(workspaceId) ?? null, room) !== "open")
      throw new CliCommandError(
        "Only a private Room can place a comparison. Check sharing and try again.",
      );
  };
  check();
  const poll = (await store.listThreadDecisions(workspaceId, threadId)).find(
    (d) => d.messageId === messageId,
  );
  if (!poll) throw new CliCommandError("Choose an open poll in this Room.");
  const message = await store.getMessage({ workspaceId, messageId });
  if (
    message.author.kind !== "agent" ||
    !ownRoomMessage(options.roomHome?.(workspaceId) ?? null)(message)
  )
    throw new CliCommandError("Choose an open question from your agent in this Room.");
  const decision = bindDecision({ ...input, threadId, messageId }, message, poll);
  if (!decision)
    throw new CliCommandError(
      "Match both choices of an open poll to two different attached image paths.",
    );
  for (const { attachmentId } of decision.images) {
    const file = message.attachments.find((a) => a.attachmentId === attachmentId);
    if (
      !file?.objectId ||
      !file.pathHint ||
      (await context.fileObjectIdForPath(file.pathHint)) !== file.objectId
    )
      throw new CliCommandError(
        "An attached image moved or is unavailable. Check the original files.",
      );
  }
  check();
  const existing = decisionOn(layout.cards, decision);
  if (existing && JSON.stringify(existing.decision.images) !== JSON.stringify(decision.images))
    throw new CliCommandError(
      "This question already has a different pairing. Check the comparison on the canvas.",
    );
  const { layout: next, card, status } = placeDecision(layout, decision, bounds);
  return {
    check,
    ...(status === "placed" ? { layout: next } : {}),
    result: {
      title: layout.title,
      widgetId: card.id,
      bounds: card.bounds,
      revision: createHash("sha256").update(JSON.stringify(card)).digest("hex"),
      status,
    },
  };
}

export async function placeWidget(
  context: CliWorkspaceContext,
  options: CliServerOptions,
  target: CanvasPlaceInput,
): Promise<CliResultByVerb["canvasPlace"]> {
  const { reference } = target;
  return withOwnedCanvasLayout<CliResultByVerb["canvasPlace"]>(
    context,
    options,
    target.canvas,
    async (layout, folder, check) => {
      if (target.decision)
        return comparePictures(context, options, layout, folder, target.decision, target.bounds);
      if (!reference) throw new CliCommandError("Give a work reference or a decision.");
      const { title, cards } = layout;
      const found = await canvasSource(context, reference);
      const source =
        found && target.view
          ? { ...found, view: await listView(context, found, target.view) }
          : found;
      const unavailable =
        "Choose an available Markdown page, app, list or record. Make a work link first.";
      if (!source) throw new CliCommandError(unavailable);
      if (source.kind === "file") {
        // The engine may still have a snapshot after an external change.
        const file = await resolveWorkspaceFile(context.rootPath, source.path).catch(() => null);
        if (!file || file.resolvedPath !== source.path) throw new CliCommandError(unavailable);
        const info = await lstat(file.realTarget).catch(() => null);
        if (!info?.isFile()) throw new CliCommandError(unavailable);
        if (info.size > MAX_CANVAS_FILE_BYTES)
          throw new CliCommandError(canvasFileTooLargeWords("This page", info.size, true));
      } else if (source.kind === "table") {
        if (!target.view) await checkTablePlacement(context, source, check);
      } else if (source.kind !== "app") {
        throw new CliCommandError(unavailable);
      } else {
        const folder = join(context.rootPath, source.path);
        const names = new Set(await readdir(folder).catch(() => []));
        const marker = names.has("app.publish.json") ? "app.publish.json" : "index.html";
        if (
          !isAppFolder(source.path, names) ||
          !(await lstat(join(folder, marker)).catch(() => null))?.isFile()
        )
          throw new CliCommandError(
            "Add app.publish.json to place this folder as an app, or keep an index.html with nothing to build.",
          );
      }
      check();
      const size = widgetSize(source);
      const at = boundsBesideRoom(cards, size);
      const placed = placeCards(
        layout,
        [{ source, reference }],
        at,
        size,
        at,
        target.view ? "view" : "reference",
      );
      const added = placed.layout !== layout;
      const card = WorkCard.parse({
        ...placed.focus,
        ...(added && target.bounds ? { bounds: target.bounds } : {}),
      });
      const receipt = {
        title,
        widgetId: card.id,
        bounds: card.bounds,
        revision: widgetRevision(card),
        link: formatChatWorkReferenceToken(reference),
      };
      if (!added) return { result: { ...receipt, status: "already-present" } };
      return {
        layout: { ...layout, cards: [...layout.cards, card] },
        result: { ...receipt, status: "placed" },
      };
    },
  );
}
