import { fileKindForPath } from "@dohc/workspace-contracts/kinds";

// Video files stay the File kind everywhere else. Chat only draws them
// differently, so a clip reads as a clip before anyone opens it.
const VIDEO_EXTENSIONS = new Set(["mp4", "m4v", "mov", "webm", "mkv", "avi"]);

export type ChatFileLook = "image" | "video" | "file";

export function chatFileLook(path: string): ChatFileLook {
  if (fileKindForPath(path).displayKind === "image") return "image";
  const dot = path.lastIndexOf(".");
  const extension = dot === -1 ? "" : path.slice(dot + 1).toLowerCase();
  return VIDEO_EXTENSIONS.has(extension) ? "video" : "file";
}

// "team/" for a folder, or the words for the workspace's top folder.
export function chatFolderWords(folder: string): string {
  return folder === "" ? "the workspace's top folder" : `${folder}/`;
}
