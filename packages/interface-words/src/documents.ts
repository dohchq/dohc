// Words both apps show for a document (page). From the desktop's FileInspector, MarkdownView, fileInspectorUi
// and StateMark; phone-only sentences are marked. Change them here, never in a copy.

const listed = (names: readonly string[]) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}`;

/** Phone: the other people who have the page open. `more` counts the ones the server didn't name. */
const havePageOpen = (names: readonly (string | null)[], more: number, every: boolean) => {
  const total = names.length + more;
  const known = names.filter((name) => name !== null);
  const rest = total - known.length;
  if (total > 2 && !every) return `${total} people have this open`;
  const others =
    rest === 0
      ? []
      : [
          known.length === 0
            ? rest === 1
              ? "Someone"
              : `${rest} people`
            : rest === 1
              ? "someone else"
              : `${rest} others`,
        ];
  return `${listed([...known, ...others])} ${total === 1 ? "has" : "have"} this open`;
};

const pausedPage =
  "Live editing is paused. Ask your agent to resume it for this page or use the dohc CLI on your computer.";

export const documentWords = {
  /** Phone, beside their initials under a page's title, where a phone has room for little more than two names. */
  othersHereBriefly: (names: readonly (string | null)[], more: number) =>
    havePageOpen(names, more, false).replace(/ have this open$/u, ""),
  /** Phone, read with the page's title: a name or two, or how many. */
  othersHere: (names: readonly (string | null)[], more: number) => havePageOpen(names, more, false),
  /** Phone, in the title's explanation: everyone by name. */
  allOthersHere: (names: readonly (string | null)[], more: number) =>
    `${havePageOpen(names, more, true)}.`,
  loading: "Loading…",
  opening: "Opening…",
  openingExplanation: "You can edit this document when it finishes opening.",
  tryAgain: "Try again",
  couldntRead: "dohc could not read this file.",
  /** Phone: the page's view couldn't load (or its editor files couldn't be written), so nothing is on screen. */
  couldntOpen: "dohc could not open this file.",
  /** Phone: under "dohc could not open this file." when the editor files could not be written for lack of space. */
  notEnoughStorage: "Not enough storage on this phone. Free up space, then choose Try again.",
  /** Phone: under "dohc could not open this file." when the page's editor ended with edits the server hadn't confirmed. */
  editsMayBeLost: "Your latest edits may not have been saved. Choose Try again to check.",
  noLongerAvailable: "This file is no longer available at this path.",
  /** In a question about two copies of a note, whose changes dohc joined. */
  ownTextInHistory: "Your own text from before is in History.",
  openHistory: "Open History",
  documentActions: "Document actions",
  copyAsMarkdown: "Copy as Markdown",
  exportMarkdown: "Export as Markdown",
  rename: "Rename",
  newPageTitle: "New page",
  renameTitle: "Rename",
  namePlaceholder: "Name",
  create: "Create",
  save: "Save",
  creating: "Creating…",
  saving: "Saving…",
  deleting: "Deleting…",
  coldCopyNote: "Opening your workspace on the server may take a moment.",
  nameRequired: "Enter a name.",
  invalidName: "That name can't be used here.",
  couldntCreate: "dohc could not create this page.",
  couldntRename: "dohc could not rename this file.",
  couldntDelete: "dohc could not delete this file.",
  refusedExists: "A file with that name already exists.",
  refusedMissing: "This file is no longer here.",
  refusedChanged: "This file changed before your change finished. Try again.",
  refusedLiveActive: "Someone is editing this page right now. Close it everywhere, then try again.",
  refusedLiveUnsettled: "Recent edits are still saving. Wait a moment, then try again.",
  /** Phone: a page's list of earlier versions, and restoring one. `when` is a date and time. */
  noEarlierVersions:
    "No earlier versions yet. This list starts again when a page is renamed, or restored after a delete.",
  versionCount: (count: number) => `${count} versions`,
  latestVersionsOnly: (count: number) => `Only the latest ${count} versions are shown here.`,
  versionsScanLimited: "Only versions from the latest 1,000 changes are shown here.",
  noRecentVersions: "No earlier versions found in the latest 1,000 changes.",
  versionUnavailable: "This version is no longer available.",
  restoreRefused:
    "This change didn't sync. Your phone and computer may show different text. Check the page and any conflicts on desktop before editing.",
  versionsChanged: "This page changed, so nothing was restored. Here are its latest versions.",
  versionChanged:
    "This page changed, so nothing was restored. Reopen Earlier versions to try again.",
  versionRestored: "Restored",
  refusedLiveShared:
    "Other people can edit this page live, so an earlier version can't be restored. Open the version you want and copy its text into the page.",
  refusedConflicted: "This page has a sync conflict. Resolve it on desktop, then try again.",
  refusedLiveMismatch:
    "dohc could not verify that the live and saved copies match. Nothing was restored. You can copy the text you need from Earlier versions.",
  restoredVersion: (when: string) => `Restored the version from ${when}`,
  couldntUndoRestore: "dohc could not undo this restore.",
  undoRestoreChanged:
    "This page changed after the restore, so nothing was undone. The text from before the restore is in Earlier versions.",
  copied: "Copied",
  /** The save mark. Calm states (saved, saving) draw nothing. */
  mark: {
    couldntSave: {
      label: "Could not save",
      explanation:
        "Your edits are still here, but dohc cannot confirm the file on disk matches them. Keep this document open and try another edit.",
    },
    readOnlyEnded: { label: "Read-only", explanation: "Your access to this document ended." },
    tooLarge: { label: "Read-only", explanation: "This file is too large to edit in dohc." },
    readOnlyOffline: { label: "Read-only", explanation: "dohc could not reach the server." },
    readOnlyPhone: { label: "Read-only", explanation: "dohc can't edit pages on a phone yet." },
    /**
     * Phone, editing on the server: calm, so no glyph. Saved means the server's host applied every edit made here;
     * Saving, that it hasn't confirmed some yet.
     */
    saved: { label: "Saved", explanation: "Your server has applied every edit you made here." },
    saving: {
      label: "Saving",
      explanation: "Your server hasn't confirmed your latest edits yet. Keep this page open.",
    },
    /** Phone: the server didn't open the page for editing, or the open failed. */
    readOnlyRefused: {
      label: "Read-only",
      explanation: "dohc could not open this document for editing. You can still read it.",
    },
    readOnlyPaused: { label: "Read-only", explanation: pausedPage },
    readOnlyPausedReopen: {
      label: "Read-only",
      explanation: `${pausedPage} Then close this page and open it again.`,
    },
    /** Phone: the server edits only pages a computer has opened live. */
    readOnlyNeedsComputer: {
      label: "Read-only",
      explanation: "Open this page on a computer once to edit it here.",
    },
    /** Phone: the note has Markdown constructs the live editor cannot preserve without rewriting. */
    readOnlyLossy: {
      label: "Read-only",
      explanation:
        "This note has Markdown formatting dohc can't edit on a phone yet without changing it.",
    },
    /** Phone: the server's active live-editing capacity is full right now. */
    readOnlyServerFull: {
      label: "Read-only",
      explanation:
        "Too many pages are open for live editing right now. Close another open page, then try again.",
    },
    /** Phone: the server refused an edit, which stays on screen to copy. */
    readOnlySetAside: {
      label: "Read-only",
      explanation:
        "This document became read-only before your edit saved. Copy your text to keep it.",
    },
    /** The server refused an edit because the file is full. */
    readOnlyFull: {
      label: "Read-only",
      explanation:
        "This file is full, or your edit is too large for it. To keep editing, continue in a new file copied from this one.",
    },
    /** Phone: the desktop's sentence names a trash the phone doesn't have. */
    deleted: {
      label: "Deleted",
      explanation: "This file was deleted while you had it open. You can still copy what's here.",
    },
  },
  /** A file whose bytes aren't UTF-8, such as an older Windows format: it opens read-only, and no save writes it. */
  notUtf8:
    "This file uses a text format dohc can't save without changing some characters. To edit it here, save it as UTF-8 in another app first.",
  /** Phone: the server refuses a file over the editor's limit before reading any of it, so nothing shows. */
  tooLargeToOpen: "This file is too large to open on a phone. Open it on a computer.",
  /** Phone: a page in a note format only a newer dohc opens. The desktop's sentence, said of the page. */
  needsNewerDohc: "This page needs a newer version of dohc. Update dohc to open it.",
  /** Phone: leaving a page whose edits the server hasn't applied. */
  checkingEdits: "Checking for unsaved edits. Wait a moment, then try again.",
  unconfirmedEdits: "Your latest edits may not be saved",
  stalePage: "This saved copy may be out of date. Try again to see the latest text.",
  checkingPage: "Showing a saved copy while checking for newer text.",
  unsentTitle: "Your server hasn't saved your latest edits",
  unsentBody: "Copy the page to keep them, or discard them.",
  discardEdits: "Discard edits",
  /** A change to a live note that dohc did not save, and put back. From the desktop's MarkdownEditor. */
  unwrittenOvertaken:
    "Someone else's change reached the note first, so dohc put it back as it was. Make your change again.",
  unwritten: "dohc can't save this change in a live note yet, so it put the note back as it was.",
  dismiss: "Dismiss",
  comments: "Comments",
  noComments: "No comments yet.",
  commentsFailed: "dohc could not read comments for this file.",
  commentPlaceholder: "Add a comment",
  commentThread: "Comment",
  commentOwnerOnly: "Only you",
  close: "Close",
  toolbar: {
    label: "Formatting",
    more: "More formatting",
    bold: "Bold",
    italic: "Italic",
    strike: "Strikethrough",
    code: "Inline code",
    heading1: "Heading 1",
    heading2: "Heading 2",
    heading3: "Heading 3",
    bulletList: "Bullet list",
    orderedList: "Numbered list",
    taskList: "To-do list",
    moveUp: "Move up",
    moveDown: "Move down",
    indent: "Indent",
    outdent: "Outdent",
    toggleDone: "Mark to-dos complete",
    blockquote: "Quote",
    codeBlock: "Code block",
    undo: "Undo",
    redo: "Redo",
  },
} as const;
