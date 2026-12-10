// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import { webcrypto } from "node:crypto";
import * as Y from "yjs";
import { createTestScratch } from "../workspaces/testTemp";
import {
  hasRetainedLiveDraft,
  preserveUnsentLiveDraft,
  removeLiveDraftCopies,
} from "../workspaces/liveDraftRecovery";
import {
  atRiskOrphanedDraftIds,
  captureOrphanedDraft,
  dismissOrphanedDraft,
  loadLiveDraftRecovery,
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

it("shows the unseen main snapshot after dismiss and releases the object and path after reviewing it", async () => {
  resetOrphanedDrafts();
  disk.clear();
  vi.stubGlobal("crypto", webcrypto);
  const directory = await createTestScratch("dohc-leftover-drafts-");
  const seen = new Y.Doc(),
    unseen = new Y.Doc();
  try {
    seen.getText("plainText").insert(0, "renderer copy");
    unseen.getText("plainText").insert(0, "unseen main copy");
    for (const doc of [seen, unseen]) {
      await preserveUnsentLiveDraft(directory, "workspace", {
        path: "a.txt",
        objectId: "object",
        contentKind: "plaintext",
        doc,
      });
    }
    stubBridge({
      discardLiveDraftRecovery: async (input: {
        path: string;
        objectId: string;
        snapshotSha256: string;
        discardedAtMs: number;
        recordId?: string;
      }) =>
        removeLiveDraftCopies(
          directory,
          "workspace",
          input.objectId,
          input.snapshotSha256,
          input.discardedAtMs,
          input.path,
          input.recordId,
        ),
    });
    const id = captureOrphanedDraft("workspace", "a.txt", "renderer copy", {
      objectId: "object",
      updateBase64: Buffer.from(Y.encodeStateAsUpdate(seen)).toString("base64"),
    });
    await dismissOrphanedDraft("workspace", "a.txt", id);
    expect(await hasRetainedLiveDraft(directory, "workspace", "renamed.txt", "object")).toBe(true);
    expect(await hasRetainedLiveDraft(directory, "workspace", "a.txt", "new-object")).toBe(true);
    const remaining = draftsFor(useOrphanedDrafts, "workspace", "a.txt");
    expect(remaining.map((draft) => draft.text)).toEqual(["unseen main copy"]);
    await dismissOrphanedDraft("workspace", "a.txt", remaining[0]!.id);
    expect(await hasRetainedLiveDraft(directory, "workspace", "renamed.txt", "object")).toBe(false);
    expect(await hasRetainedLiveDraft(directory, "workspace", "a.txt", "new-object")).toBe(false);
    expect(draftsFor(useOrphanedDrafts, "workspace", "a.txt")).toEqual([]);
  } finally {
    seen.destroy();
    unseen.destroy();
    resetOrphanedDrafts();
    disk.clear();
  }
});

const returnedDraft = {
  recordId: "a".repeat(64),
  path: "a.txt",
  objectId: "object",
  text: "main-only copy",
  updateBase64: "AAA=",
};

it("ignores an open's late recovery reply after its workspace is superseded", async () => {
  resetOrphanedDrafts();
  disk.clear();
  let resolve!: (records: (typeof returnedDraft)[]) => void;
  const reply = new Promise<(typeof returnedDraft)[]>((done) => {
    resolve = done;
  });
  const list = vi.fn(() => reply);
  stubBridge({ listLiveDraftRecovery: list });
  let current = true;
  const loading = loadLiveDraftRecovery("workspace", () => current);
  await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
  current = false;
  captureOrphanedDraft("other-workspace", "a.txt", "other workspace copy");
  resolve([returnedDraft]);
  await loading;
  expect(retainedOrphanedDraftPaths("workspace")).toEqual([]);
  expect(draftsFor(useOrphanedDrafts, "other-workspace", "a.txt").map((row) => row.text)).toEqual([
    "other workspace copy",
  ]);
  resetOrphanedDrafts();
  disk.clear();
});

it("keeps a dismiss reply's survivors visible if the captured draft changed while main was responding", async () => {
  resetOrphanedDrafts();
  disk.clear();
  vi.stubGlobal("crypto", webcrypto);
  let resolve!: (records: (typeof returnedDraft)[]) => void;
  const reply = new Promise<(typeof returnedDraft)[]>((done) => {
    resolve = done;
  });
  const discard = vi.fn(() => reply);
  stubBridge({ discardLiveDraftRecovery: discard });
  const id = captureOrphanedDraft("workspace", "a.txt", "seen", {
    objectId: "object",
    updateBase64: "AAA=",
  });
  const dismissing = dismissOrphanedDraft("workspace", "a.txt", id);
  const result = expect(dismissing).rejects.toThrow("This draft changed");
  await vi.waitFor(() => expect(discard).toHaveBeenCalledOnce());
  replaceOrphanedDraft("workspace", "a.txt", id, "new snapshot", {
    objectId: "object",
    updateBase64: "AAE=",
  });
  resolve([returnedDraft]);
  await result;
  expect(draftsFor(useOrphanedDrafts, "workspace", "a.txt").map((row) => row.text)).toEqual([
    "new snapshot",
    "main-only copy",
  ]);
  resetOrphanedDrafts();
  disk.clear();
});

it.each([true, false])(
  "keeps newer typing after attach, refine, restart, list, and dismissal of the older record (new identity: %s)",
  async (newIdentity) => {
    resetOrphanedDrafts();
    disk.clear();
    vi.stubGlobal("crypto", webcrypto);
    stubBridge({
      listLiveDraftRecovery: vi.fn(async () => [returnedDraft]),
      discardLiveDraftRecovery: vi.fn(async () => []),
    });
    const id = captureOrphanedDraft("workspace", "a.txt", returnedDraft.text, {
      objectId: returnedDraft.objectId,
      updateBase64: returnedDraft.updateBase64,
    });
    await loadLiveDraftRecovery("workspace", () => true);
    replaceOrphanedDraft(
      "workspace",
      "a.txt",
      id,
      "newer typing",
      newIdentity ? { objectId: returnedDraft.objectId, updateBase64: "AAE=" } : undefined,
    );
    const next = await relaunch();
    await next.loadLiveDraftRecovery("workspace", () => true);
    expect(next.atRiskOrphanedDraftIds()).toEqual([]);
    const crashed = await relaunch();
    const rows = draftsFor(crashed.useOrphanedDrafts, "workspace", "a.txt");
    expect(rows.map((row) => row.text).sort()).toEqual([returnedDraft.text, "newer typing"].sort());
    await crashed.dismissOrphanedDraft(
      "workspace",
      "a.txt",
      rows.find((row) => row.recovery?.recordId === returnedDraft.recordId)!.id,
    );
    const restarted = await relaunch();
    expect(
      draftsFor(restarted.useOrphanedDrafts, "workspace", "a.txt").map((row) => row.text),
    ).toEqual(["newer typing"]);
    restarted.resetOrphanedDrafts();
    resetOrphanedDrafts();
    disk.clear();
  },
);

it("dismisses the right saved copy after Stop and restore reads paths with another window's colliding ID", async () => {
  resetOrphanedDrafts();
  disk.clear();
  captureOrphanedDraft("workspace", "a.txt", "older typing");
  const next = await relaunch();
  const id = draftsFor(next.useOrphanedDrafts, "workspace", "a.txt")[0]!.id;
  // Another renderer can allocate the same numeric handle after this one restored.
  disk.set(
    draftFileKey(255),
    JSON.stringify({
      version: 1,
      id,
      workspaceId: "other",
      path: "b.txt",
      text: "other window typing",
      capturedAtMs: Date.now(),
    }),
  );
  next.replaceOrphanedDraft("workspace", "a.txt", id, "newer typing");
  expect(next.retainedOrphanedDraftPaths("workspace")).toEqual(["a.txt"]);
  await next.dismissOrphanedDraft("workspace", "a.txt", id);
  const restarted = await relaunch();
  expect(draftsFor(restarted.useOrphanedDrafts, "workspace", "a.txt")).toEqual([]);
  expect(draftsFor(restarted.useOrphanedDrafts, "other", "b.txt").map((row) => row.text)).toEqual([
    "other window typing",
  ]);
  restarted.resetOrphanedDrafts();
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

it("keeps captures interleaved at the storage write boundary", async () => {
  disk.clear();
  const first = await relaunch(),
    second = await relaunch();
  let interleave = true;
  stubBridge({
    writeSetAsideDraft: (input: Parameters<typeof disk.calls.writeSetAsideDraft>[0]) => {
      if (interleave) {
        interleave = false;
        second.captureOrphanedDraft("b", "b.txt", "concurrent recovery");
      }
      return disk.calls.writeSetAsideDraft(input);
    },
  });
  first.captureOrphanedDraft("a", "a.txt", "first recovery");
  stubBridge();
  const after = await relaunch();
  expect(draftsFor(after.useOrphanedDrafts, "a", "a.txt").map((row) => row.text)).toEqual([
    "first recovery",
  ]);
  expect(draftsFor(after.useOrphanedDrafts, "b", "b.txt").map((row) => row.text)).toEqual([
    "concurrent recovery",
  ]);
  disk.clear();
});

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

  it("keeps drafts whose path a delete projects to null", () => {
    captureOrphanedDraft("ws-1", "notes/a.md", "survives");
    remapOrphanedDraftPaths("ws-1", [{ id: "delete", kind: "delete-folder", path: "notes" }]);
    // Destroying recovery text is never the store's call: a recreated or
    // restored file shows the notice again. A move dohc did not perform lands
    // on this same rule — the renderer cannot tell one from a delete, so it
    // treats it as one rather than guess away the user's only copy.
    expect(draftsFor(useOrphanedDrafts, "ws-1", "notes/a.md").map((d) => d.text)).toEqual([
      "survives",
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

  it("drops the stored copy when a rename lands on a secret path", async () => {
    captureOrphanedDraft("ws-1", "a.md", "SECRET_BODY");
    expect(storedText()).toContain("SECRET_BODY");
    remapOrphanedDraftPaths("ws-1", rename("a.md", ".env"));
    await draftFileWritesSettled();
    expect(storedText()).not.toContain("SECRET_BODY");
    expect(atRiskOrphanedDraftIds()).toHaveLength(1);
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

  // An id is the handle Dismiss uses, and `forgetStoredDraft` matches on it
  // alone. Two rows under one id would make one confirmation delete two texts
  // — and the confirm says it deletes the only copy, of one edit.
  it("gives every restored recovery an id of its own", async () => {
    const capturedAt = Date.now();
    seedStoredDrafts(
      JSON.stringify([
        {
          id: 4,
          workspaceId: "ws-1",
          path: "a.md",
          text: "FIRST",
          capturedAtMs: capturedAt,
        },
        {
          id: 4,
          workspaceId: "ws-1",
          path: "a.md",
          text: "SECOND",
          capturedAtMs: capturedAt,
        },
      ]),
    );
    const next = await relaunch();
    const restored = draftsFor(next.useOrphanedDrafts, "ws-1", "a.md");
    // Neither text is dropped — destroying recovery text is never this
    // store's call — and the two are now tellable apart. Their ORDER is not
    // asserted: these rows share an id and a capture time, so nothing recorded
    // says which came first. What the order contract promises is that every
    // launch reads them the same way, and the relaunch at the end is where
    // that is checked.
    expect([...restored.map((d) => d.text)].sort()).toEqual(["FIRST", "SECOND"]);
    expect(new Set(restored.map((d) => d.id)).size).toBe(2);

    next.dismissOrphanedDraft("ws-1", "a.md", restored.find((d) => d.text === "FIRST")!.id);
    expect(draftsFor(next.useOrphanedDrafts, "ws-1", "a.md").map((d) => d.text)).toEqual([
      "SECOND",
    ]);
    expect(storedText()).toContain("SECOND");
    expect(storedText()).not.toContain("FIRST");

    // The repaired ids are the stored ones now, so the next launch reads the
    // same store without repairing anything again.
    const after = await relaunch();
    expect(draftsFor(after.useOrphanedDrafts, "ws-1", "a.md").map((d) => d.text)).toEqual([
      "SECOND",
    ]);
  });

  it("keeps a secret-path draft window-only after a rename onto a tracked path", () => {
    captureOrphanedDraft("ws-1", ".env", "API_KEY=shh");
    expect(atRiskOrphanedDraftIds()).toHaveLength(1);
    remapOrphanedDraftPaths("ws-1", rename(".env", "notes.md"));
    expect(
      draftsFor(useOrphanedDrafts, "ws-1", "notes.md").map((d) => d.text),
      "promote on rename: store eligible drafts at the remap. The text the floor refused at capture reaches plaintext storage because a file was renamed.",
    ).toEqual(["API_KEY=shh"]);
    expect(storedText()).not.toContain("shh");
    expect(atRiskOrphanedDraftIds()).toHaveLength(1);
  });

  it("forgets a recovery nothing claimed within the retention window", async () => {
    const capturedAt = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(capturedAt);
    captureOrphanedDraft("ws-1", "a.md", "abandoned");
    const next = await relaunch(capturedAt + ORPHANED_DRAFT_RETENTION_MS);
    expect(
      draftsFor(next.useOrphanedDrafts, "ws-1", "a.md"),
      "expiry: drop the retention filter. Abandoned recoveries accumulate for the life of the install.",
    ).toHaveLength(0);
    expect(storedText()).not.toContain("abandoned");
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

  it("keeps an edit whose first write failed after a restart, once a retry writes it", async () => {
    disk.fail(new Error("No space left on device"));
    const id = captureOrphanedDraft("ws-1", "a.md", "Typed while the disk was full");
    expect(atRiskOrphanedDraftIds()).toEqual([id]);
    await draftFileWritesSettled();
    expect(atRiskOrphanedDraftIds()).toEqual([id]);
    disk.fail(null);
    replaceOrphanedDraft("ws-1", "a.md", id, "Typed while the disk was full");
    await draftFileWritesSettled();
    expect(atRiskOrphanedDraftIds()).toEqual([]);
    const next = await relaunch();
    expect(draftsFor(next.useOrphanedDrafts, "ws-1", "a.md").map((d) => d.text)).toEqual([
      "Typed while the disk was full",
    ]);
  });

  it("counts an edit at risk until main answers that its file is written", async () => {
    let answer!: () => void;
    stubBridge({
      writeSetAsideDraft: (input: Parameters<typeof disk.calls.writeSetAsideDraft>[0]) =>
        new Promise<boolean>((resolve) => {
          answer = () => resolve(disk.calls.writeSetAsideDraft(input));
        }),
    });
    const id = captureOrphanedDraft("ws-1", "a.md", "Not on disk yet");
    expect(atRiskOrphanedDraftIds()).toEqual([id]);
    answer();
    await draftFileWritesSettled();
    expect(atRiskOrphanedDraftIds()).toEqual([]);
  });

  it("removes malformed current-format recovery records", async () => {
    seedStoredDrafts('[{"text":"UNPARSEABLE_BODY');
    const broken = await relaunch();
    expect(draftsFor(broken.useOrphanedDrafts, "ws-1", "a.md")).toHaveLength(0);
    expect(
      storedText(),
      "blob scrub: report no discard when the value does not parse. The bytes stay in plaintext with no row to expire and no notice to dismiss, so nothing can ever remove them.",
    ).not.toContain("UNPARSEABLE_BODY");

    seedStoredDrafts(
      JSON.stringify([
        {
          id: "1",
          workspaceId: "ws-1",
          path: "a.md",
          text: "SHAPE_BODY",
          capturedAtMs: 0,
        },
        null,
        7,
      ]),
    );
    const partial = await relaunch();
    expect(draftsFor(partial.useOrphanedDrafts, "ws-1", "a.md")).toHaveLength(0);
    expect(storedText()).not.toContain("SHAPE_BODY");
  });

  it("retries the scrub on the next launch when the store refuses the rewrite", async () => {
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
          path: "b.md",
          text: "kept",
          capturedAtMs: capturedAt,
        },
      ]),
    );
    disk.fail(new Error("No space left on device"));

    const blocked = await relaunch();
    await draftFileWritesSettled();
    // The floor still refuses to restore it, so no surface lists or copies it.
    expect(draftsFor(blocked.useOrphanedDrafts, "ws-1", ".env")).toHaveLength(0);
    expect(storedText()).toContain("shh");

    disk.fail(null);
    const next = await relaunch();
    expect(
      storedText(),
      "retry: scrub once per install behind a flag, or treat the refused write as handled because the row was left out of the restore. The relaunch below then leaves the plaintext exactly where it is.",
    ).not.toContain("shh");
    expect(draftsFor(next.useOrphanedDrafts, "ws-1", "b.md").map((d) => d.text)).toEqual(["kept"]);
  });
});

it.each([0, -1])(
  "persists repaired timestamp %s so retention survives restarts",
  async (capturedAtMs) => {
    disk.clear();
    const key = draftFileKey(1);
    const now = 1_800_000_000_000;
    disk.set(
      key,
      JSON.stringify({ id: 1, workspaceId: "ws", path: "a.md", text: "keep", capturedAtMs }),
    );
    const first = await relaunch(now);
    expect(first.atRiskOrphanedDraftIds()).toEqual([]);
    expect(JSON.parse(disk.files.get(key)!).capturedAtMs).toBe(now);
    const second = await relaunch(now + ORPHANED_DRAFT_RETENTION_MS - 1);
    expect(draftsFor(second.useOrphanedDrafts, "ws", "a.md")[0]?.capturedAtMs).toBe(now);
    const expired = await relaunch(now + ORPHANED_DRAFT_RETENTION_MS);
    expect(draftsFor(expired.useOrphanedDrafts, "ws", "a.md")).toEqual([]);
    expect(disk.files.has(key)).toBe(false);
    disk.clear();
  },
);
