import { SyncedDeletionRevivalError } from "../workspaces/syncedDeletionRefusal";
import { installWorkspaceDataKey, SECRET_KEY_RELATIVE_PATH } from "../workspaces/workspaceDataKey";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { atomicCreateFile } from "../atomicReplaceFile";
import { createTestScratch } from "../workspaces/testTemp";
import { ipcErrorMessage } from "../renderer/ipcError";
import { CollectionsRefusalError } from "../workspaces/collectionsHolder";
import {
  ReservedWorkspaceIdError,
  stateFolderRefusal,
  WorkspaceFolderRefusalError,
} from "@dohc/workspace-core";
import {
  RelayUnauthorizedError,
  RelayUnreachableError,
  SharedFileReadOnlyError,
  ShareUnavailableError,
} from "@dohc/workspace-contracts/relay";
import { readFileSync } from "node:fs";
import { PersistentRuntimeError } from "@dohc/app-backend-runtime/persistent";
import { DatasetReopenWaitError } from "@dohc/app-backend-runtime/supervisor";
import {
  DatasetHostError,
  resolveCompatibleDatasetRevision,
} from "@dohc/app-backend-runtime/dataset-host";
import { DaemonRefusalError, type DaemonErrorCode } from "@dohc/workspace-engine-client";
import { EngineWorkspaceFolderTimeoutError } from "@dohc/workspace-engine-client/daemon";
import { VersionedTextStoreError } from "@dohc/workspace-contracts/engine";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { CompilerProcessError } from "../workspaces/compilerProcessSupervisor";
import { WorkspaceManifestError } from "../workspaces/createWorkspaceFolder";
import {
  liveFolderBody,
  LiveDocumentMutationError,
  LiveFolderError,
  liveFolderTitle,
  LivePageOwnedError,
  MergeStoppedPartwayError,
  RestorePolicyRefusalError,
} from "../workspaces/workspaceEngineCapture";
import { EngineCaptureNotSettledError } from "../workspaces/workspaceEngineCaptureLiveStore";
import { sharedViewRefusal, sharedViewRefusalWords } from "../testing/sharedViewRefusal.fixture";
import type { WorkspacePolicyPath } from "./bridgeContract";
import {
  CollectionMoveUnfinishedError,
  collectionsRefusalError,
  ERROR_WORDS,
  GROUP_NAME_TAKEN_ERROR,
  isTransientPeekReadError,
  peekVersionMismatchError,
  HistoryStillPausedError,
  ipcWireError,
  isGroupNameTaken,
  isChatMentionPageChanged,
  isDatasetServerNotFound,
  datasetOwnerOnlyError,
  isDatasetOwnerOnly,
  markDatasetServerNotFound,
  isPrivacyDenied,
  isShareReadOnlyRefusal,
  isLiveFolderRefusal,
  isLivePageOwnedRefusal,
  isMergeStoppedPartway,
  livePageBody,
  livePagesBody,
  livePagesTitle,
  livePageTitle,
  namedList,
  isSharedLiveFileRefusal,
  SHARED_LIVE_RESTORE_BODY,
  sharedLiveRestoreDetail,
  isWorkspaceUpdatingError,
  isHistoryCatchingUp,
  liveEditingStoppedPaths,
  namingCollectionMove,
  needsNewerDohc,
  PRIVACY_DENIED_WORDS,
  isCollectionRulesReplaced,
  readCollectionReopenWait,
  readCollectionsRefusal,
  readError,
  refusalCode,
  shouldRecheckShareAccess,
  versionNameRefusal,
  VOLUME_SHARES_NEW_FILES_WORDS,
  waitedForCollectionMove,
  withErrorWords,
} from "./errorWords";

vi.mock("../atomicReplaceFile", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../atomicReplaceFile")>();
  return { ...actual, atomicCreateFile: vi.fn(actual.atomicCreateFile) };
});

it("explains the held-file live-open refusal after Electron serializes it", () => {
  const error = new Error(
    "Error invoking remote method 'desktop:engine-ydoc-open': DaemonRefusalError [CONFLICT]: capture-file-held: notes/held.md",
  );
  expect(readError(error).words).toBe(
    "dohc cannot open \"notes/held.md\" for live editing. dohc cannot read this file's Markdown. Common causes are nested lists in a synced workspace or deeply nested quotes. Your outside edit is still in the file on disk. Copy it first, then restore the file's earlier contents. If dohc still cannot read the file, add a newline at the end. For nested lists, make the edit in dohc after the file opens again.",
  );
});

// What the renderer receives when a main-process handler rejects: Electron
// sends `error.toString()` and prefixes the channel.
function acrossIpc(error: unknown, channel = "desktop:list-workspace-versions"): Error {
  return new Error(`Error invoking remote method '${channel}': ${String(ipcWireError(error))}`);
}

it("shows a refused shared-file read in plain words after an IPC rejection", async () => {
  const received = acrossIpc(await sharedViewRefusal(), "desktop:read-workspace-text");
  expect(readError(received).words, "IPC refusal uses only the shared-file message").toBe(
    sharedViewRefusalWords,
  );
  expect(refusalCode(received)).toBe("share-collision-record");
  expect(ipcErrorMessage(received, "Could not read the file.")).toBe(sharedViewRefusalWords);
});

it("keeps a server Collection's not found code across Electron, with the words other callers show", () => {
  const error = acrossIpc(
    markDatasetServerNotFound(new Error("That share isn't available anymore."), 404, {
      code: "not_found",
    }),
    "desktop:dataset",
  );
  expect(isDatasetServerNotFound(error)).toBe(true);
  expect(readError(error).words).toBe("That share isn't available anymore.");
  expect(
    isDatasetServerNotFound(
      acrossIpc(new Error("That share isn't available anymore."), "desktop:dataset"),
    ),
  ).toBe(false);
  expect(
    isDatasetServerNotFound(
      markDatasetServerNotFound(new Error("x"), 404, { code: "share_access_removed" }),
    ),
  ).toBe(false);
  expect(
    isDatasetServerNotFound(markDatasetServerNotFound(new Error("x"), 403, { code: "not_found" })),
  ).toBe(false);
});

it("keeps a shared view's owner-only refusal code across Electron, with its words", () => {
  const error = acrossIpc(datasetOwnerOnlyError(), "desktop:dataset");
  expect(isDatasetOwnerOnly(error)).toBe(true);
  expect(isDatasetServerNotFound(error)).toBe(false);
  expect(readError(error).words).toBe("Open the original workspace to manage this Collection.");
  expect(
    isDatasetOwnerOnly(
      acrossIpc(
        new Error("Open the original workspace to manage this Collection."),
        "desktop:dataset",
      ),
    ),
  ).toBe(false);
});

function refusal(code: DaemonErrorCode, message: string): DaemonRefusalError {
  return new DaemonRefusalError({ code, message, retry: "no" }, null);
}

it.each([
  [
    "held-change-shared-owner",
    "dohc cannot drop or restore held changes in shared notes yet. Open the note to continue editing.",
  ],
  [
    "held-change-stale",
    "The note or its file changed. Choose Drop again to review the waiting edits.",
  ],
  ["held-change-missing", "There is no held change to drop. Open the note again."],
  ["held-change-conflict", "The note has a conflict. Resolve it before using Drop."],
  ["held-change-undo-stale", "The note changed after Drop. Open History to find the waiting text."],
  [
    "workspace-folder-moved",
    "This workspace's folder moved while dohc had it open. Open the workspace again from where it is now.",
  ],
])("shows %s across Electron without offering a futile retry", (reason, words) => {
  const received = acrossIpc(refusal("INVALID_PARAMS", reason), "desktop:held-note-change");
  expect(readError(received)).toMatchObject({ words, canRetry: false });
  expect(ipcErrorMessage(received, "dohc could not read the held change.")).toContain(words);
});

it("asks for a newer dohc when the engine does not read a note's body format", () => {
  const received = acrossIpc(
    refusal("INVALID_PARAMS", "ydoc-note-uses-a-newer-body-format"),
    "desktop:resolve-workspace-version-conflict",
  );
  expect(readError(received)).toMatchObject({
    words: "It needs a newer version of dohc. Update dohc to open it.",
    canRetry: false,
  });
});

it.each([
  ["disk-full: need 4096 bytes, 512 available", "The disk is full. Free up space, then try again."],
  [
    "state-corrupt",
    "This workspace's data store is damaged. Open Notices and choose Rebuild to review recovery options.",
  ],
])("names the engine's %s refusal across Electron", (message, words) => {
  const received = acrossIpc(refusal("INTERNAL", message), "desktop:engine-ydoc-open");
  expect(readError(received).words).toBe(words);
  expect(ipcErrorMessage(received, "dohc could not save this note.")).toContain(words);
});

it("keeps the taken group name signal across IPC without matching its words", () => {
  const error = new Error("A group with that name already exists.");
  error.name = GROUP_NAME_TAKEN_ERROR;
  expect(isGroupNameTaken(error)).toBe(true);
  const received = acrossIpc(error, "desktop:create-chat-channel");
  expect(isGroupNameTaken(received)).toBe(true);
  expect(readError(received).words).toBe(error.message);
  error.message = "The name is taken.";
  expect(isGroupNameTaken(acrossIpc(error))).toBe(true);
  expect(isGroupNameTaken(new Error("A group with that name already exists."))).toBe(false);
  expect(isGroupNameTaken(acrossIpc(new Error("channel-exists")))).toBe(false);
});

it("keeps the synced deletion refusal words across Electron for History and conflict choices", () => {
  const received = acrossIpc(refusal("INVALID_PARAMS", "synced-deletion-revival-refused"));
  expect(readError(received).title).toBe(
    "dohc cannot bring back this file, because that could stop sync",
  );
  expect(ipcErrorMessage(received, "Could not restore this file.")).toContain(
    "Choose Keep this machine's copy, then copy its text from its History into a file with a new name.",
  );
  // The engine's refusal code is neither an instruction nor the Reason, so Copy details keeps it.
  expect(readError(received).cause).toContain("synced-deletion-revival-refused");
  expect(readError(acrossIpc(new SyncedDeletionRevivalError())).words).toBe(
    readError(received).words,
  );
});

it("uses History instructions for restore refusals without changing conflict instructions", () => {
  const restore = readError(new SyncedDeletionRevivalError("tasks/trip.txt", undefined, true));
  expect(restore.title).toBe("dohc cannot bring back trip.txt, because that could stop sync");
  expect(restore.words).toBe("Copy its text from its History into a file with a new name.");
  expect(restore.canRetry).toBe(false);
  expect(readError(new SyncedDeletionRevivalError("tasks/trip.txt")).words).toBe(
    "Choose Keep this machine's copy, then copy its text from its History into a file with a new name. When your other computer shows a conflict for trip.txt, keep the removal there.",
  );
});

// The engine's own list: every `ErrorCode` arm of `as_str`.
const engineCodes = [
  ...readFileSync(
    new URL("../../../../crates/dohc-engine-protocol/src/error.rs", import.meta.url),
    "utf8",
  ).matchAll(/ErrorCode::\w+ => "([A-Z_]+)"/g),
].map((match) => match[1]!);

describe("error words", () => {
  it.each([
    ["desktop:cloud-enable-sync", "dohc could not enable sync for this workspace."],
    ["desktop:cloud-join-workspace", "Couldn't join the workspace."],
  ])("keeps the key-install refusal unchanged across %s", async (channel, prefix) => {
    const root = await createTestScratch("dohc-key-ipc-words-");
    await mkdir(dirname(join(root, SECRET_KEY_RELATIVE_PATH)), { recursive: true });
    vi.mocked(atomicCreateFile).mockRejectedValueOnce(
      Object.assign(new Error("link failed"), { code: "ENOTSUP", syscall: "link" }),
    );
    const failure = await installWorkspaceDataKey(root, Buffer.alloc(32, 7)).catch(
      (error) => error,
    );
    const sentence =
      "This drive can't store the workspace's secret key safely. Move the workspace to an NTFS, APFS or ext4 drive, then try again.";
    const received = acrossIpc(failure, channel);
    expect(readError(received).words).toBe(sentence);
    expect(ipcErrorMessage(received, prefix)).toBe(sentence);
  });

  it.each([
    ["chat-mention-access-changed", "Chat access changed. Try again."],
    ["chat-mention-version-changed", "It changed while dohc was working on it. Try again."],
  ])("keeps the restartable chat page reason across IPC: %s", (reason, words) => {
    const received = acrossIpc(refusal("CONFLICT", reason!));
    expect(isChatMentionPageChanged(received)).toBe(true);
    expect(readError(received).words).toBe(words);
    expect(isChatMentionPageChanged(acrossIpc(new Error(reason)))).toBe(true);
  });

  it.each([
    refusal("CONFLICT", "A different conflict"),
    refusal("FORBIDDEN", "chat-mention-access-changed"),
    refusal("CONFLICT", "chat-mention-access-changed: extra"),
    new Error("Chat access changed. Try again."),
  ])("does not restart a chat page for %s", (error) => {
    expect(isChatMentionPageChanged(acrossIpc(error))).toBe(false);
  });

  it.each(["Each choice is one line of at most 200 characters.", "Each choice appears once."])(
    "keeps the engine poll sentence across IPC: %s",
    (sentence) => {
      const received = acrossIpc(refusal("INVALID_PARAMS", sentence));
      expect(readError(received)).toEqual({
        words: sentence,
        mapped: false,
        cause: `DaemonRefusalError [INVALID_PARAMS]: ${sentence}`,
      });
    },
  );

  it.each(["A new poll rule.", "A poll has at most twelve choices."])(
    "uses the caller's words for an unknown poll sentence: %s",
    (sentence) => {
      const received = acrossIpc(refusal("INVALID_PARAMS", sentence));
      expect(readError(received)).toEqual({
        words: null,
        mapped: false,
        cause: `DaemonRefusalError [INVALID_PARAMS]: ${sentence}`,
      });
      expect(withErrorWords("Could not send that message.", received)).toBe(
        "Could not send that message.",
      );
    },
  );

  it.each([
    new RelayUnauthorizedError(),
    new SharedFileReadOnlyError(),
    new ShareUnavailableError(),
    new RelayUnreachableError(),
    new DOMException("The request timed out.", "TimeoutError"),
    new TypeError("Failed to fetch"),
    new Error("Share request failed (403)"),
    new Error("This Collection does not have Edit access."),
    new Error("Your access to this share ended."),
    new Error("connect ECONNREFUSED 127.0.0.1:3000"),
  ])("rechecks share access for %s across IPC", (error) => {
    expect(shouldRecheckShareAccess(acrossIpc(error))).toBe(true);
  });

  it.each(["FORBIDDEN", "AUTH_FAILED", "SHARE_UNAVAILABLE", "SHARE_READ_ONLY"] as const)(
    "rechecks share access for engine %s across IPC",
    (code) => {
      expect(shouldRecheckShareAccess(acrossIpc(refusal(code, "The request was rejected.")))).toBe(
        true,
      );
    },
  );

  it.each([
    "The shared file session changed.",
    "The shared file session changed. Open the Collection again.",
    "The shared file session changed. Read the automations again.",
  ])("rechecks share access for %s across IPC", (message) => {
    expect(shouldRecheckShareAccess(acrossIpc(new Error(message)))).toBe(true);
  });

  it.each([
    new Error("tasks/Untitled.md already exists. Choose another record name."),
    new Error("network/Untitled.md already exists. Choose another record name."),
    new Error("This Collection does not have a current document schema."),
    new TypeError("Cannot read properties of undefined"),
    refusal("CONFLICT", "The record changed."),
  ])("does not recheck share access for %s", (error) => {
    expect(shouldRecheckShareAccess(acrossIpc(error))).toBe(false);
  });

  it.each([
    [new SharedFileReadOnlyError(), true],
    [refusal("SHARE_READ_ONLY", "The share is read-only."), true],
    [
      Object.assign(new Error("EPERM: operation not permitted, rename 'a' -> 'b'"), {
        code: "EPERM",
      }),
      false,
    ],
    [refusal("FORBIDDEN", "The request was rejected."), false],
  ] as const)("reads %s as a share's write refusal across IPC: %s", (error, refused) => {
    expect(isShareReadOnlyRefusal(acrossIpc(error, "desktop:write-workspace-text"))).toBe(refused);
  });

  it.each([
    [new VersionedTextStoreError("version-name-conflict", "version-name-conflict"), "taken"],
    [new VersionedTextStoreError("invalid-version-name", "invalid-version-name"), "invalid"],
    [new VersionedTextStoreError("version-not-found", "version-not-found"), null],
    [refusal("INVALID_PARAMS", "version-name-conflict"), null],
  ] as const)("reads %s as a refusal of a version's name across IPC: %s", (error, refused) => {
    expect(versionNameRefusal(acrossIpc(error, "desktop:create-workspace-version"))).toBe(refused);
  });

  it.each(["link", "shares", "notices", "workspaces", "personal-agents", "account", "direct"])(
    "keeps the reserved-ID refusal title and body across IPC for %s",
    (workspaceId) => {
      const error = new ReservedWorkspaceIdError(workspaceId);
      const expected = {
        title: "dohc can't open this folder",
        words: `This folder's workspace ID, ${workspaceId}, is reserved. Change workspaceId in .dohc/manifest.json, then open the folder again.`,
        mapped: false,
        cause: error.toString(),
        canRetry: false,
        refusal: "not-a-workspace",
      };
      expect(readError(error)).toEqual(expected);
      expect(readError(acrossIpc(error, "desktop:attach-workspace-folder"))).toEqual(expected);
    },
  );

  it("marks a folder that can never be a workspace across IPC", () => {
    const error = new WorkspaceFolderRefusalError(stateFolderRefusal("inside"));
    const expected = {
      words:
        "This folder is inside the folder that holds dohc's own settings, so it cannot be a workspace.",
      mapped: false,
      cause: error.toString(),
      canRetry: false,
      refusal: "not-a-workspace",
    };
    expect(readError(error)).toEqual(expected);
    expect(readError(acrossIpc(error, "desktop:open-workspace"))).toEqual(expected);
  });

  it("says why a folder's manifest stops it opening, and keeps the parser's reason for Copy", () => {
    const unreadable = new WorkspaceManifestError(
      "unreadable",
      "this folder has an invalid .dohc/manifest.json: manifest kind is invalid",
    );
    expect(readError(acrossIpc(unreadable, "desktop:attach-workspace-folder"))).toEqual({
      words: "dohc cannot read its .dohc/manifest.json. Fix the file, then try again.",
      mapped: true,
      cause:
        "WorkspaceManifestError [unreadable]: this folder has an invalid .dohc/manifest.json: manifest kind is invalid",
    });
    const newer = new WorkspaceManifestError(
      "newer-version",
      "this workspace was created by a newer version of dohc (manifest v2)",
    );
    // Main sends a failed launch open's cause as this one string.
    expect(withErrorWords("dohc could not open Trips.", String(ipcWireError(newer)))).toBe(
      "dohc could not open Trips. It needs a newer version of dohc. Update dohc to open it.",
    );
    expect(needsNewerDohc(String(ipcWireError(newer)))).toBe(true);
    expect(needsNewerDohc(acrossIpc(newer))).toBe(true);
    expect(needsNewerDohc(acrossIpc(unreadable))).toBe(false);
    expect(needsNewerDohc(new ReservedWorkspaceIdError("link"))).toBe(false);
  });

  it("names a macOS privacy refusal the engine sends, after the caller's sentence", () => {
    const engine = acrossIpc(refusal("INTERNAL", "privacy-denied"), "desktop:list-workspace-files");
    expect(readError(engine)).toEqual({
      words: PRIVACY_DENIED_WORDS,
      mapped: true,
      cause: "DaemonRefusalError [INTERNAL]: privacy-denied",
    });
    expect(isPrivacyDenied(engine)).toBe(true);
    expect(withErrorWords("Could not refresh workspace files.", engine)).toBe(
      `Could not refresh workspace files. ${PRIVACY_DENIED_WORDS}`,
    );
    expect(PRIVACY_DENIED_WORDS).toBe(
      "macOS blocked dohc from this folder. Allow dohc in System Settings › Privacy & Security › Files & Folders.",
    );
  });

  it("says a workspace's folder did not answer, after the caller's sentence, without the folder's path", () => {
    const stuck = acrossIpc(new EngineWorkspaceFolderTimeoutError("workspace-1", 2_000));
    expect(withErrorWords("dohc could not open this workspace.", stuck)).toBe(
      "dohc could not open this workspace. dohc could not reach this workspace's folder.",
    );
  });

  it("says why dohc can't keep a file private on a volume that shares new files, after the caller's sentence", () => {
    const engine = acrossIpc(
      refusal("INTERNAL", "volume-shares-new-files"),
      "desktop:write-workspace-file",
    );
    expect(readError(engine)).toEqual({
      words: VOLUME_SHARES_NEW_FILES_WORDS,
      mapped: true,
      cause: "DaemonRefusalError [INTERNAL]: volume-shares-new-files",
    });
    expect(withErrorWords("Couldn't save .env.", engine)).toBe(
      "Couldn't save .env. The disk this workspace is on adds sharing permissions to new files, so dohc cannot keep this file private. Move the workspace to a disk on this Mac.",
    );
  });

  const LINK = "Put what it links to in its place, then try again.";
  const OTHER_OWNER = "Make it yours again, then try again.";
  const OTHER_OWNER_FOLDER = "Make it and everything in it yours again, then try again.";
  const MOVE_ASIDE = "Rename or move it, then try again.";
  const NOT_CHANGEABLE =
    "Give your account full control of this folder and everything in it, then try again.";
  const ITEM_OTHER_OWNER = "Ask an administrator to make it yours, then try again.";
  const ITEM_NOT_CHANGEABLE =
    "Ask an administrator to give your account full control of it, then try again.";
  it.each([
    [
      "link .dohc",
      `This workspace's .dohc is a link, so dohc cannot keep its History private. ${LINK}`,
    ],
    [
      "link .dohc/engine/engine.db-journal",
      `This workspace's .dohc/engine/engine.db-journal is a link, so dohc cannot keep its History private. ${LINK}`,
    ],
    [
      "not-folder .dohc/engine",
      `This workspace's .dohc/engine is not a folder, so dohc cannot keep its History private. ${MOVE_ASIDE}`,
    ],
    [
      "not-file .dohc/engine/engine.db-wal",
      `This workspace's .dohc/engine/engine.db-wal is not a file, so dohc cannot keep its History private. ${MOVE_ASIDE}`,
    ],
    [
      "other-owner .dohc",
      `This workspace's .dohc belongs to another user, so dohc cannot keep its History private. ${OTHER_OWNER_FOLDER}`,
    ],
    [
      "other-owner .dohc/engine",
      `This workspace's .dohc/engine belongs to another user, so dohc cannot keep its History private. ${OTHER_OWNER_FOLDER}`,
    ],
    [
      "other-owner .dohc/engine/engine.db",
      `This workspace's .dohc/engine/engine.db belongs to another user, so dohc cannot keep its History private. ${OTHER_OWNER}`,
    ],
    [
      "unchecked-volume .dohc/engine",
      "This workspace's .dohc/engine is on a disk dohc cannot check, so dohc cannot keep its History private. Move the workspace to a disk formatted as APFS, then try again.",
    ],
    [
      "unchecked-system .dohc/engine",
      "This workspace's .dohc/engine is on a system where dohc cannot check it, so dohc cannot keep its History private. Run dohc where it can read its own /proc/self/fd, then try again.",
    ],
    [
      "link .dohc/engine/engine.db-shm",
      `This workspace's .dohc/engine/engine.db-shm is a link, so dohc cannot keep its History private. ${LINK}`,
    ],
    [
      "link .dohc/local",
      `This workspace's .dohc/local is a link, so dohc cannot keep this computer's own data private. ${LINK}`,
    ],
    [
      "not-folder .dohc/local",
      `This workspace's .dohc/local is not a folder, so dohc cannot keep this computer's own data private. ${MOVE_ASIDE}`,
    ],
    [
      "other-owner .dohc/local",
      `This workspace's .dohc/local belongs to another user, so dohc cannot keep this computer's own data private. ${OTHER_OWNER_FOLDER}`,
    ],
    [
      "not-changeable .dohc",
      `This workspace's .dohc has permissions dohc cannot use, so dohc cannot keep its History private. ${NOT_CHANGEABLE}`,
    ],
    [
      "not-changeable .dohc/local",
      `This workspace's .dohc/local has permissions dohc cannot use, so dohc cannot keep this computer's own data private. ${NOT_CHANGEABLE}`,
    ],
    [
      "not-changeable .dohc/engine",
      `This workspace's .dohc/engine has permissions dohc cannot use, so dohc cannot keep its History private. ${NOT_CHANGEABLE}`,
    ],
    [
      "other-owner .dohc/engine/ROOT_BINDING",
      `This workspace's .dohc/engine/ROOT_BINDING belongs to another user, so dohc cannot keep its History private. ${ITEM_OTHER_OWNER}`,
    ],
    [
      "other-owner .dohc/engine/displaced/worker-0",
      `This workspace's .dohc/engine/displaced/worker-0 belongs to another user, so dohc cannot keep its History private. ${ITEM_OTHER_OWNER}`,
    ],
    [
      "not-changeable .dohc/engine/secret.key",
      `This workspace's .dohc/engine/secret.key has permissions dohc cannot use, so dohc cannot keep its History private. ${ITEM_NOT_CHANGEABLE}`,
    ],
    [
      "not-changeable .dohc/engine/engine.db",
      `This workspace's .dohc/engine/engine.db has permissions dohc cannot use, so dohc cannot keep its History private. ${ITEM_NOT_CHANGEABLE}`,
    ],
    [
      "not-changeable .dohc/engine/displaced/worker-0/6a6f62.0",
      `This workspace's .dohc/engine/displaced/worker-0/6a6f62.0 has permissions dohc cannot use, so dohc cannot keep its History private. ${ITEM_NOT_CHANGEABLE}`,
    ],
    [
      "other-owner .dohc/local/ui-state.json",
      `This workspace's .dohc/local/ui-state.json belongs to another user, so dohc cannot keep this computer's own data private. ${ITEM_OTHER_OWNER}`,
    ],
    [
      "other-owner .dohc/engine/Café notes/año 2026.txt",
      `This workspace's .dohc/engine/Café notes/año 2026.txt belongs to another user, so dohc cannot keep its History private. ${ITEM_OTHER_OWNER}`,
    ],
    [
      "not-changeable .dohc/engine/copy [1] of 日誌.db",
      `This workspace's .dohc/engine/copy [1] of 日誌.db has permissions dohc cannot use, so dohc cannot keep its History private. ${ITEM_NOT_CHANGEABLE}`,
    ],
  ])(
    "names what keeps a workspace's History from being private, where, and the fix that keeps it: %s",
    (detail, words) => {
      const message = `engine-folder-not-private: ${detail}`;
      expect(readError(acrossIpc(refusal("INTERNAL", message), "desktop:open-workspace"))).toEqual({
        words,
        mapped: true,
        cause: `DaemonRefusalError [INTERNAL]: ${message}`,
      });
      for (const sentence of words.split(/(?<=\.) /)) {
        expect(sentence.split(" ").length, sentence).toBeLessThanOrEqual(20);
      }
    },
  );

  it("leaves a refusal of the engine's folder it has no words for to the caller", () => {
    for (const detail of [
      "constructor .dohc",
      "link /Users/me",
      "link .dohc/trash",
      "other-owner .dohc/trash/x",
      "other-owner .dohc/engineering/x",
      "other-owner .dohc/localx/x",
      "other-owner .dohc/engine/",
      "other-owner .dohc/engine//engine.db",
      "other-owner .dohc/engine/..",
      "other-owner .dohc/engine/../../notes.md",
      "other-owner .dohc/engine/./engine.db",
      "other-owner .dohc/engine/..\\..\\notes.md",
      "other-owner C:/Users/me/.dohc/engine/engine.db",
      "other-owner /.dohc/engine/engine.db",
      "link ../.dohc",
    ]) {
      expect(
        readError(acrossIpc(refusal("INTERNAL", `engine-folder-not-private: ${detail}`))).words,
      ).toBeNull();
    }
  });

  it("keeps an EPERM main did not name a privacy refusal as a permission problem", () => {
    const eperm = acrossIpc(
      Object.assign(new Error("EPERM: operation not permitted, rename 'a' -> 'b'"), {
        code: "EPERM",
      }),
    );
    expect(isPrivacyDenied(eperm)).toBe(false);
    expect(readError(eperm).words).toBe(
      "dohc does not have permission to use this file or folder.",
    );
  });

  it("has words, or the caller's words by decision, for every code the engine refuses with", () => {
    expect(engineCodes.length).toBeGreaterThan(30);
    const refusals = ERROR_WORDS.DaemonRefusalError!;
    expect(engineCodes.filter((code) => !Object.hasOwn(refusals, code))).toEqual([]);
  });

  it("writes every entry the way the interface skill asks", () => {
    const words = Object.values(ERROR_WORDS)
      .flatMap((entry) => Object.values(entry))
      .filter((value): value is string => value !== null);
    for (const text of new Set(words)) {
      expect(text, text).toMatch(/^(?:[A-Z]|dohc )[^]*\.$/);
      for (const sentence of text.split(/(?<=\.) /)) {
        expect(sentence.split(" ").length, sentence).toBeLessThanOrEqual(20);
      }
      expect(text, text).not.toMatch(/[A-Z]{2,}_[A-Z]|Error\b|[a-z]+_[a-z]+/);
      expect(text, text).not.toMatch(/dataset|journal/i);
    }
  });

  it("turns a-01's refusal into words and keeps the refusal for Copy", () => {
    const received = acrossIpc(refusal("OVERLOADED", "Workspace is still updating. Try again."));
    expect(received.message).toBe(
      "Error invoking remote method 'desktop:list-workspace-versions': DaemonRefusalError [OVERLOADED]: Workspace is still updating. Try again.",
    );
    expect(readError(received)).toEqual({
      words: "dohc is still reading this workspace's files. Try again when it finishes.",
      mapped: true,
      cause: "DaemonRefusalError [OVERLOADED]: Workspace is still updating. Try again.",
    });
    expect(isWorkspaceUpdatingError(received)).toBe(true);
    expect(isWorkspaceUpdatingError(acrossIpc(refusal("OVERLOADED", "engine-store-busy")))).toBe(
      false,
    );
    expect(
      isWorkspaceUpdatingError(acrossIpc(new Error("Workspace is still updating. Try again."))),
    ).toBe(false);
  });

  it("says a file is not read yet without promising that the workspace will finish", () => {
    const received = acrossIpc(
      refusal(
        "OVERLOADED",
        "dohc has not read this file yet. Open it again once dohc has read it.",
      ),
    );
    expect(readError(received)).toEqual({
      words: "dohc has not read this file yet. Try again when it has.",
      mapped: true,
      cause:
        "DaemonRefusalError [OVERLOADED]: dohc has not read this file yet. Open it again once dohc has read it.",
    });
    expect(isWorkspaceUpdatingError(received)).toBe(false);
  });

  it("knows a shared live file's restore refusal across IPC, and keeps its words", () => {
    const refused = new LiveDocumentMutationError(
      "dohc could not restore notes/plan.md. This action is unavailable for shared live files. Continue editing at the current location.",
    );
    const received = acrossIpc(refused, "desktop:restore-engine-moment-file");
    expect(isSharedLiveFileRefusal(received)).toBe(true);
    expect(readError(received).words).toBe(refused.message);
    expect(
      isSharedLiveFileRefusal(
        acrossIpc(new Error(refused.message), "desktop:restore-engine-moment-file"),
      ),
    ).toBe(false);
    expect(
      isSharedLiveFileRefusal(acrossIpc(refusal("INVALID_PARAMS", "live-document-binding-active"))),
    ).toBe(false);
  });

  it("knows a merge that stopped partway across IPC, and keeps the failure for Copy details", () => {
    const received = acrossIpc(
      new MergeStoppedPartwayError(new Error("disk full")),
      "desktop:merge-workspace-version",
    );
    expect(isMergeStoppedPartway(received)).toBe(true);
    expect(readError(received)).toEqual({ words: null, mapped: false, cause: "Error: disk full" });
    expect(
      isMergeStoppedPartway(acrossIpc(new Error("disk full"), "desktop:merge-workspace-version")),
    ).toBe(false);
  });

  it("keeps a shared live file's restore words within 500 characters, with what to do", () => {
    expect(sharedLiveRestoreDetail("notes/plan.md").split("\n")).toEqual([
      'dohc cannot restore "notes/plan.md" because it has been shared live',
      SHARED_LIVE_RESTORE_BODY,
    ]);
    const detail = sharedLiveRestoreDetail(`${`${"a".repeat(199)}/`.repeat(10)}a.md`);
    expect(detail).toHaveLength(500);
    expect(detail.split("\n")).toEqual([
      expect.stringMatching(
        /^dohc cannot restore "…[a/]+\/a\.md" because it has been shared live$/,
      ),
      SHARED_LIVE_RESTORE_BODY,
    ]);
  });

  it("reads a refused folder move across IPC as its title and body", () => {
    const title = liveFolderTitle("notes/box", "move");
    const received = acrossIpc(
      new LiveFolderError([title, liveFolderBody("move")].join(String.fromCharCode(10))),
      "desktop:move-workspace-path",
    );
    expect(isLiveFolderRefusal(received)).toBe(true);
    expect(readError(received)).toMatchObject({
      title: `dohc cannot move "notes/box" while a page in it has live editing on`,
      words: liveFolderBody("move"),
    });
    expect(isSharedLiveFileRefusal(received)).toBe(false);
  });

  it("reads a refused page move across IPC as its title and body, with a word for each action", () => {
    const received = acrossIpc(
      new LivePageOwnedError(
        [livePageTitle("docs/a.md", "move"), livePageBody("move")].join(String.fromCharCode(10)),
      ),
      "desktop:move-workspace-path",
    );
    expect(isLivePageOwnedRefusal(received)).toBe(true);
    expect(readError(received)).toMatchObject({
      title: `dohc cannot move "docs/a.md" while it has live editing on`,
      words: "In Live documents, stop live editing for this page, then move it again.",
      cause: null,
    });
    expect(isLiveFolderRefusal(received)).toBe(false);
    expect(isSharedLiveFileRefusal(received)).toBe(false);
    expect([livePageTitle("docs/a.md", "rename"), livePageBody("rename")]).toEqual([
      `dohc cannot rename "docs/a.md" while it has live editing on`,
      "In Live documents, stop live editing for this page, then rename it again.",
    ]);
    expect([livePagesTitle(["a.md", "b.md"], "delete"), livePagesBody("delete")]).toEqual([
      `dohc cannot delete "a.md" and "b.md" while they have live editing on`,
      "In Live documents, stop live editing for these pages, then delete them again.",
    ]);
    expect(namedList(["a", "b", "c"])).toBe(`"a", "b" and "c"`);
    expect(namedList(["a", "b", "c", "d", "e"])).toBe(`"a", "b", "c" and 2 more`);
    expect([livePageTitle("docs/a.md", "replace"), livePageBody("replace")]).toEqual([
      `dohc cannot replace "docs/a.md" while it has live editing on`,
      "In Live documents, stop live editing for this page, then try again.",
    ]);
    const archive = acrossIpc(
      new LivePageOwnedError(
        [livePageTitle("Bookmarks/Chats/a.md", "archive"), livePageBody("archive")].join(
          String.fromCharCode(10),
        ),
      ),
      "desktop:archive-chat-bookmark",
    );
    expect(readError(archive)).toMatchObject({
      title: `dohc cannot archive "Bookmarks/Chats/a.md" while it has live editing on`,
      words: "In Live documents, stop live editing for this page, then archive it again.",
    });
    expect(isLivePageOwnedRefusal(acrossIpc(refusal("INVALID_PARAMS", "live-page-owned")))).toBe(
      false,
    );
  });

  it("explains an open editing session across IPC and keeps its refusal for Copy", () => {
    const received = acrossIpc(
      refusal("INVALID_PARAMS", "ydoc-session-busy"),
      "desktop:restore-engine-moment-file",
    );
    expect(received.message).toBe(
      "Error invoking remote method 'desktop:restore-engine-moment-file': DaemonRefusalError [INVALID_PARAMS]: ydoc-session-busy",
    );
    const words = "This file is open for editing. Close its tabs, then try again.";
    expect(readError(received)).toEqual({
      words,
      mapped: true,
      cause: "DaemonRefusalError [INVALID_PARAMS]: ydoc-session-busy",
    });
    for (const sentence of [
      "dohc could not restore kyoto.md.",
      "dohc could not undo the restore of kyoto.md.",
    ]) {
      expect(withErrorWords(sentence, received)).toBe(`${sentence} ${words}`);
      expect(ipcErrorMessage(received, sentence)).toBe(`${sentence} ${words}`);
    }
  });

  it("leaves the caller's words for a refusal that names nothing a person can act on", () => {
    expect(readError(acrossIpc(refusal("INVALID_PARAMS", "invalid-input")))).toEqual({
      words: null,
      mapped: false,
      cause: "DaemonRefusalError [INVALID_PARAMS]: invalid-input",
    });
    expect(
      readError(acrossIpc(refusal("SHARE_READ_ONLY", "workspace operation failed"))).words,
    ).toBe("This share is read-only.");
  });

  it.each([
    ["INVALID_PARAMS", "baseline-schema-version-missing"],
    ["INVALID_PARAMS", "malformed-update"],
    ["INVALID_PARAMS", "content-kind-mismatch"],
    ["INTERNAL", "corrupt-lineage"],
    ["INTERNAL", "markdown-reader-unavailable"],
    ["LIMIT_EXCEEDED", "configured-byte-budget-exceeded"],
  ] as const)("keeps the %s code word %s out of the words", (code, word) => {
    const received = acrossIpc(refusal(code, word));
    expect(readError(received)).toEqual({
      words: null,
      mapped: false,
      cause: `DaemonRefusalError [${code}]: ${word}`,
    });
    const sentence = "dohc could not save notes/plan.md.";
    expect(withErrorWords(sentence, received)).toBe(sentence);
  });

  it("names https when the engine refuses a server address", () => {
    expect(
      readError(acrossIpc(refusal("RELAY_HTTPS_REQUIRED", "workspace operation failed"))).words,
    ).toBe(
      "Your server's address does not use HTTPS. Disconnect, then connect your server again with its HTTPS address.",
    );
  });

  it("reads the app compiler and the Collection worker by their codes", () => {
    const timeout = Object.assign(new CompilerProcessError("timeout", "Compiler timed out."), {
      details: "Supervisor-only details",
    });
    expect(String(ipcWireError(timeout))).not.toContain(timeout.details);
    expect(readError(acrossIpc(new CompilerProcessError("exit", "Compiler exited (1).")))).toEqual({
      words: "The app's code did not build.",
      mapped: true,
      cause: "CompilerProcessError [exit]: Compiler exited (1).",
    });
    const worker = new PersistentRuntimeError(
      "worker_deadline",
      "The dataset worker exceeded its deadline. Reopen it from the journal.",
    );
    expect(readError(acrossIpc(worker, "desktop:dataset")).words).toBe(
      "It took too long to finish. Try again.",
    );
    expect(
      readError(
        acrossIpc(new PersistentRuntimeError("worker_stalled", "The dataset worker stopped.")),
      ).words,
    ).toBeNull();
  });

  it("keeps a sentence written for a person and drops only what is not", () => {
    expect(readError(acrossIpc(new Error("Sync this workspace before sharing.")))).toEqual({
      words: "Sync this workspace before sharing.",
      mapped: false,
      cause: null,
    });
    const named = Object.assign(new Error("dohc could not open notes.md. It is being moved."), {
      name: "YDocRemovalInProgressError",
    });
    expect(readError(acrossIpc(named))).toEqual({
      words: "dohc could not open notes.md. It is being moved.",
      mapped: false,
      cause: "YDocRemovalInProgressError: dohc could not open notes.md. It is being moved.",
    });
    for (const raw of ["invalid-input", "EPIPE", "EPIPE: broken pipe, write"]) {
      expect(readError(acrossIpc(new Error(raw))).words, raw).toBeNull();
    }
    expect(
      readError(acrossIpc(new Error("ENOENT: no such file or directory, open 'a.md'"))).words,
    ).toBe("The file or folder is not there anymore.");
    const denied = Object.assign(new Error("EACCES: permission denied, open 'a.md'"), {
      code: "EACCES",
    });
    expect(readError(acrossIpc(denied))).toEqual({
      words: "dohc does not have permission to use this file or folder.",
      mapped: true,
      cause: "Error [EACCES]: EACCES: permission denied, open 'a.md'",
    });
    expect(readError(new TypeError("Cannot read properties of undefined"))).toEqual({
      words: null,
      mapped: false,
      cause: "TypeError: Cannot read properties of undefined",
    });
    expect(readError({})).toEqual({ words: null, mapped: false, cause: null });
  });

  it("keeps data and a stack for Copy, after the caller's sentence alone", () => {
    const invalid = z.uuid().safeParse("not-an-id").error!;
    const sentence = "dohc could not read this Collection's automations.";
    expect(readError(acrossIpc(invalid, "desktop:dataset"))).toEqual({
      words: null,
      mapped: false,
      cause: invalid.message,
    });
    expect(withErrorWords(sentence, acrossIpc(invalid, "desktop:dataset"))).toBe(sentence);
    for (const dump of ['{"error":"bad"}', "Sync failed.\n    at run (main.js:1:1)"]) {
      expect(readError(acrossIpc(new Error(dump))), dump).toEqual({
        words: null,
        mapped: false,
        cause: dump,
      });
    }
    const pressed = "[Send] changed after it was pressed. Press it again.";
    expect(readError(acrossIpc(new Error(pressed))).words).toBe(pressed);
    const held = `dohc did not record the outside edit to "notes/${"a".repeat(500)}.md". Restore the file, then try again.`;
    expect(readError(held).words).toBe(held);
  });

  it("shows a plain Collection reply as written, names and instructions included", () => {
    for (const message of [
      "The Collection changed after this preview. Preview the change again.",
      "The Collection's rules changed. Reload the Collection. Then try again.",
      "Journal.md changed on disk. Open it again.",
      "Dataset uses custom rules in Edit. Update ops/dataset/operations.ts, then choose Review source change.",
      ...[
        "Materialization",
        "Checkpoint",
        "Materialization is truncated.: Status",
        "Dataset operation",
      ].map(
        (field) =>
          `${field} uses custom rules in Edit. Update Dataset host/operations.ts, then choose Review source change.`,
      ),
    ]) {
      expect(readError(acrossIpc(new Error(message), "desktop:dataset")), message).toEqual({
        words: message,
        mapped: false,
        cause: null,
      });
    }
    expect(
      withErrorWords(
        "dohc could not prepare this review.",
        acrossIpc(
          new Error("The Collection changed after this preview. Preview the change again."),
          "desktop:dataset",
        ),
      ),
    ).toBe(
      "dohc could not prepare this review. The Collection changed after this preview. Preview the change again.",
    );
  });

  it("carries a refusal to use the Collections here across IPC, with its kind, its words and the computer that keeps them", () => {
    const elsewhere = new CollectionsRefusalError({
      kind: "elsewhere",
      computer: { installId: "install-laptop", label: "Laptop" },
      sameName: false,
    });
    expect(String(ipcWireError(elsewhere))).toBe(
      `CollectionsRefusalError [collections-elsewhere] [computer=Laptop]: ${elsewhere.message}`,
    );
    expect(readCollectionsRefusal(acrossIpc(elsewhere, "desktop:dataset"))).toEqual({
      kind: "elsewhere",
      words: elsewhere.message,
      computer: "Laptop",
    });
    const studio = new CollectionsRefusalError({
      kind: "elsewhere",
      computer: { installId: "install-studio", label: "Sam's Studio [2]" },
      sameName: false,
    });
    expect(readCollectionsRefusal(acrossIpc(studio, "desktop:dataset"))).toEqual({
      kind: "elsewhere",
      words: studio.message,
      computer: "Sam's Studio [2]",
    });
    for (const wire of ["", " [computer=%ZZ]"]) {
      expect(
        readCollectionsRefusal(
          `Error invoking remote method 'desktop:dataset': CollectionsRefusalError [collections-elsewhere]${wire}: ${elsewhere.message}`,
        ),
      ).toEqual({ kind: "elsewhere", words: elsewhere.message, computer: null });
    }
    const unclaimed = {
      kind: "unclaimed",
      words: new CollectionsRefusalError({ kind: "unclaimed" }).message,
    } as const;
    expect(
      readCollectionsRefusal(
        acrossIpc(new CollectionsRefusalError({ kind: "unclaimed" }), "desktop:dataset"),
      ),
    ).toEqual(unclaimed);
    for (const [returned, thrown] of [
      [unclaimed, new CollectionsRefusalError({ kind: "unclaimed" })],
      [
        { kind: "joined", words: new CollectionsRefusalError({ kind: "joined" }).message },
        new CollectionsRefusalError({ kind: "joined" }),
      ],
      [{ kind: "elsewhere", words: elsewhere.message, computer: "Laptop" }, elsewhere],
    ] as const) {
      expect(readError(collectionsRefusalError(returned))).toEqual(
        readError(acrossIpc(thrown, "desktop:dataset")),
      );
      expect(readCollectionsRefusal(collectionsRefusalError(returned))).toEqual(returned);
    }
    expect(
      withErrorWords("Could not read Collections.", acrossIpc(elsewhere, "desktop:dataset")),
    ).toBe(`Could not read Collections. ${elsewhere.message}`);
    expect(
      readCollectionsRefusal(acrossIpc(new Error(elsewhere.message), "desktop:dataset")),
    ).toBeNull();
    expect(
      readCollectionsRefusal(
        acrossIpc(
          Object.assign(new Error("x"), {
            name: "CollectionsRefusalError",
            code: "collections-other",
          }),
        ),
      ),
    ).toBeNull();
  });

  it("carries a Collection's reopen wait across IPC as a number beside its code", () => {
    for (const [retryAfterMs, words] of [
      [1, "1 second"],
      [4_200, "5 seconds"],
      [60_000, "1 minute"],
    ] as const) {
      const wait = new DatasetReopenWaitError(retryAfterMs);
      expect(String(ipcWireError(wait))).toBe(
        `DatasetReopenWaitError [dataset_reopen_wait] [retryAfterMs=${retryAfterMs}]: ${wait.message}`,
      );
      expect(readCollectionReopenWait(acrossIpc(wait, "desktop:dataset"))).toEqual({
        words: `This Collection is waiting to reopen. Try again in ${words}.`,
        waitMs: retryAfterMs,
      });
      expect(readCollectionReopenWait(wait)).toEqual({ words: wait.message, waitMs: retryAfterMs });
    }
    const stopped = Object.assign(new PersistentRuntimeError("worker_stopped", "stopped"), {
      retryAfterMs: 5000,
    });
    expect(String(ipcWireError(stopped))).toBe(
      "PersistentRuntimeError [worker_stopped] [retryAfterMs=5000]: stopped",
    );
    expect(readError(acrossIpc(stopped, "desktop:dataset")).words).toBe(
      readError(
        acrossIpc(new PersistentRuntimeError("worker_stopped", "stopped"), "desktop:dataset"),
      ).words,
    );
    expect(readCollectionReopenWait(acrossIpc(stopped, "desktop:dataset"))).toBeNull();
    expect(
      readCollectionReopenWait(
        new Error("This Collection is waiting to reopen. Try again in 5 seconds."),
      ),
    ).toBeNull();
  });

  it("tells a request the Collection's host refused for replaced rules from its other conflicts, across IPC", () => {
    const none = {
      prepare: () => ({ get: () => undefined, all: () => [] }),
    } as unknown as Parameters<typeof resolveCompatibleDatasetRevision>[0];
    const approved = { revision: 2, revisionSha256: "b".repeat(64) } as Parameters<
      typeof resolveCompatibleDatasetRevision
    >[3];
    let replaced: unknown;
    try {
      resolveCompatibleDatasetRevision(
        none,
        { workspaceId: "workspace", datasetId: "dataset" },
        { revision: 1, revisionSha256: "a".repeat(64) },
        approved,
      );
    } catch (error) {
      replaced = error;
    }
    expect(replaced).toBeInstanceOf(DatasetHostError);
    expect(isCollectionRulesReplaced(acrossIpc(replaced, "desktop:dataset"))).toBe(true);
    expect(
      isCollectionRulesReplaced(
        acrossIpc(
          new DatasetHostError(
            "conflict",
            "This Collection is archived. Its owner can restore it.",
          ),
          "desktop:dataset",
        ),
      ),
    ).toBe(false);
    expect(
      isCollectionRulesReplaced(
        new Error("The Collection's rules changed. Its owner must approve this access again."),
      ),
    ).toBe(false);
  });

  it("tells a person what to do for each way the engine can be unavailable", () => {
    const unavailable = (message: string) =>
      readError(
        acrossIpc(Object.assign(new Error(message), { name: "EngineDaemonUnavailableError" })),
      ).words;
    expect(unavailable("Rust engine daemon is not available.")).toBe("Try again in a moment.");
    expect(unavailable("Rust engine workspace.open timed out after 30000ms.")).toBe(
      "Try again in a moment.",
    );
    expect(unavailable("Rust engine exited during its startup handshake.")).toBe(
      "Try again in a moment.",
    );
    expect(unavailable("Rust engine lifecycle is already stopping.")).toBeNull();
    expect(unavailable("Rust engine binary not found: C:\\dohc\\dohc-workspace-engine.exe")).toBe(
      "This copy of dohc is missing a file it needs. Reinstall dohc.",
    );
    expect(
      unavailable("Electron resources path is unavailable for the packaged Rust engine."),
    ).toBe("This copy of dohc is missing a file it needs. Reinstall dohc.");
  });

  it("names the rules file a refused restore could not read, and keeps the parser's text for Copy only", () => {
    const parser = "visibility.toml: TOML parse error at line 3, column 9";
    const refused = (unreadable: WorkspacePolicyPath[]) =>
      acrossIpc(
        new RestorePolicyRefusalError({ reason: "policy-unreadable", unreadable, detail: parser }),
        "desktop:restore-engine-moment-file",
      );
    expect(readError(refused([".dohc/visibility.toml"]))).toEqual({
      words: "dohc cannot read .dohc/visibility.toml. Fix the file, then try again.",
      mapped: true,
      cause: `RestorePolicyRefusalError [policy-unreadable]: .dohc/visibility.toml: ${parser}`,
    });
    expect(
      withErrorWords("dohc could not restore notes/plan.md.", refused([".dohc/visibility.toml"])),
    ).toBe(
      "dohc could not restore notes/plan.md. dohc cannot read .dohc/visibility.toml. Fix the file, then try again.",
    );
    expect(readError(refused([".dohc/files.toml"])).words).toBe(
      "dohc cannot read .dohc/files.toml. Fix the file, then try again.",
    );
    expect(readError(refused([".dohc/files.toml", ".dohc/visibility.toml"])).words).toBe(
      "dohc cannot read .dohc/files.toml and .dohc/visibility.toml. Fix the files, then try again.",
    );
    expect(readError(refused([".dohc"])).words).toBe(
      "dohc cannot read this workspace's .dohc folder. Fix the folder, then try again.",
    );
    // Main reads the class itself for Stop and restore's review rows.
    expect(readError(new RestorePolicyRefusalError({ reason: "path-not-admitted" })).words).toBe(
      "History no longer tracks this file. Track it in .dohc/files.toml, then try again.",
    );
  });

  it("puts the caller's sentence before the words the map adds", () => {
    const stopped = acrossIpc(
      new PersistentRuntimeError("worker_stopped", "The dataset worker stopped."),
    );
    expect(withErrorWords("Could not open this Collection.", stopped)).toBe(
      "Could not open this Collection. It stopped before it finished. Try again.",
    );
    expect(
      withErrorWords(
        "Could not open this Collection.",
        acrossIpc(refusal("INTERNAL", "workspace operation failed")),
      ),
    ).toBe("Could not open this Collection.");
    expect(
      withErrorWords(
        "Could not share.",
        acrossIpc(new Error("Sync this workspace before sharing.")),
      ),
    ).toBe("Could not share. Sync this workspace before sharing.");
  });
});

it("reads every page whose live editing stopped from Try again on History, whole, and from nothing else", () => {
  const across = (error: Error) => acrossIpc(error, "desktop:retry-history-capture");
  const one = ["notes/Q&A: plan [draft].md"];
  const several = ["notes/a, b.md", 'notes/12:30 "call" ].md', "notes/trailing space .md "];
  for (const paths of [one, several]) {
    const stopped = new HistoryStillPausedError(paths);
    expect(liveEditingStoppedPaths(stopped)).toEqual(paths);
    expect(liveEditingStoppedPaths(across(stopped))).toEqual(paths);
    expect(liveEditingStoppedPaths(across(new Error(stopped.message)))).toEqual([]);
  }
  expect(liveEditingStoppedPaths(across(new HistoryStillPausedError([])))).toEqual([]);
  const wire = (text: string) =>
    new Error(`Error invoking remote method 'desktop:retry-history-capture': ${text}`);
  const lead = "History is still paused. Live editing stopped on ";
  for (const text of [
    `HistoryStillPausedError [live-editing-stopped]: ${lead}notes/plan.md`,
    `HistoryStillPausedError [live-editing-stopped]: ${lead}[]`,
    `HistoryStillPausedError [live-editing-stopped]: ${lead}["notes/plan.md", 3]`,
    `HistoryStillPausedError [live-editing-stopped]: ${lead}[""]`,
    `HistoryStillPausedError [live-editing-stopped]: ${lead}{"0":"notes/plan.md"}`,
    `HistoryStillPausedError: ${lead}["notes/plan.md"]`,
    `HistoryStillPausedError [OVERLOADED]: ${lead}["notes/plan.md"]`,
    `DaemonRefusalError [live-editing-stopped]: ${lead}["notes/plan.md"]`,
    `HistoryStillPausedError [live-editing-stopped]: History is still paused. ["notes/plan.md"]`,
  ])
    expect(liveEditingStoppedPaths(wire(text))).toEqual([]);
});

it("reads Try again on History as catching up only while the engine still takes in files", () => {
  const across = (error: Error) => acrossIpc(error, "desktop:retry-history-capture");
  expect(
    isHistoryCatchingUp(across(refusal("OVERLOADED", "Workspace is still updating. Try again."))),
  ).toBe(true);
  expect(isHistoryCatchingUp(across(new EngineCaptureNotSettledError("workspace-1")))).toBe(true);
  expect(isHistoryCatchingUp(across(refusal("OVERLOADED", "engine-store-busy")))).toBe(false);
  expect(isHistoryCatchingUp(across(new HistoryStillPausedError([])))).toBe(false);
  expect(isHistoryCatchingUp(across(new HistoryStillPausedError(["notes/plan.md"])))).toBe(false);
});

it("names the Collection in a stopped move's words, as written, and leaves any other error as it is", () => {
  const stopped = acrossIpc(
    new CollectionMoveUnfinishedError("sync.example.test", { cause: null, waited: true }),
    "dohc:dataset",
  );
  expect(readError(namingCollectionMove(stopped, "Q&A $& notes")).words).toBe(
    '"Q&A $& notes" did not finish moving to sync.example.test. Its records are kept on this computer.',
  );
  const named = readError(namingCollectionMove(stopped, "CRM: Accounts")).words;
  expect(named).toBe(
    '"CRM: Accounts" did not finish moving to sync.example.test. Its records are kept on this computer.',
  );
  expect(readError(named).words).toBe(named);
  expect(waitedForCollectionMove(namingCollectionMove(stopped, "Orders"))).toBe(true);
  const other = acrossIpc(new Error("Sharing failed (502)."), "dohc:dataset");
  expect(namingCollectionMove(other, "Orders")).toBe(other);
});

it("classifies transient peek read errors separately from permanent refusals and missing targets", () => {
  const across = (error: Error) => acrossIpc(error, "desktop:read-workspace-text");
  for (const transient of [
    across(refusal("OVERLOADED", "engine-store-busy")),
    across(refusal("DEADLINE_EXCEEDED", "request timed out")),
    across(refusal("INVALID_PARAMS", "file-locked")),
    across(refusal("INVALID_PARAMS", "Workspace is still updating. Try again.")),
    across(new EngineWorkspaceFolderTimeoutError("workspace-1", 2_000)),
    across(
      new PersistentRuntimeError("worker_deadline", "The dataset worker exceeded its deadline."),
    ),
    across(new DatasetReopenWaitError(500)),
    across(new RelayUnreachableError("https://sync.example.test")),
    across(Object.assign(new Error("Daemon restarting"), { name: "EngineDaemonUnavailableError" })),
    across(Object.assign(new Error("EBUSY: busy"), { code: "EBUSY" })),
    across(new Error("The workspace engine is not running.")),
    across(new Error("network request failed")),
    across(new Error("This file changed while dohc was reading it. Try again.")),
    across(new Error("dohc could not confirm this is the same file. Try again.")),
  ]) {
    expect(isTransientPeekReadError(transient), transient.message).toBe(true);
  }

  for (const permanent of [
    across(peekVersionMismatchError()),
    across(refusal("FORBIDDEN", "denied")),
    across(refusal("INVALID_PARAMS", "missing")),
    across(new RelayUnauthorizedError("https://sync.example.test")),
    across(new ShareUnavailableError("https://sync.example.test")),
    across(new CollectionsRefusalError({ kind: "unclaimed" })),
    across(
      Object.assign(new Error("Rust engine binary not found"), {
        name: "EngineDaemonUnavailableError",
      }),
    ),
    across(Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" })),
    across(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })),
    across(new Error("Outside shared scope.")),
    across(new Error("This file does not exist.")),
    across(new Error("Something unexpected happened.")),
  ]) {
    expect(isTransientPeekReadError(permanent), permanent.message).toBe(false);
  }
});
