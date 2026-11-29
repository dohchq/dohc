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
  add(): void;
  remove(id: string): void;
  /** The message holding these files was kept, so they leave the box. */
  sent(ids: readonly string[]): void;
}

type Failure = { problem: ReadProblem | null; failures: number; body?: string; name: string };
const NO_FAILURE: Failure = { problem: null, failures: 0, name: "" };

/**
 * Adds files to a message in an owned chat, as the desktop does: each is saved into the chat's `folder` first, and
 * the message links it once saved. Null where the chat takes no files. A file that can't be saved leaves the box, with
 * a toast and a Notices row; Try again saves the same file under the same key.
 */
export function useChatFiles(folder: string | null): ChatFiles | null {
  const { state, data } = useAccount();
  const signIn = state.status === "signed-in" ? state.signIn : null;
  const showToast = useShowToast();
  const [items, setItems] = useState<readonly AddedFile[]>([]);
  const [failure, setFailure] = useState<Failure>(NO_FAILURE);
  const failed = useRef<{ file: PickedChatFile; attempt: ChatFileUpload } | null>(null);
  const lifetime = useRef(new AbortController());
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);

  const save = useCallback(
    async (file: PickedChatFile, attempt: ChatFileUpload) => {
      if (!signIn || !data) return;
      const id = attempt.requestId;
      const signal = lifetime.current.signal;
      setItems((current) => [
        ...current,
        { id, name: file.name, picture: file.picture ? file.uri : null, path: null },
      ]);
      const drop = () => setItems((current) => current.filter((item) => item.id !== id));
      const operations = fileWriteOperations(signIn.client, data.workspaceId);
      try {
        const result = await saveChatFile(
          (each) => operations.uploadFile(each, signal),
          attempt,
          newFileRequestId,
        );
        if (signal.aborted || !signIn.isCurrent() || !data.isOpen()) return;
        if (result.ok) {
          failed.current = null;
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
          name: file.name,
        }));
      } catch (error) {
        if (signal.aborted || !signIn.isCurrent() || !data.isOpen()) return;
        drop();
        const problem = shownProblem(error);
        if (problem === null) return;
        failed.current = problem === "refused" ? null : { file, attempt };
        setFailure((previous) => ({ problem, failures: previous.failures + 1, name: file.name }));
      }
    },
    [data, signIn],
  );

  const addPicked = useCallback(
    async (file: PickedChatFile) => {
      if (folder === null) return;
      const name = sanitizeUploadFileName(file.name);
      if (name === null) {
        showToast({ tone: "failure", title: workspaceWords.filePathNotAllowed });
        return;
      }
      if (file.size !== null && file.size > MAX_WORKSPACE_UPLOAD_BYTES) {
        showToast({
          tone: "failure",
          title: workspaceWords.fileOverLimit(name, formatByteSize(file.size)),
        });
        return;
      }
      let bytes: Uint8Array;
      try {
        bytes = await new File(file.uri).bytes();
      } catch {
        showToast({ tone: "failure", title: workspaceWords.fileAddFailed(name) });
        return;
      }
      if (bytes.byteLength === 0) {
        showToast({ tone: "failure", title: workspaceWords.fileEmpty });
        return;
      }
      if (bytes.byteLength > MAX_WORKSPACE_UPLOAD_BYTES) {
        showToast({
          tone: "failure",
          title: workspaceWords.fileOverLimit(name, formatByteSize(bytes.byteLength)),
        });
        return;
      }
      await save(
        { ...file, name },
        {
          path: chatFilePath(folder, name),
          requestId: newFileRequestId(),
          bytesBase64: encodeBase64(bytes),
        },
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
      for (const file of files) await addPicked(file);
    });
  }, [addPicked, showToast]);

  useFailureNotice(
    `chat-file:${data?.workspaceId ?? "none"}:${folder ?? ""}`,
    workspaceWords.fileAddFailed(failure.name),
    failure,
    failure.problem === "refused"
      ? null
      : () => {
          const retry = failed.current;
          if (!retry) return;
          failed.current = null;
          setFailure((previous) => ({ ...previous, problem: null }));
          void save(retry.file, retry.attempt);
        },
  );

  const remove = useCallback(
    (id: string) => setItems((current) => current.filter((item) => item.id !== id)),
    [],
  );
  const sent = useCallback(
    (ids: readonly string[]) =>
      setItems((current) => current.filter((item) => !ids.includes(item.id))),
    [],
  );
  return useMemo(
    () => (folder === null ? null : { items, add, remove, sent }),
    [folder, items, add, remove, sent],
  );
}
