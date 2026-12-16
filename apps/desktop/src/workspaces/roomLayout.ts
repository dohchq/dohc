import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { Layout, marker } from "../canvasLayout";
import { readWorkspaceText } from "./workspaceAssets";

export async function readRoomLayout(rootPath: string, folder: string, wireId: string) {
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
  if (layout.id !== id || layout.roomId !== wireId) return null;
  return { layout, path, hash: file.contentHash };
}

export function awaitingTitle(layout: Layout) {
  return (
    !layout.deleted &&
    layout.autoTitle === "available" &&
    /^Canvas(?: \d+)?$/.test(layout.title) &&
    layout.channelName === layout.title + " " + layout.id.slice(0, 12)
  );
}
