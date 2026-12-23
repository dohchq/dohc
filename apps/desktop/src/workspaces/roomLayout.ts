import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { isCanvasFolder } from "../canvasFolder";
import { Layout, marker } from "../canvasLayout";
import { readWorkspaceText } from "./workspaceAssets";

export interface CanvasLayoutRecord {
  folder: string;
  layout: Layout;
  path: string;
  hash: string;
  // The layout file isn't UTF-8, so no change may be written over it.
  notUtf8?: true;
}

export async function readCanvasLayout(
  rootPath: string,
  folder: string,
): Promise<CanvasLayoutRecord | null> {
  if (!isCanvasFolder(folder)) throw Error("Expected a canvas folder name.");
  const id = folder.slice("canvas-".length);
  const path = marker(id);
  if (
    !(await lstat(join(rootPath, folder))).isDirectory() ||
    !(await lstat(join(rootPath, path))).isFile()
  )
    throw Error("Expected a canvas folder and layout file.");
  const file = await readWorkspaceText(rootPath, path);
  if (file.truncated) throw Error("Incomplete layout");
  const layout = Layout.parse(JSON.parse(file.text));
  if (layout.id !== id) return null;
  return { folder, layout, path, hash: file.contentHash, notUtf8: file.notUtf8 };
}

export interface ListedCanvasLayouts {
  canvases: CanvasLayoutRecord[];
  unreadable: string[];
}

export async function listCanvasLayouts(rootPath: string): Promise<ListedCanvasLayouts> {
  const entries = await readdir(rootPath, { withFileTypes: true }).catch(() => null);
  if (!entries) return { canvases: [], unreadable: [rootPath] };
  const canvases: CanvasLayoutRecord[] = [];
  const unreadable: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isCanvasFolder(entry.name)) continue;
    let record: CanvasLayoutRecord | null;
    try {
      record = await readCanvasLayout(rootPath, entry.name);
    } catch {
      unreadable.push(entry.name);
      continue;
    }
    if (!record) {
      unreadable.push(entry.name);
      continue;
    }
    if (!record.layout.deleted) canvases.push(record);
  }
  canvases.sort(
    (a, b) => a.layout.title.localeCompare(b.layout.title) || a.folder.localeCompare(b.folder),
  );
  return { canvases, unreadable };
}

export async function readRoomLayout(rootPath: string, folder: string, wireId: string) {
  const record = await readCanvasLayout(rootPath, folder);
  if (!record || record.layout.roomId !== wireId) return null;
  return record;
}

export function awaitingTitle(layout: Layout) {
  return (
    !layout.deleted &&
    layout.autoTitle === "available" &&
    /^Canvas(?: \d+)?$/.test(layout.title) &&
    layout.channelName === layout.title + " " + layout.id.slice(0, 12)
  );
}
