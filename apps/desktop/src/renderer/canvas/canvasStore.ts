import { LayoutConflict, mergeLayout } from "@dohc/workspace-contracts/canvas";
export { LayoutConflict, mergeLayout, sameCanvas } from "@dohc/workspace-contracts/canvas";
import type { WorkReferenceOpen } from "@dohc/workspace-contracts/links";
import { z } from "zod";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import { prepareVisibilityPolicy } from "@dohc/security-contract/visibility-policy";
import { classifyEngineFilePath } from "@dohc/security-contract/engine-path-floor";
import type { WorkspaceListingVisibility } from "../../ipc/bridgeContract";
import { Layout, canvasFolder, marker, print, widgetSource, isWorkCard } from "../../canvasLayout";
export {
  Layout,
  canvasFolder,
  isBrowserCard,
  isKnownCard,
  isWorkCard,
  marker,
  workReferences,
} from "../../canvasLayout";
import { type ChatChannelRecord, isWorkspaceVisibilityPolicyPath } from "../../ipc/bridgeContract";
import { isCanvasFolder } from "../../canvasFolder";
import { bridge } from "../bridge";
import type { Source } from "./types";

export type CanvasRecord = { layout: Layout; hash: string; channel: ChatChannelRecord };
export function markerId(path: string) {
  const name = bridge().platform === "win32" ? path.toLowerCase().replaceAll("\\", "/") : path;
  const folder = name.split("/")[0]!;
  return isCanvasFolder(folder) && name === folder + "/canvas.dohc.json"
    ? folder.slice("canvas-".length)
    : undefined;
}
const identity = (channel: ChatChannelRecord) => channel.wireId ?? channel.id;

export { newCanvas } from "@dohc/workspace-contracts/canvas";

// An agent placing widgets can replace the layout while dohc reads it, and the
// new layout is there to read.
const REPLACED_DURING_READ =
  /changed while dohc was reading it|could not confirm this is the same file/;

// Needs no Room, so a received share's copy of a canvas folder reads it too.
export async function readLayout(workspaceId: string, id: string) {
  const relativePath = marker(z.uuid().parse(id));
  let result;
  for (let attempt = 1; !result; attempt += 1) {
    try {
      result = await bridge().readWorkspaceText({ workspaceId, relativePath });
    } catch (error) {
      if (attempt === 3 || !REPLACED_DURING_READ.test(String(error))) throw error;
    }
  }
  try {
    if (result.truncated) throw Error("This canvas is too large to open.");
    const layout = Layout.parse(JSON.parse(result.text));
    if (layout.id !== id) throw Error("The layout belongs to a different canvas.");
    return { layout, hash: result.contentHash };
  } catch (cause) {
    throw new OccupiedFolder("This folder contains a different or unreadable canvas layout.", {
      cause,
    });
  }
}

/** Adds a paragraph to the end of a note that isn't open. */
export async function addToNote(
  { workspaceId, versionId: expectedVersionId, path: relativePath }: NoteFile,
  words: string,
) {
  const at = { workspaceId, relativePath, expectedVersionId };
  const file = await bridge().readWorkspaceText(at);
  if (file.truncated || file.notUtf8) throw Error("The file is too large or isn’t plain text.");
  const { status } = await bridge().writeWorkspaceText({
    ...at,
    text: file.text ? file.text + "\n\n" + words : words,
    expectedContentHash: file.contentHash,
  });
  if (status !== "written") throw Error("The note changed while dohc saved it.");
}
export type NoteFile = { workspaceId: string; versionId: string; path: string };

export class OccupiedFolder extends Error {}
// The layout belongs to the version it was made in, and another one is open now.
export class LayoutVersionChanged extends Error {}
export async function saveCanvas(
  workspaceId: string,
  layout: Layout,
  expectedContentHash: string,
  expectedVersionId?: string,
) {
  const result = await bridge().writeWorkspaceText({
    workspaceId,
    relativePath: marker(layout.id),
    text: print(layout),
    expectedContentHash,
    ...(expectedVersionId !== undefined ? { expectedVersionId } : {}),
  });
  if (result.status === "conflict") throw new LayoutConflict();
  if (result.status === "version-changed") throw new LayoutVersionChanged();
  return result.contentHash;
}

export async function saveChanges(
  workspaceId: string,
  base: CanvasRecord,
  layout: Layout,
  versionId?: string,
) {
  try {
    return { ...base, layout, hash: await saveCanvas(workspaceId, layout, base.hash, versionId) };
  } catch (error) {
    if (!(error instanceof LayoutConflict)) throw error;
    const disk = await readLayout(workspaceId, layout.id);
    const merged = mergeLayout(base.layout, layout, disk.layout);
    return {
      ...base,
      layout: merged,
      hash: await saveCanvas(workspaceId, merged, disk.hash, versionId),
    };
  }
}

const isRoom = (c: ChatChannelRecord) => c.kind === "channel" && c.type === "chat";

function matchingRoom(layout: Layout, channels: readonly ChatChannelRecord[]) {
  return channels.find(
    (c) =>
      isRoom(c) &&
      c.folderPath === canvasFolder(layout.id) &&
      (layout.roomId ? identity(c) === layout.roomId : c.name === layout.channelName),
  );
}

// Rooms by folder, in their listed order, so a home with many canvases finds
// each canvas's Room without scanning every channel.
function roomsByFolder(channels: readonly ChatChannelRecord[]) {
  const rooms = new Map<string, ChatChannelRecord[]>();
  for (const c of channels) {
    if (!isRoom(c) || !c.folderPath) continue;
    const list = rooms.get(c.folderPath);
    if (list) list.push(c);
    else rooms.set(c.folderPath, [c]);
  }
  return rooms;
}

async function openIndexed(
  workspaceId: string,
  id: string,
  rooms: ReadonlyMap<string, readonly ChatChannelRecord[]>,
): Promise<CanvasRecord> {
  const { layout, hash } = await readLayout(workspaceId, id);
  const channel = matchingRoom(layout, rooms.get(canvasFolder(layout.id)) ?? []);
  if (!channel || !layout.roomId) throw Error("The room for this canvas is unavailable.");
  return { layout, hash, channel };
}

/** The wire id of the canvas's Room, or null while the Room has none. */
export async function readRoomWire(
  workspaceId: string,
  id: string,
  expectedHash?: string,
): Promise<string | null> {
  const [{ layout, hash }, { channels }] = await Promise.all([
    readLayout(workspaceId, id),
    bridge().listChatChannels({ workspaceId, localOnly: true, omitFileThreads: true }),
  ]);
  if (expectedHash !== undefined && expectedHash !== hash)
    throw Error("The canvas changed. Check what’s included before sharing again.");
  return matchingRoom(layout, channels)?.wireId ?? null;
}

export function openCanvas(
  workspaceId: string,
  id: string,
  channels: readonly ChatChannelRecord[],
): Promise<CanvasRecord> {
  return openIndexed(workspaceId, id, roomsByFolder(channels));
}

// Retrying a creation may finish its marker, but must never adopt an existing folder.
export async function createCanvas(
  workspaceId: string,
  plan: Layout,
  versionId?: string,
): Promise<CanvasRecord> {
  const folderPath = canvasFolder(plan.id);
  let fresh = false;
  try {
    await bridge().createWorkspaceFolder({
      workspaceId,
      relativePath: folderPath,
      exclusive: true,
    });
    fresh = true;
  } catch (error) {
    // An interrupted create can leave a valid marker. A read error alone
    // doesn't prove the folder is occupied by someone else's work.
    const listing = await bridge().listWorkspaceFiles({ workspaceId });
    if (
      !listing.folders?.includes(folderPath) ||
      listing.cached ||
      listing.visibility.status !== "ready"
    )
      throw error;
    if (!listing.files.some((f) => f.path === marker(plan.id)))
      throw new OccupiedFolder(
        "This folder is in use. Choose New canvas to start in a new folder.",
        { cause: error },
      );
  }
  if (fresh)
    await bridge().createWorkspaceFile({
      workspaceId,
      relativePath: marker(plan.id),
      initialText: print(plan),
      exclusive: true,
    });
  // This creation owns the folder it just made, so no other Room can be there.
  // The marker is written first, so a retry after a lost reply still resumes it.
  if (fresh && !plan.roomId) {
    const failures: unknown[] = [];
    const track = <T>(work: Promise<T>) =>
      work.catch((error: unknown) => {
        failures.push(error);
        throw error;
      });
    const [read, created] = await Promise.allSettled([
      track(readLayout(workspaceId, plan.id)),
      track(
        bridge().createChatChannel({
          workspaceId,
          folderPath,
          name: plan.channelName,
          type: "chat",
        }),
      ),
    ]);
    if (read.status === "rejected" || created.status === "rejected") throw failures[0];
    const { layout, hash } = read.value;
    if (layout.channelName !== plan.channelName)
      throw new OccupiedFolder(
        "Another canvas uses this folder. Choose New canvas to start in a new folder.",
      );
    const cards = layout.cards.length ? layout.cards : plan.cards;
    const finished = { ...layout, cards, roomId: identity(created.value.channel) };
    return {
      layout: finished,
      channel: created.value.channel,
      hash: await saveCanvas(workspaceId, finished, hash, versionId),
    };
  }
  const { layout, hash } = await readLayout(workspaceId, plan.id);
  if (layout.channelName !== plan.channelName)
    throw new OccupiedFolder(
      "Another canvas uses this folder. Choose New canvas to start in a new folder.",
    );
  const { channels } = await bridge().listChatChannels({
    workspaceId,
    localOnly: true,
    omitFileThreads: true,
  });
  let channel = matchingRoom(layout, channels);
  if (!channel) {
    if (layout.roomId || channels.some((c) => c.folderPath === folderPath))
      throw new OccupiedFolder(
        "This folder belongs to a different Room. Choose New canvas to start in a new folder.",
      );
    channel = (
      await bridge().createChatChannel({
        workspaceId,
        folderPath,
        name: layout.channelName,
        type: "chat",
      })
    ).channel;
  }
  if (layout.roomId) return { layout, hash, channel };
  const cards = layout.cards.length ? layout.cards : plan.cards;
  const finished = { ...layout, cards, roomId: identity(channel) };
  return {
    layout: finished,
    channel,
    hash: await saveCanvas(workspaceId, finished, hash, versionId),
  };
}

// A canvas opens only with a Room in its own folder, so the Room list names
// every canvas that can open. Read those markers while the file walk runs;
// a marker without a Room can only be unavailable.
// A caller that no longer wants the home aborts signal, which stops the canvas
// reads still to start.
export async function loadHome(workspaceId: string, signal?: AbortSignal) {
  await bridge().openWorkspace({ workspaceId });
  signal?.throwIfAborted();
  // Read first: if the version changes while the rest loads, the home it names is
  // not the open one and loads again.
  const { versions, activeVersionId } = await bridge().listWorkspaceVersions({ workspaceId });
  signal?.throwIfAborted();
  const version = {
    id: activeVersionId,
    name: versions.find(({ id }) => id === activeVersionId)?.name,
  };
  const reading = new AbortController();
  const onAbort = () => reading.abort(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  const canvases = bridge()
    .listChatChannels({ workspaceId, localOnly: true, omitFileThreads: true })
    .then(({ channels }) => {
      const ids = new Set<string>();
      for (const c of channels) {
        if (isRoom(c) && c.folderPath && isCanvasFolder(c.folderPath))
          ids.add(c.folderPath.slice("canvas-".length));
      }
      return readCanvases(workspaceId, [...ids], channels, reading.signal).then((read) => ({
        ...read,
        ids,
      }));
    });
  const listing = bridge().listWorkspaceFiles({ workspaceId, allowCached: true });
  try {
    const [files, read] = await Promise.all([listing, canvases]);
    // Report canvases in the order a full listing names them: markers, then Rooms.
    const order = new Map<string, number>();
    for (const { path } of files.files) {
      const id = markerId(path);
      if (id !== undefined && !order.has(id)) order.set(id, order.size);
    }
    for (const id of read.ids) if (!order.has(id)) order.set(id, order.size);
    const failed = new Set(read.unavailable);
    const unavailable = [...order.keys()].filter((id) => failed.has(id) || !read.ids.has(id));
    const rank = (r: CanvasRecord) => order.get(r.layout.id)!;
    const records = read.records.sort(
      (a, b) => b.channel.createdAtMs - a.channel.createdAtMs || rank(a) - rank(b),
    );
    return { records, unavailable, files, version };
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reading.abort();
  }
}

const CANVAS_READS = 16;

export async function readCanvases(
  workspaceId: string,
  ids: string[],
  channels: readonly ChatChannelRecord[],
  signal?: AbortSignal,
) {
  const rooms = roomsByFolder(channels);
  const opened: (CanvasRecord | undefined)[] = Array.from({ length: ids.length });
  let next = 0;
  async function work() {
    while (next < ids.length) {
      signal?.throwIfAborted();
      const index = next++;
      try {
        opened[index] = await openIndexed(workspaceId, ids[index]!, rooms);
      } catch {
        opened[index] = undefined;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CANVAS_READS, ids.length) }, work));
  signal?.throwIfAborted();
  const records: CanvasRecord[] = [];
  const unavailable: string[] = [];
  for (const [index, record] of opened.entries()) {
    if (record) records.push(record);
    else unavailable.push(ids[index]!);
  }
  records.sort((a, b) => b.channel.createdAtMs - a.channel.createdAtMs);
  return { records, unavailable };
}

// The T3 Code threads on a canvas. They stay on this device, so its layout doesn't list them.
export async function threadsOn(workspaceId: string, canvasId: string) {
  return (await bridge().listCanvasThreads({ workspaceId, canvasId })) ?? [];
}

export async function referenceFor(workspaceId: string, source: Source) {
  if (source.kind === "room" || source.kind === "browser") return source.kind;
  return bridge().makeWorkReference({
    workspaceId,
    target:
      source.kind === "table"
        ? {
            kind: "data",
            datasetPath: source.path,
            tableId: source.tableId,
            expectedDatasetId: source.datasetId,
          }
        : { kind: source.kind, path: source.path },
  });
}

// Whether widgets should look up their sources again after this activity: the
// set of paths or a visibility rule changed, or the engine captured a change at
// a file a widget shows. A rename outside dohc reaches the engine only after
// the watcher reports it, so the lookup the watcher starts can still find the
// old file; the capture of that file is when the engine agrees it is gone.
export function activityMovesSources(
  event: { paths?: readonly string[]; pathSetChanged?: boolean },
  sources: ReadonlyMap<string, Source>,
  platform: NodeJS.Platform,
) {
  if (!event.paths || event.pathSetChanged) return true;
  const shown = new Set<string>();
  for (const source of sources.values()) if (source.kind === "file") shown.add(source.path);
  return event.paths.some(
    (path) => shown.has(path) || isWorkspaceVisibilityPolicyPath(path, platform),
  );
}

// Widgets in a batch that fails keep the sources they had. When every batch
// fails, as when the engine stops, the lookup fails so widgets keep their sources.
export async function resolveCards<S = Source>(
  workspaceId: string,
  references: string[],
  kept: ReadonlyMap<string, S> = new Map(),
  toSource = widgetSource as (open: WorkReferenceOpen | null, versionId?: string) => S | undefined,
) {
  return (await resolveCardsReporting(workspaceId, references, kept, toSource)).sources;
}

/** As `resolveCards`, also saying whether any batch of references went unread. */
export async function resolveCardsReporting<S = Source>(
  workspaceId: string,
  references: string[],
  kept: ReadonlyMap<string, S> = new Map(),
  toSource = widgetSource as (open: WorkReferenceOpen | null, versionId?: string) => S | undefined,
) {
  const sources = new Map<string, S>();
  const unread = new Set<string>();
  function keep(reference: string) {
    unread.add(reference);
    const source = kept.get(reference);
    if (source) sources.set(reference, source);
  }
  let failure: { error: unknown } | null = null;
  let answered = false;
  for (let i = 0; i < references.length; i += 64) {
    const batch = references.slice(i, i + 64);
    let links;
    try {
      ({ links } = await bridge().describeWorkReferences({ workspaceId, references: batch }));
      answered = true;
    } catch (error) {
      failure ??= { error };
      for (const reference of batch) keep(reference);
      continue;
    }
    // A mixed IPC result hides individual read errors as unavailable links.
    // On its own, a failed reference rejects while a missing one still answers.
    await Promise.all(
      links.map(async ({ reference, open, kind, versionId }) => {
        if (batch.length > 1 && open === null && kind === null) {
          try {
            const answer = await bridge().describeWorkReferences({
              workspaceId,
              references: [reference],
            });
            open = answer.links[0]?.open ?? null;
            versionId = answer.links[0]?.versionId;
          } catch {
            keep(reference);
            return;
          }
        }
        const source = toSource(open, versionId);
        if (source) sources.set(reference, source);
      }),
    );
  }
  if (failure && !answered) throw failure.error;
  return { sources, unread, missed: unread.size > 0 };
}

// Only a current resolution can open History. A warm widget can keep a stale
// source through a failed lookup, but must not advertise its name here.
export function listHistoryCards(
  cards: Layout["cards"],
  lookup: { sources: ReadonlyMap<string, Source>; unread: ReadonlySet<string> },
  visibility: WorkspaceListingVisibility,
  files: ReadonlySet<string>,
  deletedFolders: ReadonlySet<string>,
  offers: ReadonlyMap<string, { name: string; open(): void }>,
) {
  if (visibility.status !== "ready") return [];
  const policy = prepareVisibilityPolicy(visibility.rules);
  const seen = new Set<string>();
  return cards.flatMap((card) => {
    if (!isWorkCard(card) || lookup.unread.has(card.reference)) return [];
    const history = offers.get(card.id);
    const source = lookup.sources.get(card.reference);
    if (!history || source?.kind !== "table") return [];
    const { path, datasetId, tableId } = source;
    const key = JSON.stringify([datasetId, tableId]);
    if (
      seen.has(key) ||
      !files.has(path) ||
      isSharedWithMePath(path) ||
      deletedFolders.has(path.split("/")[0]!) ||
      classifyEngineFilePath(path).kind !== "tracked" ||
      policy(path).visibility === "hidden"
    )
      return [];
    seen.add(key);
    return [{ id: card.id, ...history }];
  });
}
