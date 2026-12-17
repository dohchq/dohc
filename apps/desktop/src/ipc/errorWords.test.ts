import { ipcErrorMessage } from "../renderer/ipcError";
import { CollectionsRefusalError } from "../workspaces/collectionsHolder";
import { ReservedWorkspaceIdError } from "@dohc/workspace-core";
import {
  RelayUnauthorizedError,
  RelayUnreachableError,
  SharedFileReadOnlyError,
  ShareUnavailableError,
} from "@dohc/workspace-contracts/relay";
import { readFileSync } from "node:fs";
import { PersistentRuntimeError } from "@dohc/app-backend-runtime/persistent";
import { DatasetReopenWaitError } from "@dohc/app-backend-runtime/supervisor";
import { DaemonRefusalError, type DaemonErrorCode } from "@dohc/workspace-engine-client";
import { EngineWorkspaceFolderTimeoutError } from "@dohc/workspace-engine-client/daemon";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { WorkspaceManifestError } from "../workspaces/createWorkspaceFolder";
import { WorkFileTooLargeError } from "../workspaces/workspaceEngineCaptureLimits";
import {
  collectionsRefusalError,
  ERROR_WORDS,
  isTransientPeekReadError,
  isWorkFileTooLarge,
  peekVersionMismatchError,
  HistoryStillPausedError,
  ipcWireError,
  isChatMentionPageChanged,
  isHistoryCatchingUp,
  isShareReadOnlyRefusal,
  liveEditingStoppedPaths,
  needsNewerDohc,
  readCollectionsRefusal,
  readError,
  shouldRecheckShareAccess,
  withErrorWords,
} from "./errorWords";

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

it("names a file too large to place and its size across Electron, without a futile retry", () => {
  const received = acrossIpc(
    new WorkFileTooLargeError("scan.pdf", 23.4 * 1024 * 1024),
    "desktop:make-work-reference",
  );
  const words =
    "scan.pdf is 23.4 MB, and dohc can place or link files up to 10 MB. Make it smaller, then try again.";
  expect(readError(received)).toMatchObject({ words, canRetry: false });
  expect(ipcErrorMessage(received, "dohc could not place this.")).toContain(words);
  expect(isWorkFileTooLarge(received)).toBe(true);
  expect(isWorkFileTooLarge(new Error("This item could not be found."))).toBe(false);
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

// The engine's own list: every `ErrorCode` arm of `as_str`.
const engineCodes = [
  ...readFileSync(
    new URL("../../../../crates/dohc-engine-protocol/src/error.rs", import.meta.url),
    "utf8",
  ).matchAll(/ErrorCode::\w+ => "([A-Z_]+)"/g),
].map((match) => match[1]!);

describe("error words", () => {
  it.each([
    refusal("CONFLICT", "A different conflict"),
    refusal("FORBIDDEN", "chat-mention-access-changed"),
    refusal("CONFLICT", "chat-mention-access-changed: extra"),
    new Error("Chat access changed. Try again."),
  ])("does not restart a chat page for %s", (error) => {
    expect(isChatMentionPageChanged(acrossIpc(error))).toBe(false);
  });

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

  it("has words, or the caller's words by decision, for every code the engine refuses with", () => {
    expect(engineCodes.length).toBeGreaterThan(30);
    const refusals = ERROR_WORDS.DaemonRefusalError!;
    expect(engineCodes.filter((code) => !Object.hasOwn(refusals, code))).toEqual([]);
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

it("words a capture that did not settle without the workspace's ID", () => {
  // As workspaceEngineCaptureLiveStore.ts throws it.
  const received = acrossIpc(
    Object.assign(new Error("Engine capture for 56e46f35-workspace did not settle."), {
      name: "EngineCaptureNotSettledError",
    }),
  );
  const message = ipcErrorMessage(received, "dohc could not list every kept change.");
  expect(message).toContain("dohc could not list every kept change.");
  expect(message).toContain("dohc is still reading this workspace's files.");
  expect(message).not.toContain("56e46f35");
  expect(isHistoryCatchingUp(received)).toBe(true);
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
