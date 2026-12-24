import { useEffect, useRef } from "react";

export type ConfirmWords = {
  title: string;
  body: readonly string[];
  keep: string;
  discard: string;
};

/** Asks before something that can't be undone. Cancel has the focus. */
export function ConfirmDialog({
  cancel,
  confirm,
  words,
}: {
  cancel(): void;
  confirm(): void;
  words: ConfirmWords;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
    return () => dialog.current?.close();
  }, []);
  return (
    <dialog ref={dialog} className="download-card" aria-label={words.title} onCancel={cancel}>
      <h2>{words.title}</h2>
      {words.body.map((line) => (
        <p key={line}>{line}</p>
      ))}
      <button autoFocus className="handoff-button secondary" onClick={cancel}>
        {words.keep}
      </button>
      <button className="handoff-button danger" onClick={confirm}>
        {words.discard}
      </button>
    </dialog>
  );
}
