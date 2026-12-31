import { CURRENT_READING, readNote } from "@dohc/ydoc-projection";
import { useLayoutEffect, useRef, useState } from "react";
import { bridge } from "../bridge";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { readBook, saveBook, type Note } from "./copyForBook";
import { copyHistory } from "./copyHistory";
import { copyBlocks, type passages } from "./copyPassages";
import {
  commitCopy,
  CopyProblem,
  newPreparation,
  threads,
  withSavedPlace,
  type Action,
  type Copy,
  type Passage,
} from "./copyReceipt";

type Attempt = { action: Action; started: boolean; restored?: Map<Copy, Passage> };
type Feedback = { error: boolean; message: string };

function savedBlocks(markdown: string) {
  const { doc, body } = readNote(markdown, CURRENT_READING);
  try {
    return copyBlocks(body);
  } finally {
    doc.destroy();
  }
}

export function useCopyBook(
  note: Note,
  index: ReturnType<typeof passages>,
  current: () => boolean,
) {
  const session = useWorkspaceSession();
  const pending = useRef<Attempt | null>(null);
  const [feedback, show] = useState<Feedback>();
  useLayoutEffect(
    () => () => {
      pending.current = null;
    },
    [session],
  );

  const read = useWorkspaceQuery(session, {
    key: note.objectId,
    load: async (signal) => {
      const attempt = pending.current;
      const book = await readBook(note, signal, attempt?.action);
      const { restored, saved, notice } = await copyHistory(
        bridge(),
        note,
        signal,
        index,
        savedBlocks,
        attempt ? [] : threads(book.copies).map((thread) => thread.latest),
        attempt ? newPreparation(attempt.action) : undefined,
      );
      return { attempt, book, restored, saved, notice };
    },
  });
  const { value, error, retry } = read;

  // The read is retired with the workspace. An admitted write may still
  // finish in its original project. In that case don't even touch clipboard.
  useLayoutEffect(() => {
    const attempt = pending.current;
    if (!attempt || attempt.started) return;
    if (error) {
      pending.current = null;
      return;
    }
    if (!value || value.attempt !== attempt) return;
    attempt.started = true;
    const action = withSavedPlace(attempt.action, value.saved);
    const finish = (answer: Feedback) => {
      if (pending.current !== attempt) return;
      pending.current = null;
      show(answer);
      void retry();
      if (action.after !== action.before.copies) note.refresh();
    };
    void commitCopy(
      action,
      value.book,
      () => pending.current === attempt && current(),
      () => saveBook(note, action),
      (text) => navigator.clipboard.writeText(text),
    ).then(
      (message) => finish({ message, error: false }),
      (cause: unknown) =>
        finish({
          error: true,
          message:
            cause instanceof CopyProblem
              ? cause.message
              : "Couldn’t verify the save. Close any open receipt and check its latest entries before trying again.",
        }),
    );
  }, [value, error, retry]);

  return {
    book: error ? undefined : (value?.attempt?.action.before ?? value?.book),
    restored: value?.attempt?.restored ?? value?.restored,
    notice: error ? undefined : value?.notice,
    retry,
    busy: read.pending || (!!pending.current && !error),
    feedback: error
      ? {
          error: true,
          message:
            error instanceof CopyProblem
              ? error.message
              : "Couldn’t check the note and receipt. Save any edits and try again.",
        }
      : feedback,
    run: (action: Action) => {
      if (pending.current || error || read.pending) return;
      pending.current = { action, started: false, restored: value?.restored };
      show(undefined);
      void retry();
    },
  };
}
