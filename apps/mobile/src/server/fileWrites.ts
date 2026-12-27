import { confirmWords } from "@dohc/interface-words/confirmations";
import { documentWords } from "@dohc/interface-words/documents";
import {
  isCanvasFile,
  KnownCard,
  type ArrangeCanvas,
  type CreateCanvas,
  type DrawCanvas,
} from "@dohc/workspace-contracts/canvas";
import { workspaceNameError } from "@dohc/workspace-contracts/workspace-paths";
import { type Model, isFields, okAnswer, parse, segment, text } from "./api";
import type { ServerClient } from "./client";
import type { WorkspaceData } from "./workspaceData";

export const FILE_WRITE_TIMEOUT_MS = 45_000;
const UPLOAD_TIMEOUT_MS = 60_000;

const REFUSAL_TEXT = {
  "path-exists": () => documentWords.refusedExists,
  "not-found": () => documentWords.refusedMissing,
  "stale-object": () => documentWords.refusedChanged,
  "live-active": () => documentWords.refusedLiveActive,
  "live-unsettled": () => documentWords.refusedLiveUnsettled,
  "live-shared": () => documentWords.refusedLiveShared,
  conflicted: () => documentWords.refusedConflicted,
  "restore-unavailable": () => confirmWords.restoreUnavailable,
} as const;

export type FileWriteRefusal = keyof typeof REFUSAL_TEXT;
export type FileWriteResult =
  | {
      readonly ok: true;
      readonly path: string;
      readonly objectId: string;
      readonly fromPath?: string;
      readonly deleteMomentId?: string;
      /** What restoring an earlier version wrote. Restoring from it undoes that. */
      readonly restoredMomentId?: string;
      readonly insertedCard?: Model<typeof KnownCard>;
    }
  | { readonly ok: false; readonly refusal: FileWriteRefusal; readonly reason: string };

export const canWriteFiles = (
  data: Pick<WorkspaceData, "workspaceId"> | null,
  workspace: { readonly fileWritesAvailable?: boolean } | null | undefined,
): boolean => data !== null && workspace?.fileWritesAvailable === true;

export function newFileRequestId(): string {
  const randomUUID = globalThis.crypto?.randomUUID;
  if (typeof randomUUID === "function") return randomUUID.call(globalThis.crypto);
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export const fileWriteRefusalText = (refusal: FileWriteRefusal): string => REFUSAL_TEXT[refusal]();

export function isLifecycleManagedPath(path: string): boolean {
  if (!path || isCanvasFile(path) || path.startsWith("/") || path.endsWith("/")) return false;
  const segments = path.split("/");
  if (segments.some((s) => !s || s.startsWith("."))) return false;
  const base = segments.at(-1)!;
  return (
    (/\.md$/i.test(base) && base.length > 3) || (/\.excalidraw$/i.test(base) && base.length > 11)
  );
}

export const fileExtension = (path: string): ".md" | ".excalidraw" =>
  /\.excalidraw$/i.test(path) ? ".excalidraw" : ".md";

export const editableStem = (path: string): string =>
  path.slice(path.lastIndexOf("/") + 1).replace(/\.(md|excalidraw)$/i, "");

export const parentFolder = (path: string): string =>
  path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";

export function buildTargetPath(
  folder: string,
  enteredName: string,
  extension: ".md" | ".excalidraw",
): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly error: string } {
  const trimmed = enteredName.trim();
  if (!trimmed) return { ok: false, error: documentWords.nameRequired };
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.startsWith("."))
    return { ok: false, error: documentWords.invalidName };
  const stem = trimmed.replace(new RegExp(`\\${extension}$`, "i"), "").trim();
  if (!stem || stem.startsWith(".")) return { ok: false, error: documentWords.invalidName };
  const fileName = `${stem}${extension}`;
  if (workspaceNameError(fileName, "win32") !== null)
    return { ok: false, error: documentWords.invalidName };
  const path = folder ? `${folder}/${fileName}` : fileName;
  return isCanvasFile(path) ? { ok: false, error: documentWords.invalidName } : { ok: true, path };
}

function readFileWriteResult(body: unknown): FileWriteResult | null {
  const answer = okAnswer(body);
  const result = answer && isFields(answer.result) ? answer.result : null;
  if (!result || typeof result.ok !== "boolean") return null;
  if (result.ok) {
    if (!text(result.path, 1024) || !text(result.objectId, 256)) return null;
    if (result.fromPath !== undefined && !text(result.fromPath, 1024)) return null;
    if (result.deleteMomentId !== undefined && !text(result.deleteMomentId, 256)) return null;
    if (result.restoredMomentId !== undefined && !text(result.restoredMomentId, 256)) return null;
    const insertedCard = result.insertedCard !== undefined && parse(KnownCard, result.insertedCard);
    return {
      ok: true,
      ...(insertedCard && { insertedCard }),
      path: result.path,
      objectId: result.objectId,
      ...(result.fromPath !== undefined ? { fromPath: result.fromPath } : {}),
      ...(result.deleteMomentId !== undefined ? { deleteMomentId: result.deleteMomentId } : {}),
      ...(result.restoredMomentId !== undefined
        ? { restoredMomentId: result.restoredMomentId }
        : {}),
    };
  }
  if (
    typeof result.refusal !== "string" ||
    !(result.refusal in REFUSAL_TEXT) ||
    !text(result.reason, 512)
  )
    return null;
  return { ok: false, refusal: result.refusal as FileWriteRefusal, reason: result.reason };
}

export function fileWriteOperations(client: ServerClient, workspaceId: string) {
  const run = (operation: string, args: object, signal?: AbortSignal) =>
    client.send(
      "POST",
      `/sync/${segment(workspaceId)}/ops/${operation}`,
      readFileWriteResult,
      args,
      {
        signal,
        timeoutMs: operation === "uploadFile" ? UPLOAD_TIMEOUT_MS : FILE_WRITE_TIMEOUT_MS,
      },
    );
  return {
    drawCanvas: (input: Model<typeof DrawCanvas>, signal?: AbortSignal) =>
      run("drawCanvas", input, signal),
    arrangeCanvas: (input: Model<typeof ArrangeCanvas>, signal?: AbortSignal) =>
      run("arrangeCanvas", input, signal),
    createCanvas: (input: CreateCanvas, signal?: AbortSignal) => run("createCanvas", input, signal),
    createPage: (input: { path: string; requestId: string }, signal?: AbortSignal) =>
      run("createPage", input, signal),
    renameFile: (
      input: { fromPath: string; toPath: string; expectedObjectId: string; requestId: string },
      signal?: AbortSignal,
    ) => run("renameFile", input, signal),
    deleteFile: (
      input: { path: string; expectedObjectId: string; requestId: string },
      signal?: AbortSignal,
    ) => run("deleteFile", input, signal),
    restoreDeletedFile: (
      input: { path: string; objectId: string; deleteMomentId: string; requestId: string },
      signal?: AbortSignal,
    ) => run("restoreDeletedFile", input, signal),
    restorePageVersion: (
      input: {
        path: string;
        objectId: string;
        momentId: string;
        expectedHeadMomentId: string;
        requestId: string;
      },
      signal?: AbortSignal,
    ) => run("restorePageVersion", input, signal),
    uploadFile: (
      input: { path: string; requestId: string; bytesBase64: string },
      signal?: AbortSignal,
    ) => run("uploadFile", input, signal),
  };
}
