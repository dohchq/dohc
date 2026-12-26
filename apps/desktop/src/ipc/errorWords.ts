import { DATASET_STORAGE_FULL } from "@dohc/security-contract/dataset";
import { RESERVED_WORKSPACE_ID_TITLE } from "@dohc/workspace-core";
import type { DaemonErrorCode } from "@dohc/workspace-engine-client";
import type { DatasetListRefusal } from "@dohc/cli/dataset";
import {
  SYNCED_DELETION_REVIVAL_WORDS,
  SyncedDeletionRevivalError,
} from "../workspaces/syncedDeletionRefusal";
import type { FailureCode, FailureFacts } from "../notices/failure";
import { engineStoreRefusalCopy } from "./bridgeConstants";

// Electron hands a rejected handler's error to the renderer as one string,
// `error.toString()`: the class survives, the code does not. `ipcWireError`
// keeps the code (`DaemonRefusalError [OVERLOADED]: …`), a wait the error
// sets (`… [dataset_reopen_wait] [retryAfterMs=5000]: …`), and the computer
// that keeps a workspace's Collections (`… [computer=Studio%20Mac]: …`), and
// `readError` turns that string back into words a person can act on.

// `null`: the error names nothing a person can act on, so the caller's own
// sentence stands alone. Copy details still carry the error as it arrived.
type Words = string | null;

export const APP_COMPILER_TIMEOUT_WORDS =
  "The app took too long to build. Remove files the app does not use, then try again.";

const UPDATING = "dohc is still reading this workspace's files. Try again when it finishes.";
const NOT_READ = "dohc has not read this file yet. Try again when it has.";
const TOO_LARGE = "It is too large.";
const UNREADABLE_ANSWER = "The server sent an answer dohc could not read. Try again later.";
const CONTENT_MISSING = "Some file contents are missing on the server.";
const STOPPED = "It stopped before it finished. Try again.";
const REINSTALL = "This copy of dohc is missing a file it needs. Reinstall dohc.";
// Refusals that trying again only repeats.
const NO_RETRY_REFUSALS = new Set([
  "held-change-shared-owner",
  "held-change-stale",
  "held-change-missing",
  "held-change-conflict",
  "held-change-undo-stale",
  "workspace-folder-moved",
  "ydoc-note-uses-a-newer-body-format",
]);
// Trying again cannot help with this one; updating dohc can.
const NEWER_DOHC = "It needs a newer version of dohc. Update dohc to open it.";

/**
 * The code of macOS refusing dohc a folder the person has not allowed in
 * Privacy & Security. The engine sends it as a refusal's message; main sets
 * it on a file system error (`privacyDenial.ts`).
 */
export const PRIVACY_DENIED = "privacy-denied";
export const PRIVACY_DENIED_WORDS =
  "macOS blocked dohc from this folder. Allow dohc in System Settings › Privacy & Security › Files & Folders.";

/**
 * The engine's refusal when a volume gives a new file sharing permissions it
 * was created without, as a network share can, so a secret or a file's own
 * access could not be kept.
 */
/**
 * The engine's refusal to save a note too dense for its Markdown reader to
 * check. A live note keeps the blocks its edits deleted, so the
 * note's weight never goes down: only new notes clear it.
 */
export const DOCUMENT_TOO_DENSE_WORDS =
  "This note has grown too large for dohc to save, counting its past edits as well as what it holds now, so removing text will not bring it back under the limit. dohc still has the latest text and shows it in the note, but the file on disk has an older version, which is what other programs and agents see. Move its text into new, smaller notes and continue there.";

export const VOLUME_SHARES_NEW_FILES_WORDS =
  "The disk this workspace is on adds sharing permissions to new files, so dohc cannot keep this file private. Move the workspace to a disk on this Mac.";

const FILE_LOCKED_WORDS = "Another program has this file open. Close it there, then try again.";

/** Why dohc did not put a file back to an earlier moment, as the person reads it. */
export const RESTORE_REFUSAL_WORDS = {
  changed: "This file changed since dohc checked it.",
  "path-collision":
    "Another file has used this path since this change, so dohc left it as it is. Copy what you need from this change instead.",
  "folder-in-use": "This file shares its folder with other files.",
  "other-window": "Open in another window. Close that window and try again.",
  "local-changes": "Changed on this device since the last saved version.",
  "live-editing": "Open for live editing. Close this file and try again.",
  "drafts-unreadable": "Could not check saved drafts on this device. Try again.",
  "file-locked": FILE_LOCKED_WORDS,
  "symlink-target":
    "dohc could not change this file because its path contains a link. Check the file's path.",
  "recovery-unavailable": "dohc could not change this file. Check folder access, then try again.",
  "not-written":
    "dohc could not write this file to disk. Check the disk and folder access, then try again.",
} as const;
export type RestoreRefusalKind = keyof typeof RESTORE_REFUSAL_WORDS;

/**
 * The engine's refusal to open a workspace whose `.dohc`, engine folder, a
 * store file in it, or this computer's `.dohc/local` is a link, the wrong
 * kind of item, another user's, on a disk or system dohc can't check, or, on
 * Windows, has permissions dohc can't use. On Windows the refusal can also
 * name any item in the engine folder or `.dohc/local`. The message names the
 * reason, then the path from the workspace's root. The pattern below accepts
 * only those folders and paths inside the last two.
 */
const ENGINE_FOLDER_NOT_PRIVATE =
  /^engine-folder-not-private: ([a-z-]+) (\.dohc(?:\/(?:engine|local)(?:\/[^/\\]+)*)?)$/;
const PRIVATE_FOLDERS = new Set([".dohc", ".dohc/engine", ".dohc/local"]);
const STORE_FILE = /^\.dohc\/engine\/engine\.db(?:-wal|-shm|-journal)?$/;
// What is there, and the fix that keeps everything in it. Only an item dohc
// never puts there can be moved without losing anything of dohc's.
const NOT_PRIVATE_WORDS = new Map<string, readonly [fact: string, fix: string]>([
  ["link", ["is a link", "Put what it links to in its place, then try again."]],
  ["not-folder", ["is not a folder", "Rename or move it, then try again."]],
  ["not-file", ["is not a file", "Rename or move it, then try again."]],
  ["other-owner", ["belongs to another user", "Make it yours again, then try again."]],
  [
    "unchecked-volume",
    [
      "is on a disk dohc cannot check",
      "Move the workspace to a disk formatted as APFS, then try again.",
    ],
  ],
  [
    "not-changeable",
    [
      "has permissions dohc cannot use",
      "Give your account full control of this folder and everything in it, then try again.",
    ],
  ],
  [
    "unchecked-system",
    [
      "is on a system where dohc cannot check it",
      "Run dohc where it can read its own /proc/self/fd, then try again.",
    ],
  ],
]);
// What `sudo` makes in a folder is another user's too, so a folder's fix
// covers everything in it.
const OTHER_OWNER_FOLDER_FIX = "Make it and everything in it yours again, then try again.";
// Any other item in those folders. Only an administrator can make it this
// user's, or change permissions this user can't. Moving it out could lose
// History, since the workspace's data key is one of them.
const ITEM_FIXES = new Map([
  ["other-owner", "Ask an administrator to make it yours, then try again."],
  [
    "not-changeable",
    "Ask an administrator to give your account full control of it, then try again.",
  ],
]);

/** What keeps a workspace's History, or this computer's own data, from being private, and what to do. */
function engineFolderNotPrivateWords(message: string): string | null {
  const [, reason = "", path = ""] = ENGINE_FOLDER_NOT_PRIVATE.exec(message) ?? [];
  const words = NOT_PRIVATE_WORDS.get(reason);
  if (words === undefined || path.split("/").some((name) => name === "." || name === ".."))
    return null;
  const [fact, fix] = words;
  let fixed = ITEM_FIXES.get(reason) ?? fix;
  if (PRIVATE_FOLDERS.has(path)) fixed = reason === "other-owner" ? OTHER_OWNER_FOLDER_FIX : fix;
  // A store file another user owns keeps the words a Mac sends for it.
  else if (STORE_FILE.test(path) && reason === "other-owner") fixed = fix;
  const kept = path.startsWith(".dohc/local") ? "this computer's own data" : "its History";
  return `This workspace's ${path} ${fact}, so dohc cannot keep ${kept} private. ${fixed}`;
}

// Every code the engine refuses with: `ErrorCode` in dohc-engine-protocol.
const ENGINE_CODE_WORDS = {
  AUTH_FAILED: "The server did not accept your sign-in. Sign in again.",
  PROTOCOL_VERSION_UNSUPPORTED: null,
  MALFORMED_FRAME: null,
  LIMIT_EXCEEDED: null,
  INVALID_ENVELOPE: null,
  METHOD_NOT_FOUND: null,
  INVALID_PARAMS: null,
  DEADLINE_EXCEEDED: "dohc did not answer in time. Try again.",
  CANCELLED: STOPPED,
  OVERLOADED: "dohc is busy. Try again in a moment.",
  SESSION_EXPIRED: "dohc lost its connection to this workspace. Try again.",
  WORKSPACE_UNAVAILABLE: "dohc could not reach this workspace. Try again.",
  CONFLICT: "It changed while dohc was working on it. Try again.",
  ORIGIN_DIVERGED: "The server has a different history for this workspace.",
  SHARE_UNAVAILABLE: "This share is no longer available.",
  KEY_ENVELOPE_MISSING: null,
  EPOCH_SUPERSEDED: null,
  IDENTITY_NOT_RECOGNIZED: "The server does not recognize this device.",
  FORBIDDEN: "You do not have access to this.",
  SHARE_READ_ONLY: "This share is read-only.",
  SHARE_OPERATION_REJECTED: "This change is outside what was shared.",
  PAYLOAD_TOO_LARGE: TOO_LARGE,
  QUOTA_EXCEEDED:
    "This reached a limit on your server. Your existing work stays readable and exportable.",
  RELAY_NO_PROGRESS: UNREADABLE_ANSWER,
  BLOB_MISSING: CONTENT_MISSING,
  BLOB_REFERENCE_MISSING: CONTENT_MISSING,
  BLOB_INVALID: "Some file contents are damaged.",
  IDENTITY_REQUIRED: "Connect to your server first.",
  STREAM_IDENTITY_MISMATCH: null,
  AUTHORSHIP_MISMATCH: null,
  UNKNOWN_CHAT_OPERATION: null,
  PRESENCE_CAPACITY: "Too many people are connected right now. Try again later.",
  SELF_SHARE: "You cannot share with yourself.",
  AMBIGUOUS_SELECTOR: null,
  INVALID_CHANNEL: "This Group cannot be shared.",
  RELAY_METHOD_NOT_ALLOWED: "The server does not support this.",
  RELAY_INVALID_RESPONSE: UNREADABLE_ANSWER,
  RELAY_HTTPS_REQUIRED:
    "Your server's address does not use HTTPS. Disconnect, then connect your server again with its HTTPS address.",
  INTERNAL: null,
} as const satisfies Record<DaemonErrorCode, Words>;

const CHAT_MENTION_PAGE_CHANGED_WORDS = {
  "chat-mention-access-changed": "Chat access changed. Try again.",
  "chat-mention-version-changed": ENGINE_CODE_WORDS.CONFLICT,
} as const;

// The one map from an error's class, then its message or code, to words. A
// class listed here writes its messages for developers, so none of them
// reaches a person. Keys are tried in order: the message, the message before
// its first ": " (where it names a path or a detail), the code, then "*".
export const ERROR_WORDS: Readonly<Record<string, Readonly<Record<string, Words>>>> = {
  DaemonRefusalError: {
    ...ENGINE_CODE_WORDS,
    ...CHAT_MENTION_PAGE_CHANGED_WORDS,
    "held-change-shared-owner":
      "dohc cannot drop or restore held changes in shared notes yet. Open the note to continue editing.",
    "held-change-stale":
      "The note or its file changed. Choose Drop again to review the waiting edits.",
    "held-change-missing": "There is no held change to drop. Open the note again.",
    "held-change-conflict": "The note has a conflict. Resolve it before using Drop.",
    "held-change-undo-stale": "The note changed after Drop. Open History to find the waiting text.",
    "Workspace is still updating. Try again.": UPDATING,
    "History is still updating. Try again.": UPDATING,
    "dohc has not read this file yet. Open it again once dohc has read it.": NOT_READ,
    "file-locked": FILE_LOCKED_WORDS,
    "disk-full": "The disk is full. Free up space, then try again.",
    "state-corrupt": engineStoreRefusalCopy("state-corrupt"),
    "ydoc-session-busy": "This file is open for editing. Close its tabs, then try again.",
    "volume-shares-new-files": VOLUME_SHARES_NEW_FILES_WORDS,
    "workspace-owned":
      "Another copy of dohc has this workspace open. Close it there, then try again.",
    "workspace-folder-moved":
      "This workspace's folder moved while dohc had it open. Open the workspace again from where it is now.",
    "ydoc-note-uses-a-newer-body-format": NEWER_DOHC,
    "share-read-only": ENGINE_CODE_WORDS.SHARE_READ_ONLY,
    "relay-origin-diverged": ENGINE_CODE_WORDS.ORIGIN_DIVERGED,
    "relay-server-busy": "The server is busy. Try again in a moment.",
    "*": null,
  },
  // dohc restarts its engine by itself, except while quitting or when this
  // copy of dohc has no engine to start.
  EngineDaemonUnavailableError: {
    "Rust engine lifecycle is already stopping.": null,
    "Rust engine binary not found": REINSTALL,
    "Electron resources path is unavailable for the packaged Rust engine.": REINSTALL,
    "*": "Try again in a moment.",
  },
  EngineRequestDeadlineError: { "*": ENGINE_CODE_WORDS.DEADLINE_EXCEEDED },
  EngineWorkspaceRetryDeadlineError: {
    "*": "dohc could not reach this workspace in time. Try again.",
  },
  EngineWorkspaceRebuildingError: {
    "*": "dohc is rebuilding this workspace's data store. Try again in a moment.",
  },
  EngineWorkspaceShuttingDownError: { "*": "dohc is quitting." },
  EngineWorkspaceFolderTimeoutError: { "*": "dohc could not reach this workspace's folder." },
  // Its message names the workspace's ID, for Copy details only.
  EngineCaptureNotSettledError: { "*": UPDATING },
  EngineWorkspaceRebindError: { "*": null },
  EngineWorkspaceSessionsClosedError: { "*": null },
  EngineRequestError: { "*": null },
  EngineClientError: { "*": null },
  DaemonProtocolError: { "*": null },
  DaemonClientCapabilityError: { "*": null },
  AppCompilerTimeoutError: { "*": APP_COMPILER_TIMEOUT_WORDS },
  CompilerProcessError: {
    exit: "The app's code did not build.",
    timeout: "Building the app took too long. Try again.",
    input: "The app's code is too large to build.",
    output: "The app's build output is too large.",
    stderr: "The app's build reported too many problems.",
    spawn: "dohc could not start building the app. Restart dohc and try again.",
    cancelled: "Building the app stopped before it finished. Try again.",
    "*": null,
  },
  // The process that holds a Collection's records. A failed action's message
  // can carry SQLite's own text, so only these codes reach a person.
  PersistentRuntimeError: {
    worker_deadline: "It took too long to finish. Try again.",
    worker_stopped: STOPPED,
    worker_closed: STOPPED,
    worker_aborted: STOPPED,
    queue_full: "dohc is busy with other Collection work. Try again in a moment.",
    queue_deadline: "dohc is busy with other Collection work. Try again in a moment.",
    stale_revision: "The Collection changed while dohc was working on it. Try again.",
    "*": null,
  },
  // A restore History's current rules refuse. An unreadable rules file's
  // message leads with the files dohc can't read, then the parser's own text,
  // which only Copy details carry. "It" is dohc, the caller's sentence's actor.
  RestorePolicyRefusalError: {
    ".dohc/files.toml": "dohc cannot read .dohc/files.toml. Fix the file, then try again.",
    ".dohc/visibility.toml":
      "dohc cannot read .dohc/visibility.toml. Fix the file, then try again.",
    ".dohc/files.toml and .dohc/visibility.toml":
      "dohc cannot read .dohc/files.toml and .dohc/visibility.toml. Fix the files, then try again.",
    ".dohc": "dohc cannot read this workspace's .dohc folder. Fix the folder, then try again.",
    "path-not-admitted":
      "History no longer tracks this file. Track it in .dohc/files.toml, then try again.",
    "*": null,
  },
  // A .dohc/manifest.json dohc will not adopt. Its message names the
  // parser's reason, for Copy details only. "Its" and "it" are the folder
  // the caller's sentence names.
  WorkspaceManifestError: {
    unreadable: "dohc cannot read its .dohc/manifest.json. Fix the file, then try again.",
    "newer-version": NEWER_DOHC,
    "*": null,
  },
  // A file from another person that dohc could not prepare to open in
  // another app. Its message is the system's own, for Copy details only.
  MarkedCopyError: { "*": null },
  // The file system's codes. A plain error with no listed code keeps its
  // message, because dohc writes those for people.
  Error: {
    ...CHAT_MENTION_PAGE_CHANGED_WORDS,
    EACCES: "dohc does not have permission to use this file or folder.",
    EPERM: "dohc does not have permission to use this file or folder.",
    ENOENT: "The file or folder is not there anymore.",
    EBUSY: "Another program is using this file or folder. Close it there, then try again.",
    // Import to SQLite never replaces a file. The caller's sentence names
    // the database's path.
    "Database already exists": "That file already exists. Rename or move it, then try again.",
  },
  TypeError: { "*": null },
  RangeError: { "*": null },
  ReferenceError: { "*": null },
  SyntaxError: { "*": null },
  ZodError: { "*": null },
};

// When nothing else applies and no caller said what failed.
export const UNKNOWN_ERROR_WORDS = "dohc could not finish that.";

// The sentence a notice owner files for each failure code. A code with no
// words here does not compile. The shell then words the failure's cause as it
// words any error: usually after this sentence, but in place of it for an
// error with its own title, a shared-file refusal, or words that already start
// with the sentence (`reportShellError`, `withErrorWords`).
export type FailureWords = { [Code in FailureCode]: (facts: FailureFacts[Code]) => string };
const VERSIONS_READ_WORDS: Record<FailureFacts["versions-reads"]["read"], string> = {
  "last-changes": "dohc could not read when each version last changed.",
  counts: "dohc could not count the files that differ from Main.",
  conflicts: "dohc could not read which merges have files to decide.",
  several: "dohc could not finish loading Versions.",
};
const FAILURE_WORDS: FailureWords = {
  "versions-reads": ({ read }) => VERSIONS_READ_WORDS[read],
};
export function failureSentence<Code extends FailureCode>(failure: {
  code: Code;
  facts: FailureFacts[Code];
}): string {
  return FAILURE_WORDS[failure.code](failure.facts);
}

// A bare code such as `invalid-input` or `EACCES`, or one that leads a message.
const RAW_CODE = /^(?:\S*[-_]\S*|[A-Z0-9]{3,})$|^[A-Z][A-Z0-9_]+: /;
// Data, such as the JSON a validation error sends as its message, or a stack.
// A sentence can start with a bracket, as a button named "[Send]" does.
function isDump(message: string): boolean {
  if (message.includes("\n")) return true;
  if (!/^[[{]/.test(message)) return false;
  try {
    return typeof JSON.parse(message) === "object";
  } catch {
    return false;
  }
}
const IPC_PREFIX = /^Error invoking remote method '[^']*': /;
const CLASS_PREFIX =
  /^((?:[A-Z][A-Za-z0-9]*)?Error)(?: \[([^\]\s=]+)\])?(?: \[retryAfterMs=(\d{1,15})\])?(?: \[computer=([^\]\s]+)\])?(?: \[stopped=(read|call)\])?: /;

// The engine client's `wireCode`, the dataset worker's `code`, the compiler's
// `reason`.
function codeOf(error: Error): string | null {
  for (const field of ["wireCode", "code", "reason"]) {
    const value: unknown = Reflect.get(error, field);
    if (typeof value === "string" && /^[A-Za-z][\w-]{0,63}$/.test(value)) return value;
  }
  return null;
}

// How long the error says to wait before trying again, as a Collection's dataset worker sets it.
function retryAfterOf(error: Error): number | null {
  const value: unknown = Reflect.get(error, "retryAfterMs");
  return Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : null;
}

// The name of the computer that keeps a workspace's Collections, as a Collections refusal sets it.
function computerLabelOf(error: Error): string | null {
  const value: unknown = Reflect.get(error, "computerLabel");
  return typeof value === "string" && value !== "" ? value : null;
}

// The class, the code, the wait, and the computer, as the wire carries them before the message.
function wireName(error: Error, code: string): string {
  const wait = retryAfterOf(error),
    computer = computerLabelOf(error);
  return `${error.name} [${code}]${wait === null ? "" : ` [retryAfterMs=${wait}]`}${computer === null ? "" : ` [computer=${encodeURIComponent(computer)}]`}`;
}

// A name that does not decode names no computer.
function decodedComputer(wire: string | undefined): string | null {
  if (wire === undefined) return null;
  try {
    return decodeURIComponent(wire) || null;
  } catch {
    return null;
  }
}

/** A call on the workspace its window has stopped: a read, which lost nothing, or any other call. */
export type StoppedWorkspaceCall = "read" | "call";

/**
 * Main's IPC boundary: keeps the error's code, wait and computer in the one
 * string Electron sends, and whether the call failed on the workspace its
 * window has stopped.
 */
export function ipcWireError(error: unknown, stopped?: StoppedWorkspaceCall): unknown {
  if (!(error instanceof Error)) return error;
  const code = codeOf(error);
  // Electron sends only toString(). Keep safe compiler facts in Copy details,
  // while readError maps this name back to the unchanged sentence above.
  const details: unknown =
    error.name === "AppCompilerTimeoutError"
      ? Reflect.get(error, "details")
      : error instanceof ProposalFileLiveError
        ? JSON.stringify(error.files)
        : undefined;
  if (code === null && typeof details !== "string" && stopped === undefined) return error;
  const wire = new Error(`${error.message}${typeof details === "string" ? `\n${details}` : ""}`, {
    cause: error,
  });
  wire.name = `${code === null ? error.name : wireName(error, code)}${stopped === undefined ? "" : ` [stopped=${stopped}]`}`;
  return wire;
}

function parse(error: unknown) {
  let text = "";
  if (typeof error === "string") text = error;
  else if (error instanceof Error) {
    const code = codeOf(error);
    text =
      error.name === "Error" && code === null
        ? error.message
        : `${code === null ? error.name : wireName(error, code)}: ${error.message}`;
  }
  text = text.replace(IPC_PREFIX, "").trim();
  const match = CLASS_PREFIX.exec(text);
  return {
    text,
    name: match?.[1] ?? "Error",
    code: match?.[2],
    retryAfterMs: match?.[3] === undefined ? undefined : Number(match[3]),
    computer: decodedComputer(match?.[4]),
    stopped: match?.[5] as StoppedWorkspaceCall | undefined,
    message: (match ? text.slice(match[0].length) : text).trim(),
  };
}

export interface ReadError {
  canRetry?: false;
  // "not-a-workspace": the folder can never be a workspace, so the way out is
  // another folder, or removing this one from the list.
  refusal?: "synced-deletion" | "not-a-workspace";
  details?: string;
  title?: string;
  /** What a person reads, or null when only the caller's sentence applies. */
  words: string | null;
  /**
   * The words come from the map above. They say why and what to do next,
   * not what failed, so the caller's sentence goes first.
   */
  mapped: boolean;
  /** The error as it arrived, for Copy details; null when `words` says it all. */
  cause: string | null;
}

const NOT_A_WORKSPACE = { canRetry: false, refusal: "not-a-workspace" } as const;

/** The code of a request that needs the workspace to sync first. Its words stay the error's own. */
export const WORKSPACE_NOT_SYNCED = "workspace-not-synced";

export function readError(error: unknown): ReadError {
  const { text, name, code, message } = parse(error);
  if (
    name === "SyncedDeletionRevivalError" ||
    name === "SyncedDeletionStaleError" ||
    (name === "DaemonRefusalError" && message === "synced-deletion-revival-refused")
  ) {
    const path = error instanceof SyncedDeletionRevivalError ? error.path : "this file";
    // dohc's own refusal carries an instruction or the Reason as its message,
    // so Copy details would repeat it, or give a second instruction.
    return {
      ...SYNCED_DELETION_REVIVAL_WORDS(
        path,
        name === "SyncedDeletionStaleError",
        error instanceof SyncedDeletionRevivalError && error.restore,
      ),
      mapped: false,
      cause: name === "DaemonRefusalError" ? text : null,
      canRetry: false,
      ...(name !== "SyncedDeletionStaleError" ? { refusal: "synced-deletion" as const } : {}),
    };
  }
  if (code === WORKSPACE_NOT_SYNCED) return { words: message, mapped: false, cause: null };
  if (code === PRIVACY_DENIED || (name === "DaemonRefusalError" && message === PRIVACY_DENIED)) {
    return { words: PRIVACY_DENIED_WORDS, mapped: true, cause: text };
  }
  if (name === "DaemonRefusalError" && message.startsWith("capture-file-held: ")) {
    const path = message.slice("capture-file-held: ".length);
    return { words: captureHeldLiveMessage(path), mapped: false, cause: text };
  }
  const notPrivate = name === "DaemonRefusalError" ? engineFolderNotPrivateWords(message) : null;
  if (notPrivate !== null) return { words: notPrivate, mapped: true, cause: text };
  if (name === "LiveFolderError" || name === "HistoryOffError" || name === "LivePageOwnedError") {
    const [title = "", ...body] = message.split("\n");
    return { title, words: body.join("\n"), mapped: false, cause: null };
  }
  // The review offers Stop live editing for the files that follow the sentence.
  if (name === "ProposalFileLiveError")
    return { words: message.split("\n")[0] ?? message, mapped: false, cause: null };
  // The Explorer asks before changing these files. Anywhere else the
  // sentence says what happened; the file names follow it.
  if (name === "NotVersionedError")
    return { words: message.split("\n")[0] ?? message, mapped: false, cause: null };
  // The Explorer asks before such a move. Anywhere else the sentence says what may change.
  if (name === "AccessChangeError") return { words: message, mapped: false, cause: null };
  // Records stop a field change: the sentence says which and how to go on, and the same change refuses again.
  if (name === "FieldChangeRefusalError")
    return { words: message, mapped: false, cause: null, canRetry: false };
  // A file too large to place or link: the sentence names its size and the limit.
  if (name === "WorkFileTooLargeError")
    return { words: message, mapped: false, cause: null, canRetry: false };
  if (name === "LargeFileExcludedError")
    return { words: message, mapped: false, cause: null, canRetry: false };
  // The person chose not to add a file too large to sync.
  if (name === "LargeFileDeclinedError") return { words: message, mapped: false, cause: null };
  if (name === "ReservedWorkspaceIdError") {
    return {
      title: RESERVED_WORKSPACE_ID_TITLE,
      words: message,
      mapped: false,
      cause: text,
      ...NOT_A_WORKSPACE,
    };
  }
  if (name === "WorkspaceFolderRefusalError")
    return { words: message, mapped: false, cause: text, ...NOT_A_WORKSPACE };
  // The merge dialog words a merge that stopped partway, since only it knows
  // the version. The message is the failure's own text, for Copy details.
  if (name === "MergeStoppedPartwayError") return { words: null, mapped: false, cause: message };
  if (
    name === "DaemonRefusalError" &&
    code === "INVALID_PARAMS" &&
    ["Each choice is one line of at most 200 characters.", "Each choice appears once."].includes(
      message,
    )
  ) {
    return { words: message, mapped: false, cause: text };
  }
  const plain = name === "Error" && code === undefined;
  const entry = ERROR_WORDS[name];
  const lead = message.split(": ")[0];
  const key =
    entry &&
    [message, lead, code, "*"].find(
      (candidate) => candidate !== undefined && Object.hasOwn(entry, candidate),
    );
  if (entry && key !== undefined) {
    const words = entry[key] ?? null;
    return {
      words,
      mapped: words !== null,
      cause: text,
      ...(name === "DaemonRefusalError" && NO_RETRY_REFUSALS.has(key)
        ? { canRetry: false as const }
        : {}),
    };
  }
  if (!message) return { words: null, mapped: false, cause: null };
  if (RAW_CODE.test(message) || isDump(message)) {
    return { words: null, mapped: false, cause: plain ? message : text };
  }
  return { words: message, mapped: false, cause: plain ? null : text };
}

export function isConflictStaleTarget(error: unknown): boolean {
  const { name, message } = parse(error);
  return (
    (name === "DaemonRefusalError" || name === "VersionedTextStoreError") &&
    message === "conflict-stale-target"
  );
}

/**
 * Whether a Collection on this computer refused a request because it names
 * rules the Collection has replaced. The host ran nothing, and the same
 * request can never run. A Collection on a server answers this with a bare
 * `conflict`, as it answers an archived Collection, so this reads false there.
 */
export function isCollectionRulesReplaced(error: unknown): boolean {
  const { name, code, message } = parse(error);
  return (
    name === "DatasetHostError" &&
    code === "conflict" &&
    message === "The Collection's rules changed. Its owner must approve this access again."
  );
}

/** A caller's sentence, then the error's words when they add to it. */
export function withErrorWords(sentence: string, error: unknown): string {
  const { words } = readError(error);
  // A caller's sentence that already ends with the words says them once.
  if (words && sentence.endsWith(` ${words}`)) return sentence;
  return words && words !== sentence && !words.startsWith(`${sentence} `)
    ? `${sentence} ${words}`
    : words || sentence;
}

/** Whether a file can't go on a canvas, or the person chose not to add it. Its words name the file and say why. */
export function isWorkFileRefused(error: unknown): boolean {
  return ["WorkFileTooLargeError", "LargeFileExcludedError", "LargeFileDeclinedError"].includes(
    parse(error).name,
  );
}

export class AppInspectionError extends Error {
  override name = "AppInspectionError";
}

/** A problem reading or building an app, separate from a request to review its access. */
export function readAppInspectionError(error: unknown): string | null {
  const { name, message } = parse(error);
  return name === "AppInspectionError" ? message : null;
}

/** The class of a save refused because an agent it adds is in the settings file by then. */
export const AGENT_ID_TAKEN_ERROR = "AgentIdTakenError";

/** Whether a settings save was refused because an agent it adds is in the file by then. */
export function isAgentIdTaken(error: unknown): boolean {
  return parse(error).name === AGENT_ID_TAKEN_ERROR;
}

/** The class of a protected copy's Restore or Discard that fails the same way every time. */
export const PROTECTED_COPY_FINAL_ERROR = "ProtectedCopyFinalError";

/** Whether Try again would give a protected copy's Restore or Discard the same answer. */
export function isProtectedCopyFinal(error: unknown): boolean {
  return parse(error).name === PROTECTED_COPY_FINAL_ERROR;
}

export const GROUP_NAME_TAKEN_ERROR = "GroupNameTakenError";

export function isGroupNameTaken(error: unknown): boolean {
  return parse(error).name === GROUP_NAME_TAKEN_ERROR;
}

export const CLOUD_SYNC_CANCELLED_ERROR = "CloudSyncFolderCancelledError";

export function isCloudSyncFolderCancelled(error: unknown): boolean {
  return parse(error).name === CLOUD_SYNC_CANCELLED_ERROR;
}

/** A Collection that waits before it reopens, because reopening it kept failing: the supervisor's words and its wait. */
export function readCollectionReopenWait(error: unknown): { words: string; waitMs: number } | null {
  const { name, code, retryAfterMs, message } = parse(error);
  return name === "DatasetReopenWaitError" &&
    code === "dataset_reopen_wait" &&
    retryAfterMs !== undefined
    ? { words: message, waitMs: retryAfterMs }
    : null;
}

/** A Collection its server can't open because storage is full, with the server's words for whose and who can fix it. */
export function collectionStorageFullError(words: string): Error {
  return Object.assign(new Error(words), {
    name: "DatasetStorageFullError",
    code: DATASET_STORAGE_FULL,
  });
}
export function readCollectionStorageFull(error: unknown): string | null {
  const { code, message } = parse(error);
  return code === DATASET_STORAGE_FULL ? message : null;
}

/**
 * Why this computer cannot use a workspace's Collections: no computer keeps
 * them yet, another one keeps them, this computer joined a workspace whose
 * Collections another one keeps, dohc cannot read which one, the store
 * this computer keeps is not there or was replaced, or the record changed
 * while dohc wrote it.
 */
export const COLLECTIONS_REFUSAL_KINDS = [
  "unclaimed",
  "elsewhere",
  "joined",
  "unreadable",
  "missing",
  "replaced",
  "changed",
] as const;
/** Refusals that keeping the Collections here can answer, after the person confirms where needed. */
export const KEEPABLE_COLLECTIONS_REFUSALS: readonly CollectionsRefusalKind[] = [
  "unclaimed",
  "elsewhere",
];
export type CollectionsRefusalKind = (typeof COLLECTIONS_REFUSAL_KINDS)[number];
export const COLLECTIONS_REFUSAL_CODE = "collections-";
/** Refusals about which computer keeps the Collections, rather than a fault. */
export const HELD_COLLECTIONS_REFUSALS: readonly CollectionsRefusalKind[] = [
  "unclaimed",
  "elsewhere",
  "joined",
];
/** Refusals that stay until a person acts, so Try again cannot help. */
export const LASTING_COLLECTIONS_REFUSALS: readonly CollectionsRefusalKind[] = [
  "unclaimed",
  "joined",
];
/** The control that keeps a workspace's Collections on this computer. */
export const USE_THIS_COMPUTER = "Use this computer";

/** Where another computer keeps a workspace's Collections, and the two ways on. */
export function collectionsElsewhereWords(computer: { label: string; sameName: boolean }): string {
  const where = computer.sameName
    ? `${computer.label}, another installation of dohc with this computer's name`
    : computer.label;
  return `These Collections are on ${where}. Open this workspace there to use them, or to move them to a server.`;
}

/**
 * main's refusal to use a workspace's Collections here, with its words.
 * Another computer's refusal names it, or null when the error named none.
 */
export type CollectionsRefusalRead =
  | { kind: Exclude<CollectionsRefusalKind, "elsewhere">; words: string }
  | { kind: "elsewhere"; words: string; computer: string | null };

/** A moved Collection whose server dohc can't reach, with no saved copy on this computer. */
export class CollectionServerUnreachableError extends Error {
  override name = "CollectionServerUnreachableError";
}

/**
 * A Collection's move to a server that stopped after this computer stopped
 * changing it. `waited`: the request only waited for a move another request
 * started, which reports the stop itself. A server that refused its size says
 * which limit it reached.
 */
export class CollectionMoveUnfinishedError extends Error {
  override name = "CollectionMoveUnfinishedError";
  readonly code: "waited" | undefined;
  constructor(host: string, options: { cause: unknown; waited?: boolean }) {
    const { cause } = options;
    const full =
      cause instanceof Error && "status" in cause && cause.status === 413
        ? ` ${host} refused it: ${cause.message}`
        : "";
    super(
      `This Collection did not finish moving to ${host}. Its records are kept on this computer.${full}`,
      { cause },
    );
    this.code = options.waited ? "waited" : undefined;
  }
}

/** A request that failed only because it waited for another request's Collection move, which stopped. */
export function waitedForCollectionMove(error: unknown): boolean {
  const { name, code } = parse(error);
  return name === "CollectionMoveUnfinishedError" && code === "waited";
}

/**
 * A stopped Collection move's error with the Collection's name in place of "This Collection", for a row among others in Notices.
 * The name goes in quotes, so a name such as "CRM: Accounts" never reads as a code that hides the words.
 */
export function namingCollectionMove(error: unknown, collection: string): unknown {
  const { name, text } = parse(error);
  return name === "CollectionMoveUnfinishedError"
    ? text.replace(": This Collection ", () => `: "${collection.replace(/\s+/g, " ")}" `)
    : error;
}

/** The words a Collection's page shows in place of its records when its server is out of reach and it has no saved copy. */
export function readCollectionServerUnreachable(error: unknown): string | null {
  const { name, message } = parse(error);
  return name === "CollectionServerUnreachableError" && message ? message : null;
}

export function readCollectionsRefusal(error: unknown): CollectionsRefusalRead | null {
  const { name, code, computer, message } = parse(error);
  if (name !== "CollectionsRefusalError" || !code?.startsWith(COLLECTIONS_REFUSAL_CODE) || !message)
    return null;
  const kind = COLLECTIONS_REFUSAL_KINDS.find(
    (candidate) => code === `${COLLECTIONS_REFUSAL_CODE}${candidate}`,
  );
  if (kind === "elsewhere") return { kind, words: message, computer };
  return kind === undefined ? null : { kind, words: message };
}

/** Only a guard that stopped the transaction can send the window back to review. */
export class FieldReviewRequiredError extends Error {
  override name = "FieldReviewRequiredError";
}
export function fieldReviewRequired(error: unknown): boolean {
  return parse(error).name === "FieldReviewRequiredError";
}

/** The sentence a field change's records refused it with, or null for any other failure. */
export function fieldChangeRefusalWords(error: unknown): string | null {
  const { name, message } = parse(error);
  return name === "FieldChangeRefusalError" ? message : null;
}

/** A list main refused, as the error a report reads it from. */
export function collectionsRefusalError(refusal: DatasetListRefusal): Error {
  return Object.assign(new Error(refusal.words), {
    name: "CollectionsRefusalError",
    code: `${COLLECTIONS_REFUSAL_CODE}${refusal.kind}`,
    computerLabel: refusal.kind === "elsewhere" ? refusal.computer : null,
  });
}

const LIVE_EDITING_STOPPED = "live-editing-stopped";
const LIVE_EDITING_STOPPED_LEAD = "History is still paused. Live editing stopped on ";

/**
 * Try again on History that stopped recording, refused because it is still
 * paused. `paths`: the pages whose live editing stopped, which keep History
 * paused until they close; empty when something else keeps it paused. The
 * message carries them as a JSON array, so any path survives Electron's one
 * string whole.
 */
export class HistoryStillPausedError extends Error {
  override name = "HistoryStillPausedError";
  readonly code: typeof LIVE_EDITING_STOPPED | undefined;
  constructor(readonly paths: readonly string[]) {
    super(
      paths.length === 0
        ? "History is still paused."
        : `${LIVE_EDITING_STOPPED_LEAD}${JSON.stringify(paths)}`,
    );
    this.code = paths.length === 0 ? undefined : LIVE_EDITING_STOPPED;
  }
}

const PROPOSAL_FILE_LIVE = "proposal-file-live";

/** A file an Accept was refused for because it is edited live. */
export type ProposalLiveFile = { objectId: string; path: string };

/**
 * The server refused to accept a recipient's changes because files in them
 * are edited live. The message is the server's sentence, which the CLI and
 * MCP show. The window gets `files` on the line after it, as JSON, so the
 * review can stop live editing for each.
 */
export class ProposalFileLiveError extends Error {
  override name = "ProposalFileLiveError";
  readonly code = PROPOSAL_FILE_LIVE;
  constructor(
    message: string,
    readonly files: readonly ProposalLiveFile[],
  ) {
    super(message);
  }
}

/** The files an Accept was refused for because they are edited live; empty for any other error. */
export function proposalLiveFiles(error: unknown): readonly ProposalLiveFile[] {
  const { name, code, message } = parse(error);
  if (name !== "ProposalFileLiveError" || code !== PROPOSAL_FILE_LIVE) return [];
  const newline = message.indexOf("\n");
  if (newline < 0) return [];
  let files: unknown;
  try {
    files = JSON.parse(message.slice(newline + 1));
  } catch {
    return [];
  }
  return Array.isArray(files) &&
    files.every(
      (file): file is ProposalLiveFile =>
        typeof file === "object" &&
        file !== null &&
        typeof (file as ProposalLiveFile).objectId === "string" &&
        (file as ProposalLiveFile).objectId !== "" &&
        typeof (file as ProposalLiveFile).path === "string" &&
        (file as ProposalLiveFile).path !== "",
    )
    ? files
    : [];
}

/** The pages whose live editing stopped, when that is what kept History paused after Try again; empty otherwise. */
export function liveEditingStoppedPaths(error: unknown): readonly string[] {
  const { name, code, message } = parse(error);
  if (
    name !== "HistoryStillPausedError" ||
    code !== LIVE_EDITING_STOPPED ||
    !message.startsWith(LIVE_EDITING_STOPPED_LEAD)
  )
    return [];
  let paths: unknown;
  try {
    paths = JSON.parse(message.slice(LIVE_EDITING_STOPPED_LEAD.length));
  } catch {
    return [];
  }
  return Array.isArray(paths) &&
    paths.length > 0 &&
    paths.every((path): path is string => typeof path === "string" && path !== "")
    ? paths
    : [];
}

/**
 * Try again on History found it still taking in files: the engine refused
 * while it reads the folder, or capture outlasted its settle budget.
 */
export function isHistoryCatchingUp(error: unknown): boolean {
  return isWorkspaceUpdatingError(error) || parse(error).name === "EngineCaptureNotSettledError";
}
/** Main's code for a 404 from a Collection route on the server. The server sends it for a Collection the caller can't change, too. */
export const DATASET_SERVER_NOT_FOUND = "dataset_not_found";
export function isDatasetServerNotFound(error: unknown): boolean {
  return parse(error).code === DATASET_SERVER_NOT_FOUND;
}
/** Main's code for an owner's action on a Collection asked from a shared view, which only its owner can take. */
export const DATASET_OWNER_ONLY = "dataset_owner_only";
export function datasetOwnerOnlyError(): Error {
  return Object.assign(new Error("Open the original workspace to manage this Collection."), {
    code: DATASET_OWNER_ONLY,
  });
}
export function isDatasetOwnerOnly(error: unknown): boolean {
  return parse(error).code === DATASET_OWNER_ONLY;
}
/** Main's code for a shared Collection's request the server refused only because too many came at once. */
export const DATASET_RATE_LIMITED = "dataset_rate_limited";
export function isDatasetRateLimited(error: unknown): boolean {
  return parse(error).code === DATASET_RATE_LIMITED;
}
export interface DatasetServerErrorInfo {
  readonly status: number;
  readonly retryAfterMs?: number;
}
const datasetServerErrors = new WeakMap<Error, DatasetServerErrorInfo>();
export function readDatasetServerError(error: unknown): DatasetServerErrorInfo | undefined {
  return error instanceof Error ? datasetServerErrors.get(error) : undefined;
}
/** Gives a Collection route's 404 "not found" its code, so callers can name the cause. Its words stay. */
export function markDatasetServerNotFound(
  failure: Error,
  status: number,
  body: { code?: unknown } | null | undefined,
  retryAfterHeader?: string | null,
): Error {
  const retryText = retryAfterHeader?.trim() ?? "";
  const retrySec = /^\d{1,4}$/.test(retryText) ? Number(retryText) : null;
  const retryAfterMs =
    retrySec !== null && retrySec >= 1 && retrySec <= 3600 ? retrySec * 1000 : undefined;
  datasetServerErrors.set(failure, {
    status,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  });
  if (status === 404 && body?.code === "not_found")
    return Object.assign(failure, { code: DATASET_SERVER_NOT_FOUND });
  return failure;
}

/** macOS refused dohc a folder: System Settings, not dohc, can fix it. */
export function isPrivacyDenied(error: unknown): boolean {
  return readError(error).words === PRIVACY_DENIED_WORDS;
}

/** The volume adds sharing permissions to new files, so dohc refused to write one. */
export function isVolumeSharesNewFiles(error: unknown): boolean {
  return readError(error).words === VOLUME_SHARES_NEW_FILES_WORDS;
}

/** A refusal only a newer dohc can get past, so Try again would do nothing. */
export function needsNewerDohc(error: unknown): boolean {
  return readError(error).words === NEWER_DOHC;
}

/**
 * The code of dohc failing to allow itself in T3 Code with its own sign-in
 * code. T3 Code's page is then the other way. No other failure carries it.
 */
export const T3_CODE_CANNOT_ALLOW_HERE = "cannot-allow-here";
export function isT3CodeCannotAllowHere(error: unknown): boolean {
  return parse(error).code === T3_CODE_CANNOT_ALLOW_HERE;
}

export const CHAT_SESSION_HELD = "chat-session-held";

const ACTION_REFUSED = "action-refused";

/** What the person just asked for is not allowed, and `words` say why. Not for a call that failed. */
export function actionRefusedError(words: string, cause?: unknown): Error {
  return Object.assign(new Error(words, { cause }), { code: ACTION_REFUSED });
}

export function isActionRefused(error: unknown): boolean {
  return parse(error).code === ACTION_REFUSED;
}

/** The code an error carries, read back from the string main's IPC boundary sends. */
export function refusalCode(error: unknown): string | undefined {
  return parse(error).code;
}

/** A read that failed on the workspace its window has stopped. It lost nothing. */
export function isStoppedWorkspaceRead(error: unknown): boolean {
  return parse(error).stopped === "read";
}

/** A call that failed on the workspace its window has stopped. Try again cannot succeed until the stop ends. */
export function isStoppedWorkspaceCall(error: unknown): boolean {
  return parse(error).stopped !== undefined;
}

/** The engine refuses reads this way while it reads a new workspace's files. */
export function isWorkspaceUpdatingError(error: unknown): boolean {
  const { name, code, message } = parse(error);
  return (
    name === "DaemonRefusalError" &&
    code === "OVERLOADED" &&
    ERROR_WORDS.DaemonRefusalError?.[message] === UPDATING
  );
}

export function isPathTaken(error: unknown): boolean {
  return parse(error).code === "EEXIST";
}

/** A merge failed after some of the version's files were already in Main. */
export function isMergeStoppedPartway(error: unknown): boolean {
  return parse(error).name === "MergeStoppedPartwayError";
}

/** A share's refusal of a write: the file is read-only inside dohc, not on disk. */
export function isShareReadOnlyRefusal(error: unknown): boolean {
  const { name, code } = parse(error);
  return (
    name === "SharedFileReadOnlyError" ||
    (name === "DaemonRefusalError" && code === "SHARE_READ_ONLY")
  );
}

/** History's current rules refused a restore. Its words say why and what to do next. */
export function isRestorePolicyRefusal(error: unknown): boolean {
  return parse(error).name === "RestorePolicyRefusalError";
}

/**
 * The files a rename, move or delete in a version would change in Main too,
 * because the version does not track them, or null for any other error.
 */
export function notVersionedPaths(error: unknown): string[] | null {
  const { name, message } = parse(error);
  return name === "NotVersionedError" ? message.split("\n").slice(1).filter(Boolean) : null;
}

/** Why a move asked without confirming may change who can see the item, or null. */
export function accessChangeWarning(error: unknown): string | null {
  const { name, message } = parse(error);
  return name === "AccessChangeError" ? message : null;
}

/** A folder move or delete refused while a page in it has live editing on. Try again reruns it. */
export function isLiveFolderRefusal(error: unknown): boolean {
  return parse(error).name === "LiveFolderError";
}

/** A change refused for live editing, or because History is off to check it. Each carries a title and a body. */
export function isLiveEditingRefusal(error: unknown): boolean {
  const { name } = parse(error);
  return name === "LiveFolderError" || name === "HistoryOffError" || name === "LivePageOwnedError";
}

/** The page, or the folder, a live-editing refusal names: what its Stop live editing stops. */
export function liveStopScope(error: unknown): { path: string; folder: boolean } | null {
  const { name, message } = parse(error);
  if (name !== "LivePageOwnedError" && name !== "LiveFolderError") return null;
  const path = /"(.+)"/u.exec(message.split("\n")[0] ?? "")?.[1];
  return path ? { path, folder: name === "LiveFolderError" } : null;
}

/** A page this computer owns live can't be moved, deleted or restored, or have such a change undone. */
export function isLivePageOwnedRefusal(error: unknown): boolean {
  return parse(error).name === "LivePageOwnedError";
}

/** "replace" is a move or rename onto a page that the move would replace. */
export type LivePageAction = "move" | "rename" | "delete" | "restore" | "replace" | "archive";

export function livePageTitle(path: string, action: LivePageAction): string {
  return `dohc cannot ${action} "${path}" while it has live editing on`;
}

/** The body for an Undo, and for a move that would replace the page. */
export const LIVE_PAGE_TRY_AGAIN_BODY = "Stop live editing for this page, then try again.";

export function livePageBody(action: LivePageAction): string {
  if (action === "replace") return LIVE_PAGE_TRY_AGAIN_BODY;
  return `Stop live editing for this page, then ${action} it again.`;
}

/** Up to three quoted names, then how many more. */
export function namedList(names: readonly string[]): string {
  const shown = names.slice(0, 3).map((name) => `"${name}"`);
  const more = names.length - shown.length;
  if (more > 0) return `${shown.join(", ")} and ${more} more`;
  return shown.length < 2 ? shown.join("") : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
}

/** The change an Undo would reverse: a rename, a move, or a copy's creation. */
export type LivePageUndone = "renaming" | "moving" | "creating";

export function livePageUndoTitle(path: string, undone: LivePageUndone): string {
  return `dohc cannot undo ${undone} "${path}" while it has live editing on`;
}

// Without capture, dohc can't check a page or folder for live editing.
export function historyOffTitle(path: string, action: "move" | "rename" | "delete"): string {
  return `dohc cannot ${action} "${path}" while History is off`;
}

export const HISTORY_OFF_PAGE_BODY =
  "Without History, dohc cannot check whether this page has live editing on. Restart dohc to try again.";
export const HISTORY_OFF_FOLDER_BODY =
  "Without History, dohc cannot check whether a page in it has live editing on. Restart dohc to try again.";

/** The engine refuses to move, delete or restore a shared live file this way. */
export function isSharedLiveFileRefusal(error: unknown): boolean {
  return parse(error).name === "LiveDocumentMutationError";
}

/** A restore History refuses for a shared live file: a title, then what to do. */
export const sharedLiveRestoreTitle = (path: string): string =>
  `dohc cannot restore "${path}" because it has been shared live`;
export const SHARED_LIVE_RESTORE_BODY = "Copy the text you want from History into the file.";

/** Stop and restore's two lines for that file, within its 500-character detail. A long path keeps its end. */
export function sharedLiveRestoreDetail(path: string): string {
  const lines = (shown: string) => `${sharedLiveRestoreTitle(shown)}\n${SHARED_LIVE_RESTORE_BODY}`;
  const room = 500 - lines("").length;
  return lines(path.length > room ? `…${path.slice(1 - room)}` : path);
}

/** A chat page cursor lost its access or version binding. Restart the walk once. */
export function isChatMentionPageChanged(error: unknown): boolean {
  const { name, code, message } = parse(error);
  return (
    ((name === "DaemonRefusalError" && code === "CONFLICT") ||
      (name === "Error" && code === undefined)) &&
    Object.hasOwn(CHAT_MENTION_PAGE_CHANGED_WORDS, message)
  );
}

export function isCaptureFileHeldRefusal(error: unknown): boolean {
  const { name, code, message } = parse(error);
  return (
    name === "DaemonRefusalError" &&
    code === "CONFLICT" &&
    message.startsWith("capture-file-held: ")
  );
}

// A note changed outside dohc closed, but capture has not recorded the new
// version, so the note did not open again. Try again sits beside it.
export function outsideVersionWaitingMessage(path: string): string {
  return `dohc could not open the new version of "${path}". History has not recorded it yet.`;
}

// Capture holds every refused outside edit with one reason, so these words
// name each form it refuses. Restoring the file's earlier bytes lets capture record it again.
export const CAPTURE_HELD_WORDS =
  "dohc cannot read this file's Markdown. Common causes are nested lists in a synced workspace or deeply nested quotes. Your outside edit is still in the file on disk. Copy it first, then restore the file's earlier contents. If dohc still cannot read the file, add a newline at the end. For nested lists, make the edit in dohc after the file opens again.";

export function captureHeldLiveMessage(path: string): string {
  return `dohc cannot open "${path}" for live editing. ${CAPTURE_HELD_WORDS}`;
}

/** Access and connection failures can hide a changed grant behind an IPC error. */
export function shouldRecheckShareAccess(error: unknown): boolean {
  const { name, code, message } = parse(error);
  if (
    [
      "RelayUnauthorizedError",
      "RelayClaimRefusedError",
      "RelayWorkspaceUnavailableError",
      "RelayUnreachableError",
      "SharedFileReadOnlyError",
      "ShareUnavailableError",
      "TimeoutError",
      "NetworkError",
    ].includes(name)
  )
    return true;
  if (
    name === "DaemonRefusalError" &&
    code !== undefined &&
    [
      "AUTH_FAILED",
      "FORBIDDEN",
      "SHARE_UNAVAILABLE",
      "SHARE_READ_ONLY",
      "SHARE_OPERATION_REJECTED",
      "SESSION_EXPIRED",
      "WORKSPACE_UNAVAILABLE",
      "IDENTITY_NOT_RECOGNIZED",
    ].includes(code)
  )
    return true;
  return /\b(?:unauthorized|forbidden|authorization failed|does not have Edit access|access to this share (?:ended|changed)|shared file session changed|share is no longer available|network (?:error|request failed|failure)|fetch failed|failed to fetch|ECONN\w*|ENOTFOUND|ETIMEDOUT)\b|Share request failed \((?:401|403|404)\)/i.test(
    message,
  );
}

export const PEEK_VERSION_MISMATCH_CODE = "peek_version_mismatch";
export function peekVersionMismatchError(): Error {
  return Object.assign(new Error("This workspace version changed."), {
    code: PEEK_VERSION_MISMATCH_CODE,
  });
}

const wordSet = (words: string) => new Set(words.split(" "));
const TRANSIENT_PEEK_DAEMON_CODES = wordSet(
  "DEADLINE_EXCEEDED CANCELLED OVERLOADED SESSION_EXPIRED WORKSPACE_UNAVAILABLE CONFLICT RELAY_NO_PROGRESS PRESENCE_CAPACITY INTERNAL",
);
const TRANSIENT_PEEK_DAEMON_MESSAGES = new Set([
  "Workspace is still updating. Try again.",
  "History is still updating. Try again.",
  "dohc has not read this file yet. Open it again once dohc has read it.",
  "file-locked",
  "ydoc-session-busy",
  "relay-server-busy",
]);
const TRANSIENT_PEEK_FS_CODES = wordSet(
  "EBUSY EAGAIN EIO EMFILE ENFILE ETIMEDOUT ECONNRESET ECONNREFUSED ENOTFOUND EPIPE",
);
const FATAL_ENGINE_UNAVAILABLE = new Set([
  "Rust engine lifecycle is already stopping.",
  "Rust engine binary not found",
  "Electron resources path is unavailable for the packaged Rust engine.",
]);
const TRANSIENT_PEEK_NAMES = wordSet(
  "EngineRequestDeadlineError EngineWorkspaceRetryDeadlineError EngineWorkspaceRebuildingError EngineWorkspaceFolderTimeoutError EngineRequestError EngineClientError PersistentRuntimeError CollectionServerUnreachableError DatasetReopenWaitError CollectionMoveUnfinishedError RelayUnreachableError RelayWorkspaceUnavailableError TimeoutError NetworkError",
);
const UNANSWERED_CODES = wordSet(
  "WORKSPACE_UNAVAILABLE DEADLINE_EXCEEDED OVERLOADED SESSION_EXPIRED CANCELLED RELAY_NO_PROGRESS RELAY_INVALID_RESPONSE transport-error ETIMEDOUT ECONNRESET ECONNREFUSED ENOTFOUND EPIPE",
);
const UNANSWERED_NAMES = wordSet(
  "EngineDaemonUnavailableError EngineRequestDeadlineError EngineWorkspaceRetryDeadlineError EngineWorkspaceRebuildingError EngineWorkspaceFolderTimeoutError EngineWorkspaceShuttingDownError EngineWorkspaceSessionsClosedError CollectionServerUnreachableError DatasetReopenWaitError RelayUnreachableError AbortError TimeoutError NetworkError LargeFileDeclinedError",
);
const UNANSWERED_MESSAGE =
  /^The workspace engine is (?:not running|unavailable)|\b(?:timed out|fetch failed|failed to fetch|network (?:error|failure|request failed)|temporarily unavailable|ECONN\w+|ETIMEDOUT|failed \(5\d\d\))/i;
const PERMANENT_PEEK_MESSAGE =
  /\b(?:outside\b.*(?:shared|scope|workspace)|no longer available|not found|does not exist|no such file|forbidden|unauthorized|permission|access (?:denied|ended|changed|refused)|not permitted|not allowed|owner only|open the original workspace|not a (?:detected )?app|collection reference broken|collection source unavailable|version changed)\b/i;
const TRANSIENT_PEEK_PLAIN_EXACT = new Set([
  "This file changed while dohc was reading it. Try again.",
  "dohc could not confirm this is the same file. Try again.",
]);
const TRANSIENT_PEEK_PLAIN_MESSAGE =
  /^The workspace engine is not running\.?$|^The workspace engine is unavailable\.?|\b(?:timed? ?out|timeout|overloaded|network(?: error| request failed| failure)?|fetch failed|failed to fetch|temporarily unavailable|ECONN\w*|ETIMEDOUT|EBUSY|EAGAIN)\b/i;

/**
 * The call got no answer, or none about what it asked, or the person turned it down themselves, so dohc
 * did not say no to it.
 */
export function isUnanswered(error: unknown): boolean {
  const { name, code, message, stopped } = parse(error);
  if (stopped !== undefined || UNANSWERED_NAMES.has(name)) return true;
  if (code !== undefined)
    return (
      UNANSWERED_CODES.has(code) ||
      (name === "PersistentRuntimeError" && /^(?:worker|queue)_/.test(code)) ||
      // An automation's own wait, as for the computer that runs it.
      (name === "Error" && /^(?:busy|engine|roster|held|moved)$/.test(code))
    );
  return (name === "Error" || name === "TypeError") && UNANSWERED_MESSAGE.test(message);
}

export function isTransientPeekReadError(error: unknown): boolean {
  const { name, code, message } = parse(error);
  const lead = message.split(": ")[0] ?? "";
  if (name === "EngineDaemonUnavailableError")
    return !FATAL_ENGINE_UNAVAILABLE.has(message) && !FATAL_ENGINE_UNAVAILABLE.has(lead);
  if (TRANSIENT_PEEK_NAMES.has(name)) return true;
  if (name === "DaemonRefusalError") {
    return (
      TRANSIENT_PEEK_DAEMON_MESSAGES.has(message) ||
      TRANSIENT_PEEK_DAEMON_MESSAGES.has(lead) ||
      (code !== undefined && TRANSIENT_PEEK_DAEMON_CODES.has(code))
    );
  }
  if (name === "Error") {
    if (code !== undefined) return TRANSIENT_PEEK_FS_CODES.has(code);
    if (TRANSIENT_PEEK_PLAIN_EXACT.has(message) || TRANSIENT_PEEK_PLAIN_EXACT.has(lead)) {
      return true;
    }
    return !PERMANENT_PEEK_MESSAGE.test(message) && TRANSIENT_PEEK_PLAIN_MESSAGE.test(message);
  }
  return false;
}
