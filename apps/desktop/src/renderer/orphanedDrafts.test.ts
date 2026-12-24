// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import { webcrypto } from "node:crypto";
import {
  atRiskOrphanedDraftIds,
  captureOrphanedDraft,
  dismissOrphanedDraft,
  remapOrphanedDraftPaths,
  replaceOrphanedDraft,
  resetOrphanedDrafts,
  retainedOrphanedDraftPaths,
  useOrphanedDrafts,
  type OrphanedDraft,
} from "./orphanedDrafts";
import {
  draftFileWritesSettled,
  loadDraftFiles,
  ORPHANED_DRAFT_RETENTION_MS,
} from "./orphanedDraftStorage";
import { draftFilesForTests } from "./orphanedDraftFiles.testHarness";

const rename = (fromPath: string, toPath: string) => [
  { id: `${fromPath}->${toPath}`, kind: "file" as const, fromPath, toPath },
];

type DraftStore = typeof import("./orphanedDrafts");
type UseDrafts = (workspaceId: string, path: string) => readonly OrphanedDraft[];

function draftsFor(
  useDrafts: UseDrafts,
  workspaceId: string,
  path: string,
): readonly OrphanedDraft[] {
  const { result, unmount } = renderHook(() => useDrafts(workspaceId, path));
  const current = result.current;
  unmount();
  return current;
}

// A real restart: the module's state dies, storage does not. Nothing in
// production exists for this — a relaunched app gets a fresh module the same
// way.
async function relaunch(nowMs?: number): Promise<DraftStore> {
  vi.resetModules();
  const next: DraftStore = await import("./orphanedDrafts");
  await next.restoreOrphanedDrafts(nowMs);
  return next;
}

// Main's draft files, which outlive every relaunch below.
let disk = draftFilesForTests();
function draftFileKey(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

// The store asks the preload bridge which platform's path rules apply.
function stubBridge(calls: Record<string, unknown> = {}): void {
  vi.stubGlobal("dohcDesktop", { platform: "linux", ...disk.calls, ...calls });
}

beforeEach(async () => {
  disk = draftFilesForTests();
  stubBridge();
  await loadDraftFiles();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it("reports workspace-scoped set-aside paths from memory and storage across restart", async () => {
  resetOrphanedDrafts();
  disk.clear();
  const id = captureOrphanedDraft("workspace", "a.md", "Owner text KEEP");
  captureOrphanedDraft("other", "b.md", "Other text");
  expect(retainedOrphanedDraftPaths("workspace")).toEqual(["a.md"]);
  const next = await relaunch();
  expect(next.retainedOrphanedDraftPaths("workspace")).toEqual(["a.md"]);
  next.dismissOrphanedDraft("workspace", "a.md", id);
  expect(next.retainedOrphanedDraftPaths("workspace")).toEqual([]);
  next.resetOrphanedDrafts();
  resetOrphanedDrafts();
  disk.clear();
});

it("lets go of a removed home's edits, but not of text it has not saved yet", async () => {
  resetOrphanedDrafts();
  disk.clear();
  await loadDraftFiles();
  captureOrphanedDraft("removed", "a.md", "agreed");
  const newer = captureOrphanedDraft("removed", "b.md", "seen");
  await draftFileWritesSettled();
  const [first, second] = [...disk.files.keys()] as [string, string];
  const release = disk.hold();
  replaceOrphanedDraft("removed", "b.md", newer, "typed since");
  disk.delete(first, true);
  disk.delete(second, true);
  release();
  await draftFileWritesSettled();
  expect(draftsFor(useOrphanedDrafts, "removed", "a.md")).toEqual([]);
  expect(draftsFor(useOrphanedDrafts, "removed", "b.md").map((draft) => draft.text)).toEqual([
    "typed since",
  ]);
  expect(atRiskOrphanedDraftIds()).toEqual([newer]);
  resetOrphanedDrafts();
  disk.clear();
});

it("leaves another window's copy alone when main deletes this one's with its home", async () => {
  resetOrphanedDrafts();
  disk.clear();
  await loadDraftFiles();
  captureOrphanedDraft("removed", "a.md", "same text", {
    objectId: "object",
    updateBase64: "AAA=",
    recordId: "record",
  });
  await draftFileWritesSettled();
  const [mine] = [...disk.files.keys()] as [string];
  const theirs = draftFileKey(7);
  disk.set(theirs, disk.files.get(mine)!);
  disk.delete(mine, true);
  await draftFileWritesSettled();
  expect(draftsFor(useOrphanedDrafts, "removed", "a.md")).toEqual([]);
  expect([...disk.files.keys()]).toEqual([theirs]);
  resetOrphanedDrafts();
  disk.clear();
});

it("retains the visible and stored draft when main cannot discard its matching copy", async () => {
  resetOrphanedDrafts();
  disk.clear();
  vi.stubGlobal("crypto", webcrypto);
  stubBridge({
    discardLiveDraftRecovery: vi.fn(async () => {
      throw new Error("disk full");
    }),
  });
  const id = captureOrphanedDraft("workspace", "a.md", "Owner text KEEP", {
    objectId: "object",
    updateBase64: "AAA=",
  });
  await expect(dismissOrphanedDraft("workspace", "a.md", id)).rejects.toThrow("disk full");
  expect(retainedOrphanedDraftPaths("workspace")).toEqual(["a.md"]);
  const next = await relaunch();
  expect(next.retainedOrphanedDraftPaths("workspace")).toEqual(["a.md"]);
  next.resetOrphanedDrafts();
  resetOrphanedDrafts();
  disk.clear();
});

function seedStoredDrafts(raw: string): void {
  let values: unknown;
  try {
    values = JSON.parse(raw);
  } catch {
    disk.set(draftFileKey(0), raw);
    return;
  }
  for (const [index, value] of (Array.isArray(values) ? values : [values]).entries()) {
    disk.set(
      draftFileKey(index + 1),
      JSON.stringify(value, (_key, item) => (item === Infinity ? "__overflow__" : item)).replace(
        '"__overflow__"',
        "1e999",
      ),
    );
  }
}
function storedText(): string {
  return [...disk.files.values()].join("\n");
}

describe("orphanedDrafts remap", () => {
  afterEach(() => {
    resetOrphanedDrafts();
  });

  it("merges into the target's existing drafts instead of overwriting", () => {
    captureOrphanedDraft("ws-1", "target.md", "already there");
    captureOrphanedDraft("ws-1", "a.md", "moving in");
    remapOrphanedDraftPaths("ws-1", rename("a.md", "target.md"));
    expect(draftsFor(useOrphanedDrafts, "ws-1", "target.md").map((d) => d.text)).toEqual([
      "already there",
      "moving in",
    ]);
  });
});

describe("orphanedDrafts persistence", () => {
  afterEach(() => {
    resetOrphanedDrafts();
    disk.clear();
    vi.restoreAllMocks();
  });

  it("never writes a secret-classified path to plaintext storage", async () => {
    captureOrphanedDraft("ws-1", ".env", "API_KEY=shh");
    captureOrphanedDraft("ws-1", "config/.env", "DB_URL=shh");
    captureOrphanedDraft("ws-1", ".env.local", "TOKEN=shh");
    captureOrphanedDraft("ws-1", "Shared with me/Team/.env", "SHARED=shh");
    expect(
      storedText(),
      "secret floor: route these through the plaintext path — make isPersistableDraftPath return true, or classify with something that answers 'tracked' for `.env`. Every assertion below fails.",
    ).not.toContain("shh");
    expect(storedText()).not.toContain(".env");

    expect(draftsFor(useOrphanedDrafts, "ws-1", ".env").map((d) => d.text)).toEqual([
      "API_KEY=shh",
    ]);
    expect(atRiskOrphanedDraftIds()).toHaveLength(4);

    const next = await relaunch();
    expect(draftsFor(next.useOrphanedDrafts, "ws-1", ".env")).toHaveLength(0);
  });

  // The pair below reads the boundary exactly, so the capture's clock is
  // frozen: a second Date.now() call can tick a millisecond past the one
  // inside the capture, and the age these tests mean to set would be off by
  // that tick.
  // The floor runs on the way out of storage too. Nothing `storeDraft` writes
  // can hit this — it classifies the same path with the same pure function —
  // so the row below is what an older build, another tool, or a hand-edited
  // profile leaves in a plaintext key anything in the profile can write.
  it("refuses a stored row whose path the floor calls secret, and scrubs it", async () => {
    const capturedAt = Date.now();
    seedStoredDrafts(
      JSON.stringify([
        {
          id: 1,
          workspaceId: "ws-1",
          path: ".env",
          text: "API_KEY=shh",
          capturedAtMs: capturedAt,
        },
        {
          id: 2,
          workspaceId: "ws-1",
          path: "a.md",
          text: "kept",
          capturedAtMs: capturedAt,
        },
      ]),
    );
    const next = await relaunch();
    expect(
      draftsFor(next.useOrphanedDrafts, "ws-1", ".env"),
      "load floor: drop isPersistableDraftPath from loadStoredDrafts. The secret row is restored into the notice and left in plaintext storage, and both assertions below fail.",
    ).toHaveLength(0);
    expect(storedText()).not.toContain("shh");
    expect(draftsFor(next.useOrphanedDrafts, "ws-1", "a.md").map((d) => d.text)).toEqual(["kept"]);
  });

  it("keeps a recovery for the retention window after its workspace is first opened", async () => {
    stubBridge({ listLiveDraftRecovery: vi.fn(async () => []) });
    const capturedAt = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(capturedAt);
    captureOrphanedDraft("ws-1", "a.md", "abandoned");
    await draftFileWritesSettled();
    // Away for longer than the window, then back in another workspace.
    const returned = capturedAt + 2 * ORPHANED_DRAFT_RETENTION_MS;
    now.mockReturnValue(returned);
    let next = await relaunch(returned);
    await next.loadLiveDraftRecovery("ws-2", () => true);
    next = await relaunch(returned + ORPHANED_DRAFT_RETENTION_MS);
    expect(draftsFor(next.useOrphanedDrafts, "ws-1", "a.md")).toHaveLength(1);

    const opened = returned + ORPHANED_DRAFT_RETENTION_MS;
    now.mockReturnValue(opened);
    await next.loadLiveDraftRecovery("ws-1", () => true);
    // Opening it again does not start the time over.
    now.mockReturnValue(opened + ORPHANED_DRAFT_RETENTION_MS - 1);
    next = await relaunch(opened + ORPHANED_DRAFT_RETENTION_MS - 1);
    expect(draftsFor(next.useOrphanedDrafts, "ws-1", "a.md")).toHaveLength(1);
    await next.loadLiveDraftRecovery("ws-1", () => true);
    next = await relaunch(opened + ORPHANED_DRAFT_RETENTION_MS);
    expect(
      draftsFor(next.useOrphanedDrafts, "ws-1", "a.md"),
      "expiry: drop the retention filter. Abandoned recoveries accumulate for the life of the install.",
    ).toHaveLength(0);
    expect(storedText()).not.toContain("abandoned");
  });

  it("keeps a recovery whose workspace was opened while the clock ran behind", async () => {
    stubBridge({ listLiveDraftRecovery: vi.fn(async () => []) });
    const capturedAt = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(capturedAt);
    captureOrphanedDraft("ws-1", "a.md", "kept");
    await draftFileWritesSettled();
    now.mockReturnValue(capturedAt - ORPHANED_DRAFT_RETENTION_MS);
    let next = await relaunch(capturedAt - ORPHANED_DRAFT_RETENTION_MS);
    await next.loadLiveDraftRecovery("ws-1", () => true);

    // The clock is right again, and this open is the one that counts.
    const opened = capturedAt + 2 * ORPHANED_DRAFT_RETENTION_MS;
    now.mockReturnValue(opened);
    next = await relaunch(opened);
    expect(draftsFor(next.useOrphanedDrafts, "ws-1", "a.md")).toHaveLength(1);
    await next.loadLiveDraftRecovery("ws-1", () => true);
    next = await relaunch(opened + ORPHANED_DRAFT_RETENTION_MS);
    expect(draftsFor(next.useOrphanedDrafts, "ws-1", "a.md")).toHaveLength(0);
  });

  it("reports a draft storage refused as at risk, and keeps the text", async () => {
    disk.fail(new Error("No space left on device"));
    captureOrphanedDraft("ws-1", "a.md", "Nowhere to put it");
    await draftFileWritesSettled();
    expect(
      atRiskOrphanedDraftIds(),
      "refusal: ignore storeDraft's answer and record it as stored. The close warning goes quiet about text nothing can bring back.",
    ).toHaveLength(1);
    expect(draftsFor(useOrphanedDrafts, "ws-1", "a.md").map((d) => d.text)).toEqual([
      "Nowhere to put it",
    ]);
  });
});
