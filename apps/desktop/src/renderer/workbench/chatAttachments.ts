import { WRITE_ASSET_MAX_BYTES } from "../../ipc/bridgeConstants";
import { CHAT_FILE_REFERENCES_MAX, type DohcDesktopBridge } from "../../ipc/bridgeContract";
import { DROP_IMPORT_LIMITS } from "../../ipc/channels";
import { generateAssetFilename } from "../editor/imagePaste";
import { isUnanswered } from "../../ipc/errorWords";
import { ipcErrorMessage } from "../ipcError";
import { chatFolderWords } from "./chatFileLook";
import type { AddMessageFiles } from "./MentionComposer";

// A file dohc can't save: it lives only in the clipboard or another app, or
// it's a pasted picture over the asset limit. Either can still come in from disk.
export interface ChatFileRefused {
  name: string;
  reason: "not-on-disk" | "picture-too-large";
}

export interface ChatFilesAdded {
  paths: string[];
  left: number;
  refused: ChatFileRefused[];
  stoppedAt?: string;
  /** How many of `left` got no answer, so nobody said no to them. */
  unanswered: number;
}

type ChatFilesBridge = Pick<
  DohcDesktopBridge,
  "getDroppedFilePaths" | "importWorkspaceFiles" | "writeWorkspaceAsset"
>;

const PICTURE_MAX_MB = Math.round(WRITE_ASSET_MAX_BYTES / (1024 * 1024));

export async function addChatFiles(
  api: ChatFilesBridge,
  workspaceId: string,
  folder: string,
  files?: readonly File[],
): Promise<ChatFilesAdded> {
  const into = folder === "" ? {} : { targetDir: folder };
  if (!files) {
    const picked = await api.importWorkspaceFiles({ workspaceId, ...into });
    return {
      paths: picked.imported,
      left: picked.skipped,
      refused: [],
      unanswered: 0,
      ...(picked.stop ? { stoppedAt: picked.stop.file } : {}),
    };
  }
  const onDisk: string[] = [];
  const pasted: File[] = [];
  const refused: ChatFileRefused[] = [];
  let left = 0;
  for (const file of files) {
    const [path] = api.getDroppedFilePaths([file]);
    if (path) {
      if (onDisk.length < DROP_IMPORT_LIMITS.items) onDisk.push(path);
      else left += 1;
    } else if (!file.type.startsWith("image/") || file.size === 0) {
      refused.push({ name: file.name || "file", reason: "not-on-disk" });
    } else if (file.size > WRITE_ASSET_MAX_BYTES) {
      refused.push({ name: file.name || "picture", reason: "picture-too-large" });
    } else pasted.push(file);
  }
  const paths: string[] = [];
  let stoppedAt: string | undefined;
  if (onDisk.length > 0) {
    const imported = await api.importWorkspaceFiles({ workspaceId, droppedPaths: onDisk, ...into });
    paths.push(...imported.imported);
    left += imported.skipped;
    stoppedAt = imported.stop?.file;
  }
  let failure: unknown;
  let unanswered = 0;
  for (const file of pasted) {
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const name = generateAssetFilename(file.name, file.type, bytes);
      const relativePath = folder === "" ? name : `${folder}/${name}`;
      await api.writeWorkspaceAsset({ workspaceId, relativePath, bytes });
      paths.push(relativePath);
    } catch (error) {
      // A real no is the one to tell of.
      if (failure === undefined || isUnanswered(failure)) failure = error;
      if (isUnanswered(error)) unanswered += 1;
      left += 1;
    }
  }
  if (failure !== undefined && paths.length === 0 && refused.length === 0) throw failure;
  return { paths, left, refused, unanswered, ...(stoppedAt ? { stoppedAt } : {}) };
}

// Why each file that didn't come in stayed out, in the words a notice shows.
export function chatFilesProblems(
  added: Pick<ChatFilesAdded, "left" | "refused" | "stoppedAt">,
  unlinked: number,
  folder: string,
): string[] {
  const problems: string[] = [];
  if (unlinked > 0)
    problems.push(
      `A message links at most ${CHAT_FILE_REFERENCES_MAX} files. dohc saved ${unlinked} more in ${chatFolderWords(folder)} without linking them.`,
    );
  const fromDisk = "Drag the file in from a folder or select it from your computer.";
  const [refused] = added.refused;
  if (refused && added.refused.length === 1)
    problems.push(
      refused.reason === "picture-too-large"
        ? `${refused.name} is over ${PICTURE_MAX_MB} MB, the most dohc saves from a paste. ${fromDisk}`
        : `dohc can only save a pasted picture, not ${refused.name}. ${fromDisk}`,
    );
  else if (added.refused.length > 1)
    problems.push(
      `dohc couldn't save ${added.refused.length} pasted files. It saves pasted pictures up to ${PICTURE_MAX_MB} MB. ${fromDisk}`,
    );
  if (added.stoppedAt) problems.push(`dohc could not add ${added.stoppedAt}.`);
  else if (added.left > 0)
    problems.push(`dohc could not add ${added.left} ${added.left === 1 ? "file" : "files"}.`);
  return problems;
}

type ReportChatFiles = (message: string, cause?: unknown, retry?: () => void) => void;

export function createChatFileAdder(input: {
  api: () => ChatFilesBridge;
  workspaceId: string;
  folder: string;
  report: ReportChatFiles;
}): AddMessageFiles {
  const { api, workspaceId, folder, report } = input;
  const add: AddMessageFiles = async (link, files, onRefused, retry) => {
    try {
      const added = await addChatFiles(api(), workspaceId, folder, files);
      const unlinked = link(added.paths);
      const problems = chatFilesProblems(added, unlinked, folder);
      for (const problem of problems) report(problem);
      if (unlinked > 0 || added.refused.length || added.stoppedAt || added.left > added.unanswered)
        onRefused?.();
    } catch (error) {
      report(
        ipcErrorMessage(error, "dohc could not add the files."),
        error,
        retry ?? (() => void add(link, files, onRefused)),
      );
      if (!isUnanswered(error)) onRefused?.();
    }
  };
  return add;
}
