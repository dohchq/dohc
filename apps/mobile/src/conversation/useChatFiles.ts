import { workspaceWords } from "@dohc/interface-words/workspace";
import { File } from "expo-file-system";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { PictureOverLimit } from "../../modules/chat-composer";
import { useAccountStores } from "../account/AccountProvider";
import { choose } from "../confirm";
import {
  base64ByteLength,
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
import { chatFilePath, saveChatFile } from "./chatFiles";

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
  /** Pictures the message box pasted, as the field's copies of them. */
  paste(uris: readonly string[], failed: number, tooLarge?: readonly PictureOverLimit[]): void;
  remove(id: string): void;
  /** The message holding these files was kept, so they leave the box. */
  sent(ids: readonly string[]): void;
}

type Failure = { problem: ReadProblem | null; failures: number; body?: string; title: string };
const NO_FAILURE: Failure = { problem: null, failures: 0, title: "" };
/** A file to save: its picker copy, read again for each try, and the attempt it last sent. */
type Pending = { file: PickedChatFile; path: string; requestId: string; answer: string | null };
type Batch = readonly Pending["answer"][];

/** Deletes the picker's copy of a file, which only this box uses. */
function discard(uri: string) {
  try {
    const file = new File(uri);
    if (file.exists) file.delete();
  } catch {}
}

const failedTitle = (names: readonly string[]) =>
  workspaceWords.fileAddFailed(names.length > 1 ? `${names.length} files` : (names[0] ?? ""));

/**
 * Adds files to a message in an owned chat, as the desktop does: each is saved into the chat's `folder` first, and
 * the message links it once saved. Null where the chat takes no files. A file that can't be saved leaves the box, with
 * a toast and a Notices row. Try again saves each such file again, one at a time, under the attempt it last sent; a
 * file the server refused is reported on its own, without Try again. The picker's copy of a file stays until the file
 * is sent, removed or refused, or the box goes.
 */
export function useChatFiles(
  folder: string | null,
  answer: string | null = null,
): ChatFiles | null {
  const { signIn, data } = useAccountStores();
  // A thread keeps its ordinary reply and each answer across composer switches. Late uploads
  // and retries still belong to the field that picked the file.
  const [items, setItems] = useState<readonly (AddedFile & { answer: string | null })[]>([]);
  const [adding, setAdding] = useState<readonly Batch[]>([]);
  const begin = useCallback((batch: Batch) => {
    setAdding((current) => [...current, batch]);
    return () => setAdding((current) => current.filter((each) => each !== batch));
  }, []);
  const [failure, setFailure] = useState<Failure>(NO_FAILURE);
  const [refusal, setRefusal] = useState<Failure>(NO_FAILURE);
  const [pasteFailure, setPasteFailure] = useState<Failure>(NO_FAILURE);
  const failed = useRef(new Map<string, Pending>());
  const copies = useRef(new Map<string, string>());
  const removed = useRef(new Set<string>());
  const lifetime = useRef(new AbortController());
  const box = useId();
  useEffect(() => {
    const controller = new AbortController();
    const kept = copies.current;
    lifetime.current = controller;
    return () => {
      controller.abort();
      for (const uri of kept.values()) discard(uri);
      kept.clear();
    };
  }, []);

  const release = useCallback((id: string) => {
    const uri = copies.current.get(id);
    if (uri) discard(uri);
    copies.current.delete(id);
  }, []);

  const refused = useCallback(
    (name: string, body: string) =>
      setRefusal((previous) => ({
        problem: "refused",
        body,
        failures: previous.failures + 1,
        title: workspaceWords.fileAddFailed(name),
      })),
    [],
  );

  const save = useCallback(
    async (id: string, pending: Pending) => {
      const { file } = pending;
      const signal = lifetime.current.signal;
      if (!signIn || !data || signal.aborted) return discard(file.uri);
      copies.current.set(id, file.uri);
      const refuse = (body: string) => {
        release(id);
        refused(file.name, body);
      };
      let bytesBase64: string;
      try {
        const copy = new File(file.uri);
        if (copy.size > MAX_WORKSPACE_UPLOAD_BYTES)
          return refuse(
            workspaceWords.fileOverLimit(file.name, copy.size, MAX_WORKSPACE_UPLOAD_BYTES),
          );
        bytesBase64 = await copy.base64();
      } catch {
        if (signal.aborted) return;
        return refuse(workspaceWords.fileReadFailed);
      }
      if (signal.aborted) return;
      const size = base64ByteLength(bytesBase64);
      if (size === 0) return refuse(workspaceWords.fileEmpty);
      if (size > MAX_WORKSPACE_UPLOAD_BYTES)
        return refuse(workspaceWords.fileOverLimit(file.name, size, MAX_WORKSPACE_UPLOAD_BYTES));
      setItems((current) => [
        ...current,
        {
          id,
          answer: pending.answer,
          name: file.name,
          picture: file.picture ? file.uri : null,
          path: null,
        },
      ]);
      const drop = () => setItems((current) => current.filter((item) => item.id !== id));
      const operations = fileWriteOperations(signIn.client, data.workspaceId);
      let last: Pending = pending;
      try {
        const result = await saveChatFile(
          (each) => operations.uploadFile(each, signal),
          { path: pending.path, requestId: pending.requestId, bytesBase64 },
          newFileRequestId,
          (attempt) => {
            last = { ...pending, path: attempt.path, requestId: attempt.requestId };
          },
        );
        if (signal.aborted || !signIn.isCurrent() || !data.isOpen() || removed.current.has(id))
          return;
        if (result.ok) {
          if (!file.picture) release(id);
          setItems((current) =>
            current.map((item) => (item.id === id ? { ...item, path: result.path } : item)),
          );
          return;
        }
        drop();
        refuse(fileWriteRefusalText(result.refusal));
      } catch (error) {
        if (signal.aborted || !signIn.isCurrent() || !data.isOpen() || removed.current.has(id))
          return;
        drop();
        const problem = shownProblem(error);
        if (problem === null) return release(id);
        if (problem === "refused") return refuse("");
        failed.current.set(id, last);
        const names = [...failed.current.values()].map((each) => each.file.name);
        setFailure((previous) => ({
          problem,
          failures: previous.failures + 1,
          title: failedTitle(names),
        }));
      }
    },
    [data, refused, release, signIn],
  );

  const addFiles = useCallback(
    async (files: readonly PickedChatFile[]) => {
      if (folder === null) return;
      const finish = begin([answer]);
      try {
        for (const file of files) {
          const name = sanitizeUploadFileName(file.name);
          if (lifetime.current.signal.aborted) discard(file.uri);
          else if (name === null) {
            discard(file.uri);
            refused(file.name, workspaceWords.filePathNotAllowed);
          } else {
            const requestId = newFileRequestId();
            await save(requestId, {
              answer,
              file: { ...file, name },
              path: chatFilePath(folder, name),
              requestId,
            });
          }
        }
      } finally {
        finish();
      }
    },
    [folder, answer, begin, refused, save],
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
        setRefusal((previous) => ({
          problem: "refused",
          failures: previous.failures + 1,
          title: workspaceWords.fileUploadFailed,
        }));
        return;
      }
      await addFiles(files);
    });
  }, [addFiles]);

  const paste = useCallback(
    (uris: readonly string[], failed: number, tooLarge: readonly PictureOverLimit[] = []) => {
      if (failed > 0)
        setPasteFailure((previous) => ({
          problem: "refused",
          body: workspaceWords.pasteCopyFailed(failed),
          failures: previous.failures + 1,
          title: workspaceWords.pastedPicturesFailed(failed),
        }));
      const [first] = tooLarge;
      if (first)
        setRefusal((previous) => ({
          problem: "refused",
          body: workspaceWords.pastedPictureOverLimit(first.unit, first.actual, first.limit),
          failures: previous.failures + 1,
          title: workspaceWords.pastedPicturesFailed(tooLarge.length),
        }));
      void addFiles(
        uris.map((uri) => ({
          name: uri.slice(uri.lastIndexOf("/") + 1),
          uri,
          picture: true,
        })),
      );
    },
    [addFiles],
  );

  const retrying = useRef(false);
  const retry = useCallback(async () => {
    if (retrying.current) return;
    retrying.current = true;
    const waiting = [...failed.current.entries()];
    failed.current.clear();
    setFailure((previous) => ({ ...previous, problem: null }));
    const finish = begin(waiting.map(([, pending]) => pending.answer));
    try {
      for (const [id, pending] of waiting) await save(id, pending);
    } finally {
      retrying.current = false;
      finish();
    }
  }, [begin, save]);

  const scope = `chat-file:${data?.workspaceId ?? "none"}:${box}`;
  useFailureNotice(scope, failure.title, failure, () => void retry());
  useFailureNotice(`${scope}:refused`, refusal.title, refusal, null);
  useFailureNotice(`${scope}:paste`, pasteFailure.title, pasteFailure, null);

  const forget = useCallback(
    (ids: readonly string[]) => {
      for (const id of ids) {
        removed.current.add(id);
        failed.current.delete(id);
        release(id);
      }
      if (failed.current.size === 0)
        setFailure((previous) =>
          previous.problem === null ? previous : { ...previous, problem: null },
        );
      setItems((current) => current.filter((item) => !ids.includes(item.id)));
    },
    [release],
  );
  const remove = useCallback((id: string) => forget([id]), [forget]);
  return useMemo(
    () =>
      folder === null
        ? null
        : {
            items: items.filter((item) => item.answer === answer),
            adding: adding.some((batch) => batch.includes(answer)),
            add,
            paste,
            remove,
            sent: forget,
          },
    [folder, answer, items, adding, add, paste, remove, forget],
  );
}
