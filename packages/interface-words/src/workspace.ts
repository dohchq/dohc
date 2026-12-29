// Words for a workspace as the phone reads it from the server: Home, the chat list and a chat. The desktop's where it
// has them (file named beside each); the rest are the phone's. Change them here, never in a copy.
// Strings with names or counts are functions, so no app builds a sentence from pieces.

export const workspaceWords = {
  allWork: "All work",
  /** Phone only: the back arrow in an Android header. */
  back: "Back",
  // SidebarSections.tsx
  pages: "Pages",
  sketches: "Sketches",
  newSketch: "New sketch",
  otherFiles: "Other files",
  noPages: "No pages yet.",
  showAllSketches: (count: number) => `Show all ${count} sketches`,
  creatingSketch: "Creating…",
  sketchCreateFailed: "dohc could not create a sketch.",
  sketchReadFailed: "dohc could not open this sketch.",
  sketchInvalid: "This file is not a valid sketch.",
  sketchSave: "Save",
  sketchSaving: "Saving…",
  sketchSaveFailed: "dohc could not save this sketch.",
  sketchChangedElsewhere: "This sketch was replaced or deleted elsewhere.",
  sketchSaveConflict: (count: number) =>
    count === 1
      ? "Someone else changed 1 element. Your edit is still unsaved."
      : `Someone else changed ${count} elements. Your edits are still unsaved.`,
  sketchAssetsMissing: (count: number) =>
    count === 1 ? "dohc could not load 1 image." : `dohc could not load ${count} images.`,
  sketchUnsavedTitle: "Save changes to this sketch?",
  sketchUnsavedBody: "Your latest edits are only on this phone until you save.",
  sketchConflictReadOnly: "This sketch has a sync conflict. Resolve it on desktop before editing.",

  // ChatThreadPanel.tsx and ChatPosts.tsx
  replies: (count: number) => `${count} ${count === 1 ? "reply" : "replies"}`,
  lastReply: (when: string) => `Last reply ${when}`,
  // ChatLane.tsx
  noMessages: "No messages yet.",

  // The phone's.
  groups: "Groups",
  people: "People",
  agents: "Agents",
  /** Agent chats whose agent no computer of yours has now, as the desktop's sidebar files them. */
  archived: "Archived",
  /** The default agent's chat once no computer has that agent, as the desktop names it (agentChat.ts). */
  yourAgent: "Your agent",
  otherWorkspaces: "Other workspaces",
  openToLoadChats: "Open to load chats",
  noChats: "No chats in this workspace yet.",
  thread: "Thread",
  today: "Today",
  yesterday: "Yesterday",
  filesFailed: (workspace: string) => `dohc could not read the files in ${workspace}.`,
  chatsFailed: (workspace: string) => `dohc could not read the chats in ${workspace}.`,
  chatFailed: "dohc could not read this chat.",
  /** The change feed keeps failing, so what's shown may be out of date. */
  changesFailed: (workspace: string) => `dohc could not get the latest changes in ${workspace}.`,
  // Notices, for a chat that is gone.
  chatMissing: "dohc could not find this chat.",
  newPage: "New page",
  showAll: (count: number) => `Show all (${count})`,
  fileActions: (name: string) => `Actions for ${name}`,
  quickCapture: "Add to Incoming",
  captureWithPhoto: "Note, link or photo",
  captureShortcut: "Note or link",
  captureDestination: "To Incoming",
  captureQueuedToCanvas: (canvas: string) => `Waiting to add to ${canvas} and Incoming`,
  captureCanvasLost:
    "This phone could not read the canvas destination. You can still save to Incoming.",
  captureToCanvas: (canvas: string, home: string) => `To ${canvas} and Incoming in ${home}`,
  capturePlaced: (canvas: string) => `Added to ${canvas} and saved to Incoming`,
  captureUnconfirmed: (canvas: string) =>
    `Saved to Incoming. Check ${canvas} to see if the page was added.`,
  captureRecovery: "Open All work to edit and try again.",
  captureUnavailable: "You can’t add to this home right now. Copy your text before closing.",
  captureSave: "Add",
  capturing: "Adding…",
  capturePhoto: "Photo",
  captureAddPhoto: "Add a photo",
  captureTakePhoto: "Take photo",
  captureChoosePhoto: "Choose photo",
  captureRemovePhoto: "Remove photo",
  capturePhotoFailed: "dohc could not add this photo. Try another one.",
  capturePhotoTooLarge:
    "This photo is over 5 MB even after dohc made it smaller. Choose another one.",
  captureCameraOff: "dohc can't use the camera. Allow it in Settings.",
  capturePhotoLost: "dohc can't read this note's photo. Add it again, or remove it.",
  capturePhotoOverServerLimit:
    "This home's server doesn't take photos this large. Remove it, or add a smaller one.",
  capturePhotoUnsupported: "This home's server can't take photos yet.",
  capturePhotoWaiting: "Photos wait on this phone until this home's server says it can take them.",
  capturePhotoWaitingFor: (title: string) =>
    `Waiting on this phone until this home's server says it can take photos: "${title}"`,
  captureTitleLabel: "Title",
  captureTitlePlaceholder: "Optional",
  captureNoteLabel: "Note",
  captureNotePlaceholder: "Write a note",
  captureLinkLabel: "Link",
  captureLinkPlaceholder: "https://example.com",
  captureAddDetails: "Add a title or link",
  captureTo: (home: string) => `To Incoming in ${home}`,
  captureOpen: "Open",
  shareLater: "Keep for later",
  shareDiscard: "Discard",
  shareCouldntDiscard: "dohc could not discard this. Try again.",
  captureChooseHome: "Choose where it goes",
  captureSavedIn: (home: string) => `Saved to Incoming in ${home}`,
  captureQueuedIn: (home: string) => `Waiting to send to Incoming in ${home}`,
  captureEmptyError: "Enter a title, note, or link, or add a photo.",
  captureInvalidLink: "Enter a link starting with http:// or https://.",
  captureTooLarge: "This note is too large to send. Shorten it and try again.",
  captureSaved: "Saved to Incoming",
  captureQueued: "Waiting to send to Incoming",
  captureQueuedBody: "This phone will send it when back online.",
  captureSending: (count: number) =>
    count === 1 ? "Sending 1 item to Incoming…" : `Sending ${count} items to Incoming…`,
  captureWaiting: (count: number) =>
    count === 1
      ? "1 item waiting to send to Incoming"
      : `${count} items waiting to send to Incoming`,
  captureFailed: (title: string) => `dohc could not send "${title}" to Incoming.`,
  captureCouldntKeep: "dohc could not save this note on this phone.",
  captureDiscardTitle: (title: string) => `Discard "${title}"?`,
  captureDiscardBody: (photo: boolean, share: boolean) =>
    `This deletes the draft${photo ? " and its attached photo" : ""} from dohc on this phone. ` +
    (share ? "The item you shared to dohc won't be offered again. " : "") +
    "This can't be undone. Any copy already in Incoming stays there.",
  captureCouldntDiscard:
    "dohc could not discard this. It won't send it again, but it may already be in Incoming. Try again.",
  captureMayStillSend:
    "dohc could not discard this. It may already be in Incoming, or may be sent later. Try again.",
  edit: "Edit",
  discard: "Discard",
  uploadFile: "Upload file",
  fileUploaded: (name: string) => `Uploaded ${name}`,
  fileUploadFailed: "dohc could not upload this file.",
  fileOverLimit: (name: string, bytes: number, limitBytes: number) =>
    `${name} is ${(Math.ceil((bytes / 1_048_576) * 10) / 10).toFixed(1)} MiB. Files can be up to ${limitBytes / 1_048_576} MiB. Choose a smaller file.`,
  fileEmpty: "Empty files cannot be uploaded. Choose a file with content.",
  filePathNotAllowed:
    "This file name or type cannot be uploaded here. Rename it or choose another file.",
  fileReadFailed: "dohc could not load this file.",
  fileMissing: "dohc could not find this file.",
  filePreviewUnavailable: "This file cannot be previewed in dohc.",
  fileTextTooLarge: "Files larger than 512 KiB are not previewed inline.",
  /** Phone only: a table file's cell, held to copy. */
  copyCell: "Copy cell",
  csvTruncated: (shown: number) => `Showing the first ${shown.toLocaleString("en-US")} rows.`,
  openInAnotherApp: "Open in another app",
  shareFile: "Share file",
  fileOpenFailed: "dohc could not open this file in another app.",
  search: "Search",
  searchPlaceholder: "Search pages",
  clearSearch: "Clear search",
  searchIndexing: "Indexing pages… Some results are not ready yet.",
  searchIncomplete: "Search could not finish all pages.",
  noSearchResults: (query: string) => `No pages match "${query}".`,
  searchFailed: "dohc could not search this workspace.",
  searchPreparing:
    "Your server is still getting this home ready to search. A large home can take several minutes. Keep search open and it will search by itself.",
  searchUnprepared:
    "Your server has not finished getting this home ready, so nothing was searched. Try again later.",
  // ChatMarkdown.tsx
  openFile: (name: string) => `Open ${name}`,
  // MentionComposer.tsx
  addFiles: "Add files",
  // ComposerFiles.tsx
  removeFile: (name: string) => `Remove ${name}`,
  // ChatsView.tsx
  fileAddFailed: (name: string) => `dohc could not add ${name}.`,
  /** Phone only: pasted pictures the message box couldn't copy. */
  pasteCopyFailed: (count: number) =>
    count === 1
      ? "The phone could not copy it from the clipboard. Copy it again, then paste."
      : "The phone could not copy them from the clipboard. Copy them again, then paste.",
  pastedPicturesFailed: (count: number) =>
    count === 1 ? "dohc could not paste a picture." : `dohc could not paste ${count} pictures.`,
  /** The first picture a paste left out for its size: its own pixels, or the bytes of all the pictures being pasted. */
  pastedPictureOverLimit: (unit: "pixels" | "bytes", actual: number, limit: number) =>
    unit === "pixels"
      ? `The picture has ${(Math.ceil(actual / 100_000) / 10).toFixed(1)} megapixels. Pictures like it can have up to ${(Math.floor(limit / 100_000) / 10).toFixed(1)}. Choose a smaller picture.`
      : `The pictures being pasted are ${(Math.ceil((actual / 1_048_576) * 10) / 10).toFixed(1)} MiB together. They can be up to ${limit / 1_048_576} MiB. Paste fewer or smaller pictures.`,
  /** Phone only: the Add files menu. */
  photosAndVideos: "Photos and videos",
  chooseFiles: "Files",
} as const;

export const canvasWords = {
  canvas: "Canvas",
  browser: "Web page",
  desktop: "Open on desktop",
  browserFailed: "dohc could not open this web page.",
  canvases: "Canvases",
  newCanvas: "New canvas",
  arrange: "Arrange widgets",
  drawing: "Drawing",
  draw: "Draw on canvas",
  pen: "Pen",
  pan: "Pan",
  strokeLimit: "Save the drawing before adding more strokes.",
  drawingConflict: "Open this drawing on desktop to resolve the conflict.",
  checkPlacement:
    "dohc could not confirm a new widget’s position. Check Arrange widgets before adding it again.",
  add: "Add widget",
  addToCanvas: "Add to canvas",
  recordPlacement: "Edits appear in the list too. Access stays the same.",
  recordOnCanvas: (title: string) => `On “${title}”`,
  onCanvas: "On this canvas",
  widgetAdded: (name: string, title: string) => `Added “${name}” to “${title}”.`,
  widgetRemoved: (name: string, title: string) => `Removed “${name}” from “${title}”.`,
  checkWidget: "To remove a widget, open Arrange widgets.",
  addRefused: (name: string) =>
    `dohc could not add “${name}”. Open the Library to check what’s available.`,
  undoUnconfirmed: "dohc could not confirm Undo. Check Arrange widgets before removing anything.",
  address: "Web address",
  publicUrl: "Enter a public HTTPS address.",
  find: "Search your work",
  noMatches: "No matching work.",
  loadFailed: "dohc could not load your work. Try again.",
  limit: "Save your changes before editing more widgets.",
  fit: "Fit canvas",
  zoomIn: "Zoom in",
  zoomOut: "Zoom out",
  select: "Select widget",
  remove: "Remove from canvas",
  left: "Move left",
  up: "Move up",
  down: "Move down",
  right: "Move right",
  saveFailed: "dohc could not confirm your changes. Try saving again.",
  outdated: "This canvas changed. Reload it before editing again.",
  leftOff: (name: string) =>
    `“${name}” was left off this canvas. It's no longer approved on your phones.`,
  reload: "Reload",
  drawingFailed: "dohc could not show the drawing. Try again.",
  createFailed: (title: string) => `dohc could not confirm that “${title}” was saved.`,
  openingFailed: (title: string) => `“${title}” was saved. Try opening it again.`,
  changed: "This canvas changed or was removed. Check your canvases before starting another.",
  unfinished: (title: string) => `“${title}” is missing its Room.`,
  finish: "Finish creating",
  room: "Room",
  library: "Library",
  refresh: "Refresh",
  menu: "Menu",
  chats: "Chats",
  unread: (title: string, count: number) => (count ? `${title} (${count})` : title),
  switchHome: (name: string) => `Workspace: ${name}. Switch workspace`,
  switchCanvas: (title: string) => `Switch canvas, ${title}`,
  unavailable: "Widget unavailable",
  missing: "Canvas unavailable",
  locked: "This canvas is locked.",
  missingAt: (n: number) => `Canvas ${n} unavailable`,
  retryWidget: "Try opening this widget again",
  loading: "Opening canvas…",
  failed: "dohc could not load your canvases.",
  offline: "Reconnect to open your canvases.",
  unconfirmed: "dohc could not check this canvas with your server. Reconnect and try again.",
  widgetFailed: (name: string) => `dohc could not open “${name}”. Reconnect and try again.`,
  empty: "No connected canvases here yet.",
  disconnected: "Choose a connected home to open its canvases.",
  invalid: "dohc could not read this canvas. It may need a newer version of dohc.",
  roomUnavailable: "This canvas’s Room is unavailable.",
  changedRoom: "This Room is no longer available. Go back to the canvas to check what changed.",
  /** On a widget whose file changed since this person last looked. Names an author only when one was recorded. */
  changedSince: (by?: NonNullable<RecordedAuthor>) => {
    if (by?.name) return `Changed by ${by.name}`;
    if (by?.kind === "agent") return by.yours ? "Changed by your agent" : "Changed by an agent";
    if (by?.kind === "automation") return "Changed by an automation";
    if (by?.kind === "link") return "Changed through a link";
    return "Changed";
  },
  /** The control on a changed widget that opens what changed. Its own words lead, so a voice command finds it. */
  showChange: (changed: string, name: string) => `${changed}. See what changed in ${name}`,
  page: "Page",
  file: "File",
  app: "App",
  sketch: "Sketch",
  list: "List",
  note: "Note",
} as const;

type RecordedAuthor = {
  readonly kind: "you" | "person" | "agent" | "automation" | "link";
  readonly name?: string;
  readonly yours?: true;
} | null;

/** What changed in a file since this person last looked. */
export const changeWords = {
  title: "What changed",
  /** Everyone a change names. One the server didn't record is said, never guessed. */
  authors: (by: readonly RecordedAuthor[]): string => {
    if (!by.some((author) => author !== null)) return "Author not recorded";
    const names = by.map((author) => {
      if (author === null) return "someone not recorded";
      if (author.name) return author.name;
      if (author.kind === "you") return "you";
      if (author.kind === "agent") return author.yours ? "your agent" : "an agent";
      if (author.kind === "automation") return "an automation";
      return "someone with a link";
    });
    const last = names.pop()!;
    const all = names.length > 0 ? `${names.join(", ")} and ${last}` : last;
    const first = by[0];
    return first?.name ? all : all.charAt(0).toUpperCase() + all.slice(1);
  },
  times: (count: number, first: string, last: string) =>
    count === 1 ? last : `${count} saves, ${first === last ? last : `${first} to ${last}`}`,
  comparedWith: (when: string) => `Compared with the version saved ${when}`,
  /** The view starts at one saved version, and never says that nothing changed before it. */
  olderInHistory:
    "Only saved changes after that version are here. History on your computer has the rest.",
  more: "There are more changes than this list shows.",
  /** Two computers saved at once, or from different versions. The server keeps one, and which isn't recorded. */
  clashed: "Some of these saves may have clashed, so the file may not have every change.",
  sinceUnknown:
    "Your server no longer has the version you last saw, so only the latest change is listed.",
  renamedFrom: (path: string) => `It was “${path}” before.`,
  nothingNew: "Nothing has changed since that version.",
  /** Why there's no comparison. Who and when still show. */
  notCompared: {
    sketch: "dohc can’t show what changed in a sketch yet. Open it to see how it looks now.",
    list: "dohc can’t show what changed in a list yet. Open it to see how it looks now.",
    unsupported: "dohc can’t show what changed in this kind of file yet.",
    binary: "This file isn’t text, so dohc can’t show what changed in it.",
    "not-kept": "Your server doesn’t have the earlier version, so there’s nothing to compare.",
  },
  /** Sizes as the phone writes them, such as "2 MB". */
  tooLarge: (actual: string, limit: string) =>
    `dohc compares versions of up to ${limit} here. This file has one of ${actual}.`,
  /** Too many lines to match up, so nothing says which of them changed. */
  tooLong: (lines: string) =>
    `This file is too long to compare line by line here. Its changes fall within ${lines} lines. History on your computer has them.`,
  missing: "This file is no longer here, or it’s hidden from this phone.",
  /** The server is older than this view, or stopped showing this workspace to the phone. */
  unsupportedServer:
    "Your server can’t show what changed. It may need an update, or this workspace may no longer show on this phone.",
  failed: "dohc could not load what changed.",
  outOfDate: "dohc could not check for newer changes.",
  added: (text: string) => `Added: ${text}`,
  removed: (text: string) => `Removed: ${text}`,
  blankLine: "blank line",
} as const;
