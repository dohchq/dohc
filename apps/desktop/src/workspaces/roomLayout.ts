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
  return { folder, layout, path, hash: file.contentHash };
}

export async function listCanvasLayouts(rootPath: string): Promise<CanvasLayoutRecord[]> {
  const entries = await readdir(rootPath, { withFileTypes: true }).catch(() => []);
  const records: CanvasLayoutRecord[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isCanvasFolder(entry.name)) continue;
    const record = await readCanvasLayout(rootPath, entry.name).catch(() => null);
    if (record && !record.layout.deleted) records.push(record);
  }
  records.sort(
    (a, b) => a.layout.title.localeCompare(b.layout.title) || a.folder.localeCompare(b.folder),
  );
  return records;
}

export async function readRoomLayout(rootPath: string, folder: string, wireId: string) {
  const record = await readCanvasLayout(rootPath, folder);
  if (!record || record.layout.roomId !== wireId) return null;
  return { layout: record.layout, path: record.path, hash: record.hash };
}

export function awaitingTitle(layout: Layout) {
  return (
    !layout.deleted &&
    layout.autoTitle === "available" &&
    /^Canvas(?: \d+)?$/.test(layout.title) &&
    layout.channelName === layout.title + " " + layout.id.slice(0, 12)
  );
}
