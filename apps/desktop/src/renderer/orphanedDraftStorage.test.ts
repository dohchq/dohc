// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { draftFilesForTests } from "./orphanedDraftFiles.testHarness";
import {
  clearStoredDrafts,
  draftFileWritesSettled,
  isStoredDraftCurrent,
  loadDraftFiles,
  loadStoredDrafts,
  ORPHANED_DRAFT_RETENTION_MS,
  remapStoredDraftPaths,
  replaceStoredDraft,
  storeDraft,
} from "./orphanedDraftStorage";

const now = 1_800_000_000_000;
const key = "00000000-0000-4000-8000-000000000001";
const draft = { id: 1, workspaceId: "ws", path: "a.md", text: "keep me", capturedAtMs: now };
const rename = (fromPath: string, toPath: string) => [
  { id: `${fromPath}->${toPath}`, kind: "file" as const, fromPath, toPath },
];
let disk: ReturnType<typeof draftFilesForTests>;

beforeEach(async () => {
  clearStoredDrafts();
  disk = draftFilesForTests();
  vi.stubGlobal("dohcDesktop", { platform: "linux", ...disk.calls });
  await loadDraftFiles();
});

afterEach(async () => {
  await draftFileWritesSettled();
  clearStoredDrafts();
  vi.unstubAllGlobals();
});

it("writes version 1 on capture and replacement and restores both", async () => {
  expect(await storeDraft(draft)).toBe(true);
  const [storedKey] = [...disk.files.keys()];
  expect(JSON.parse(disk.files.get(storedKey!)!)).toEqual({ ...draft, version: 1 });
  expect(loadStoredDrafts(now)).toEqual([expect.objectContaining(draft)]);
  const replacement = { ...draft, text: "updated" };
  expect(await replaceStoredDraft(replacement)).toBe(true);
  expect(JSON.parse(disk.files.get(storedKey!)!)).toEqual({ ...replacement, version: 1 });
  expect(loadStoredDrafts(now)).toEqual([expect.objectContaining(replacement)]);
});

describe("a rename while the first write is still on its way", () => {
  let release!: () => void;
  beforeEach(() => {
    release = disk.hold();
  });
  afterEach(() => release());

  it("removes the plaintext file when the new path is a secret", async () => {
    const stored = storeDraft(draft);
    expect([...remapStoredDraftPaths("ws", rename("a.md", ".env"))]).toEqual([draft.id]);
    release();
    await stored;
    await draftFileWritesSettled();
    expect(disk.files.size).toBe(0);
  });
});

it("keeps the superseded file when the new copy cannot be written", async () => {
  const original = JSON.stringify({ ...draft, version: 1 });
  disk.set(key, original);
  loadStoredDrafts(now);
  disk.fail(new Error("No space left on device"));
  expect(await replaceStoredDraft({ ...draft, text: "newer typing" })).toBe(false);
  disk.fail(null);
  expect(disk.files.get(key)).toBe(original);
  expect(loadStoredDrafts(now).map((row) => row.text)).toEqual([draft.text]);
});

describe.each([
  { ...draft, version: 2 },
  { ...draft, version: 2, capturedAtMs: now - ORPHANED_DRAFT_RETENTION_MS },
  { ...draft, version: 2, capturedAtMs: 0 },
  { ...draft, version: 2, path: ".env" },
  { version: 2, futurePayload: "keep these bytes" },
  { ...draft, version: "1" },
  { ...draft, version: null },
])("unsupported format %j", (row) => {
  it("ignores the draft on restore and leaves its bytes intact", async () => {
    const raw = JSON.stringify(row);
    disk.set(key, raw);
    expect(loadStoredDrafts(now)).toEqual([]);
    expect(disk.files.get(key)).toBe(raw);
    expect(isStoredDraftCurrent(draft.id)).toBe(false);
    expect(await storeDraft(draft)).toBe(true);
    expect(loadStoredDrafts(now)).toEqual([expect.objectContaining(draft)]);
    expect(disk.files.get(key)).toBe(raw);
  });
});
