import { z } from "zod";
import {
  Layout,
  canvasFolder,
  isWorkCard,
  marker,
  print,
  widgetSource,
  type WorkCard,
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

export function newCanvas(title: string): Layout {
  const id = crypto.randomUUID();
  return Layout.parse({
    version: 1,
    id,
    title,
    roomId: null,
    channelName: title.trim() + " " + id.slice(0, 12),
    cards: [],
  });
}

// An agent placing widgets can replace the layout while dohc reads it, and the
// new layout is there to read.
const REPLACED_DURING_READ =
  /changed while dohc was reading it|could not confirm this is the same file/;

async function readLayout(workspaceId: string, id: string) {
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

export class OccupiedFolder extends Error {}
export class LayoutConflict extends Error {
  constructor() {
    super("Another edit changed this canvas.");
  }
}

export async function saveCanvas(workspaceId: string, layout: Layout, expectedContentHash: string) {
  const result = await bridge().writeWorkspaceText({
    workspaceId,
    relativePath: marker(layout.id),
    text: print(layout),
    expectedContentHash,
  });
  if (result.status === "conflict") throw new LayoutConflict();
  return result.contentHash;
}

// Cards are independent. A concurrent edit or removal of the same card needs a choice.
export function sameCanvas(a: Layout, b: Layout) {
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
  function merge<T>(before: T, mine: T, theirs: T) {
    const prior = JSON.stringify(before);
    const next = JSON.stringify(mine);
    const saved = JSON.stringify(theirs);
    if (next === prior || next === saved) return theirs;
    if (saved === prior) return mine;
    throw new LayoutConflict();
  }
  const index = (layout: Layout) => new Map(layout.cards.map((c) => [c.id, c]));
  const [before, mine, theirs] = [
    index(Layout.parse(base)),
    index(Layout.parse(local)),
    index(disk),
  ] as const;
  // Equivalent concurrent placements can differ only in generated identity.
  // Preserve the local widget and its mounted guest; keep browsers and unfamiliar card types by id.
  const placement = (c: WorkCard) =>
    JSON.stringify([c.reference, c.bounds, c.view ?? { kind: "table" }, c.sticky]);
  const added = new Set(
    [...mine.values()]
      .filter((c): c is WorkCard => !before.has(c.id) && isWorkCard(c))
      .map(placement),
  );
  for (const c of theirs.values()) {
    if (!mine.has(c.id) && !before.has(c.id) && isWorkCard(c) && added.has(placement(c)))
      theirs.delete(c.id);
  }
  const cards = [...new Set([...mine.keys(), ...theirs.keys()])].flatMap(
    (id) => merge(before.get(id), mine.get(id), theirs.get(id)) ?? [],
  );
  if (cards.filter((c) => c.reference === "room").length > 1) throw new LayoutConflict();
  // A person naming an automatic tab wins even if they kept its original text.
  if (base.autoTitle && !local.autoTitle && disk.autoTitle)
    return { ...disk, title: local.title, autoTitle: undefined, cards };
  const name = ({ title, autoTitle }: Layout) => ({ title, autoTitle });
  return { ...disk, ...merge(name(base), name(local), name(disk)), cards };
}

export async function saveChanges(workspaceId: string, base: CanvasRecord, layout: Layout) {
  try {
    return { ...base, layout, hash: await saveCanvas(workspaceId, layout, base.hash) };
  } catch (error) {
    if (!(error instanceof LayoutConflict)) throw error;
    const disk = await readLayout(workspaceId, layout.id);
    const merged = mergeLayout(base.layout, layout, disk.layout);
    return { ...base, layout: merged, hash: await saveCanvas(workspaceId, merged, disk.hash) };
  }
}

function matchingRoom(layout: Layout, channels: readonly ChatChannelRecord[]) {
  return channels.find(
    (c) =>
      c.kind === "channel" &&
      c.type === "chat" &&
      c.folderPath === canvasFolder(layout.id) &&
      (layout.roomId ? identity(c) === layout.roomId : c.name === layout.channelName),
  );
}

export async function openCanvas(
  workspaceId: string,
  id: string,
  channels: readonly ChatChannelRecord[],
): Promise<CanvasRecord> {
  const { layout, hash } = await readLayout(workspaceId, id);
  const channel = matchingRoom(layout, channels);
  if (!channel || !layout.roomId) throw Error("The room for this canvas is unavailable.");
  return { layout, hash, channel };
}

// Retrying a creation may finish its marker, but must never adopt an existing folder.
export async function createCanvas(workspaceId: string, plan: Layout): Promise<CanvasRecord> {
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
  return { layout: finished, channel, hash: await saveCanvas(workspaceId, finished, hash) };
}

export async function loadHome(workspaceId: string) {
  await bridge().openWorkspace({ workspaceId });
  const [files, { channels }] = await Promise.all([
    bridge().listWorkspaceFiles({ workspaceId, allowCached: true }),
    bridge().listChatChannels({ workspaceId, localOnly: true, omitFileThreads: true }),
  ]);
  const ids = new Set(files.files.flatMap(({ path }) => markerId(path) ?? []));
  for (const c of channels) {
    if (c.kind === "channel" && c.type === "chat" && c.folderPath && isCanvasFolder(c.folderPath))
      ids.add(c.folderPath.slice("canvas-".length));
  }
  return { ...(await readCanvases(workspaceId, [...ids], channels)), files };
}

export async function readCanvases(
  workspaceId: string,
  ids: string[],
  channels: readonly ChatChannelRecord[],
  signal?: AbortSignal,
) {
  const records: CanvasRecord[] = [];
  const unavailable: string[] = [];
  for (let i = 0; i < ids.length; i += 8) {
    signal?.throwIfAborted();
    const batch = ids.slice(i, i + 8);
    const results = await Promise.allSettled(
      batch.map((id) => openCanvas(workspaceId, id, channels)),
    );
    for (const [index, result] of results.entries()) {
      if (result.status === "fulfilled") records.push(result.value);
      else unavailable.push(batch[index]!);
    }
  }
  records.sort((a, b) => b.channel.createdAtMs - a.channel.createdAtMs);
  return { records, unavailable };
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
export async function resolveCards(
  workspaceId: string,
  references: string[],
  kept: ReadonlyMap<string, Source> = new Map(),
) {
  const sources = new Map<string, Source>();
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
      for (const reference of batch) {
        const source = kept.get(reference);
        if (source) sources.set(reference, source);
      }
      continue;
    }
    for (const { reference, open } of links) {
      const source = widgetSource(open);
      if (source) sources.set(reference, source);
    }
  }
  if (failure && !answered) throw failure.error;
  return sources;
}
