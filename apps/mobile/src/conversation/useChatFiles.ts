import { workspaceWords } from "@dohc/interface-words/workspace";
import { File } from "expo-file-system";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAccount } from "../account/AccountProvider";
import { choose } from "../confirm";
import { useShowToast } from "../notices/Toast";
import {
  encodeBase64,
  formatByteSize,
  MAX_WORKSPACE_UPLOAD_BYTES,
  pickChatDocuments,
  pickChatMedia,
  sanitizeUploadFileName,
  type PickedChatFile,
} from "../server/binaryFiles";
import { shownProblem } from "../server/client";
import { fileWriteOperations, fileWriteRefusalText, newFileRequestId } from "../server/fileWrites";
import type { ReadProblem } from "../server/workspaceData";
import { useFailureNotice } from "../workspace/useView";
import { chatFilePath, saveChatFile, type ChatFileUpload } from "./chatFiles";

/** A file added to a message: its picture for a thumbnail, and its path once the chat's folder has it. */
export interface AddedFile {
  readonly id: string;
  readonly name: string;
  readonly picture: string | null;
  readonly path: string | null;
}

export interface ChatFiles {
  readonly items: readonly AddedFile[];
  /** A selection is still being read, so Send waits for the rest of it. */
  readonly adding: boolean;
  add(): void;
  remove(id: string): void;
  /** The message holding these files was kept, so they leave the box. */
  sent(ids: readonly string[]): void;
}

type Failure = { problem: ReadProblem | null; failures: number; body?: string; title: string };
const NO_FAILURE: Failure = { problem: null, failures: 0, title: "" };
type Failed = { file: PickedChatFile; attempt: ChatFileUpload };

/** Deletes the picker's copy of a file, which only this box uses. */
function discard(uri: string) {
  try {
    const file = new File(uri);
    if (file.exists) file.delete();
  } catch {}
}

/**
 * Adds files to a message in an owned chat, as the desktop does: each is saved into the chat's `folder` first, and
 * the message links it once saved. Null where the chat takes no files. A file that can't be saved leaves the box, with
 * a toast and a Notices row; Try again saves each such file again under the attempt it last sent.
 */
export function useChatFiles(folder: string | null): ChatFiles | null {
  const { state, data } = useAccount();
  const signIn = state.status === "signed-in" ? state.signIn : null;
  const showToast = useShowToast();
  const [items, setItems] = useState<readonly AddedFile[]>([]);
  const [adding, setAdding] = useState(0);
  const [failure, setFailure] = useState<Failure>(NO_FAILURE);
  const failed = useRef(new Map<string, Failed>());
  const pictures = useRef(new Map<string, string>());
  const lifetime = useRef(new AbortController());
  useEffect(() => {
    const controller = new AbortController();
    const kept = pictures.current;
    lifetime.current = controller;
    return () => {
      controller.abort();
      for (const uri of kept.values()) discard(uri);
      kept.clear();
    };
  }, []);

  const reportFailed = useCallback((problem: ReadProblem, body?: string) => {
    const waiting = [...failed.current.values()];
    const title =
      waiting.length > 1
        ? workspaceWords.fileAddFailed(`${waiting.length} files`)
        : workspaceWords.fileAddFailed(waiting[0]?.file.name ?? "");
    setFailure((previous) => ({
      problem,
      failures: previous.failures + 1,
      title,
      ...(body ? { body } : {}),
    }));
  }, []);

  const save = useCallback(
    async (id: string, file: PickedChatFile, first: ChatFileUpload) => {
      if (!signIn || !data) return;
      const signal = lifetime.current.signal;
      if (file.picture) pictures.current.set(id, file.uri);
      setItems((current) => [
        ...current,
        { id, name: file.name, picture: file.picture ? file.uri : null, path: null },
      ]);
      const drop = () => setItems((current) => current.filter((item) => item.id !== id));
      const operations = fileWriteOperations(signIn.client, data.workspaceId);
      let last = first;
      try {
        const result = await saveChatFile(
          (each) => operations.uploadFile(each, signal),
          first,
          newFileRequestId,
          (attempt) => {
            last = attempt;
          },
        );
        if (signal.aborted || !signIn.isCurrent() || !data.isOpen()) return;
        if (result.ok) {
          setItems((current) =>
            current.map((item) => (item.id === id ? { ...item, path: result.path } : item)),
          );
          return;
        }
        drop();
        setFailure((previous) => ({
          problem: "refused",
          body: fileWriteRefusalText(result.refusal, result.reason),
          failures: previous.failures + 1,
          title: workspaceWords.fileAddFailed(file.name),
        }));
      } catch (error) {
        if (signal.aborted || !signIn.isCurrent() || !data.isOpen()) return;
        drop();
        const problem = shownProblem(error);
        if (problem === null) return;
        if (problem !== "refused") failed.current.set(id, { file, attempt: last });
        reportFailed(problem);
      }
    },
    [data, reportFailed, signIn],
  );

  const addPicked = useCallback(
    async (file: PickedChatFile) => {
      if (folder === null) return;
      const refuse = (title: string) => {
        discard(file.uri);
        showToast({ tone: "failure", title });
      };
      const name = sanitizeUploadFileName(file.name);
      if (name === null) return refuse(workspaceWords.filePathNotAllowed);
      if (file.size !== null && file.size > MAX_WORKSPACE_UPLOAD_BYTES)
        return refuse(workspaceWords.fileOverLimit(name, formatByteSize(file.size)));
      let bytes: Uint8Array;
      try {
        bytes = await new File(file.uri).bytes();
      } catch {
        return refuse(workspaceWords.fileAddFailed(name));
      }
      if (bytes.byteLength === 0) return refuse(workspaceWords.fileEmpty);
      if (bytes.byteLength > MAX_WORKSPACE_UPLOAD_BYTES)
        return refuse(workspaceWords.fileOverLimit(name, formatByteSize(bytes.byteLength)));
      if (!file.picture) discard(file.uri);
      const requestId = newFileRequestId();
      await save(
        requestId,
        { ...file, name },
        { path: chatFilePath(folder, name), requestId, bytesBase64: encodeBase64(bytes) },
      );
    },
    [folder, save, showToast],
  );

  const add = useCallback(() => {
    void choose({
      title: workspaceWords.addFiles,
      options: [{ label: workspaceWords.photosAndVideos }, { label: workspaceWords.chooseFiles }],
    }).then(async (picked) => {
      if (picked === null) return;
      let files: readonly PickedChatFile[];
      try {
        files = picked === 0 ? await pickChatMedia() : await pickChatDocuments();
      } catch {
        showToast({ tone: "failure", title: workspaceWords.fileUploadFailed });
        return;
      }
      setAdding((count) => count + 1);
      try {
        for (const file of files) await addPicked(file);
      } finally {
        setAdding((count) => count - 1);
      }
    });
  }, [addPicked, showToast]);

  useFailureNotice(
    `chat-file:${data?.workspaceId ?? "none"}:${folder ?? ""}`,
    failure.title,
    failure,
    failure.problem === "refused"
      ? null
      : () => {
          const retries = [...failed.current.entries()];
          failed.current.clear();
          setFailure((previous) => ({ ...previous, problem: null }));
          for (const [id, retry] of retries) void save(id, retry.file, retry.attempt);
        },
  );

  const forget = useCallback((ids: readonly string[]) => {
    for (const id of ids) {
      const uri = pictures.current.get(id);
      if (uri) discard(uri);
      pictures.current.delete(id);
    }
    setItems((current) => current.filter((item) => !ids.includes(item.id)));
  }, []);
  const remove = useCallback((id: string) => forget([id]), [forget]);
  return useMemo(
    () => (folder === null ? null : { items, adding: adding > 0, add, remove, sent: forget }),
    [folder, items, adding, add, remove, forget],
  );
}
