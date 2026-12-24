import { ConfirmDialog, type ConfirmWords } from "./ConfirmDialog";

const DRAFT: ConfirmWords = {
  title: "Discard this draft?",
  body: [
    "Unsynced changes exist only in this tab. Continuing discards them.",
    "Copy any changes you want to keep before continuing.",
  ],
  keep: "Keep reviewing",
  discard: "Discard draft and continue",
};
/** A member's page calls the same text its unsent edits, as its kept rows do. */
export const UNSENT_EDITS: ConfirmWords = {
  title: "Discard your unsent edits?",
  body: ["Only this tab has them. Copy or download them first to keep them."],
  keep: "Cancel",
  discard: "Discard",
};

export function DiscardDraft({
  cancel,
  confirm,
  words = DRAFT,
}: {
  cancel(): void;
  confirm(): void;
  words?: ConfirmWords;
}) {
  return <ConfirmDialog cancel={cancel} confirm={confirm} words={words} />;
}
