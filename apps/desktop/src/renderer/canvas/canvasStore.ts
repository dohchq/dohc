import { LayoutConflict, mergeLayout } from "@dohc/workspace-contracts/canvas";
export { LayoutConflict, mergeLayout, sameCanvas } from "@dohc/workspace-contracts/canvas";
import type { WorkReferenceOpen } from "@dohc/workspace-contracts/links";
import { z } from "zod";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import { prepareVisibilityPolicy } from "@dohc/security-contract/visibility-policy";
import { classifyEngineFilePath } from "@dohc/security-contract/engine-path-floor";
import type { WorkspaceListingVisibility } from "../../ipc/bridgeContract";
import {
  Layout,
  canvasFolder,
  isMain,
  marker,
  print,
  widgetSource,
  isWorkCard,
} from "../../canvasLayout";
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
import { openVersionOf, reopenKeyOf } from "../documentVersionKey";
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
export async function readLayout(workspaceId: string, id: string, expectedVersionId?: string) {
  const relativePath = marker(z.uuid().parse(id));
  let result;
  for (let attempt = 1; !result; attempt += 1) {
    try {
      result = await bridge().readWorkspaceText({
        workspaceId,
        relativePath,
        ...(expectedVersionId !== undefined && { expectedVersionId }),
      });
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

// Folders and Rooms belong to the workspace. The marker belongs to the version that
// started it. A retry may finish that marker, but must never adopt an empty folder.
export async function createCanvas(
  workspaceId: string,
  plan: Layout,
  versionId?: string,
  prepare?: (folder: string) => Promise<void>,
): Promise<CanvasRecord> {
  const folderPath = canvasFolder(plan.id);
  const initialSession = reopenKeyOf(workspaceId);
  let fresh = false;
  try {
    await bridge().createWorkspaceFolder({
      workspaceId,
      relativePath: folderPath,
      exclusive: true,
    });
    fresh = true;
  } catch (error) {
    // New notes belong only in the folder this attempt exclusively created.
    // A retry has the finished references and never runs preparation again.
    if (prepare) throw error;
    // An interrupted create can leave a valid marker. A read error alone
    // doesn't prove the folder is occupied by someone else's work.
    const versionAtListing = openVersionOf(workspaceId);
    const listing = await bridge().listWorkspaceFiles({ workspaceId });
    if (
      !listing.folders?.includes(folderPath) ||
      listing.cached ||
      listing.visibility.status !== "ready"
    )
      throw error;
    if (!listing.files.some((f) => f.path === marker(plan.id))) {
      // OccupiedFolder discards the pending plan. The listing can miss its
      // marker during a switch away and back, even while the old desk is
      // still open and the engine already reports the original version.
      if (versionId !== undefined) {
        const { activeVersionId } = await bridge().listWorkspaceVersions({ workspaceId });
        if (
          activeVersionId !== versionId ||
          (versionAtListing !== undefined && versionAtListing !== versionId) ||
          reopenKeyOf(workspaceId) !== initialSession
        )
          throw new LayoutVersionChanged();
      }
      throw new OccupiedFolder(
        "This folder is in use. Choose New canvas to start in a new folder.",
        { cause: error },
      );
    }
  }
  if (fresh) {
    // Claim the folder before preparing any notes. A retry can only resume
    // a marked creation. The final save fills in the new references and Room.
    await bridge().createWorkspaceFile({
      workspaceId,
      relativePath: marker(plan.id),
      initialText: print(plan),
      exclusive: true,
      ...(versionId !== undefined && { expectedVersionId: versionId }),
    });
    if (prepare) await prepare(folderPath);
  }
  const createRoom = () =>
    bridge().createChatChannel({
      workspaceId,
      folderPath,
      name: plan.channelName,
      type: "chat",
    });
  let saved;
  let channel: ChatChannelRecord | undefined;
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
      track(readLayout(workspaceId, plan.id, versionId)),
      track(createRoom()),
    ]);
    if (read.status === "rejected" || created.status === "rejected") throw failures[0];
    saved = read.value;
    channel = created.value.channel;
  } else {
    saved = await readLayout(workspaceId, plan.id, versionId);
  }
  const { layout, hash } = saved;
  if (layout.channelName !== plan.channelName)
    throw new OccupiedFolder(
      "Another canvas uses this folder. Choose New canvas to start in a new folder.",
    );
  if (!channel) {
    const { channels } = await bridge().listChatChannels({
      workspaceId,
      localOnly: true,
      omitFileThreads: true,
    });
    channel = matchingRoom(layout, channels);
    if (!channel) {
      if (layout.roomId || channels.some((c) => c.folderPath === folderPath))
        throw new OccupiedFolder(
          "This folder belongs to a different Room. Choose New canvas to start in a new folder.",
        );
      channel = (await createRoom()).channel;
    }
    if (layout.roomId) return { layout, hash, channel };
  }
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
  const canvases = readAllCanvases(workspaceId, reading.signal);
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

/** Every canvas whose Room is in this home, as saved now. */
export async function readAllCanvases(workspaceId: string, signal?: AbortSignal) {
  const { channels } = await bridge().listChatChannels({
    workspaceId,
    localOnly: true,
    omitFileThreads: true,
  });
  const ids = new Set<string>();
  for (const c of channels) {
    if (isRoom(c) && c.folderPath && isCanvasFolder(c.folderPath))
      ids.add(c.folderPath.slice("canvas-".length));
  }
  return { ...(await readCanvases(workspaceId, [...ids], channels, signal)), ids };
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

export async function referenceFor(workspaceId: string, source: Source, retained?: string) {
  // Another device or version can have a different reference to the same work.
  // Resolve the one we were given again so a replacement at the path can't take its place.
  if (retained !== undefined) {
    const { links } = await bridge().describeWorkReferences({
      workspaceId,
      references: [retained],
    });
    const link = links.find((entry) => entry.reference === retained);
    const here =
      link && isMain(link.versionId) ? widgetSource(link.open, link.versionId) : undefined;
    if (source.kind === "file" && here?.kind === "file" && here.path === source.path)
      return retained;
    if (
      source.kind === "table" &&
      source.recordId === undefined &&
      here?.kind === "table" &&
      here.recordId === undefined &&
      here.path === source.path &&
      here.datasetId === source.datasetId &&
      here.tableId === source.tableId
    )
      return retained;
    throw Error(
      source.kind === "file"
        ? "This file moved or is unavailable. Open the link again to find the original."
        : "This list changed or is unavailable. Open its menu again.",
    );
  }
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
            ...(source.recordId !== undefined && { recordId: source.recordId }),
          }
        : source.kind === "file" && source.expectedObjectId
          ? { kind: "file", path: source.path, expectedObjectId: source.expectedObjectId }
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
  const policy = prepareVisibilityPolicy(visibility.rules, visibility.ignoresCase);
  const seen = new Set<string>();
  return cards.flatMap((card) => {
    if (!isWorkCard(card) || lookup.unread.has(card.reference)) return [];
    const history = offers.get(card.id);
    const source = lookup.sources.get(card.reference);
    if (!history || source?.kind !== "table" || source.recordId !== undefined) return [];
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
