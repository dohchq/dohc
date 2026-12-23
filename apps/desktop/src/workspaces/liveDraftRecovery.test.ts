import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import { createWorkspaceAuthorityOwner } from "./workspaceAuthorityOwner";
import { createPhysicalWorkspaceRemoval } from "./physicalWorkspaceRemoval";
import {
  finishRebuildDrafts,
  hasRetainedLiveDraft,
  hasWorkspaceLiveDrafts,
  listKeptTyping,
  listLiveDraftRecovery,
  removeKeptTyping,
  preserveLiveDraft,
  preserveUnsentLiveDraft,
  removeLiveDraft,
  removeLiveDraftCopies,
  removeWorkspaceLiveDrafts,
  workspaceDraftStore,
} from "./liveDraftRecovery";
import {
  readTypingCheckpoints,
  writeTypingCheckpoint,
  type OutageTypingCheckpoint,
} from "./outageTypingRecovery";
const snapshotSha = (update: Uint8Array) => createHash("sha256").update(update).digest("hex");

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    writeFile: vi.fn(actual.writeFile),
    readFile: vi.fn(actual.readFile),
    rm: vi.fn(actual.rm),
  };
});
const directories: string[] = [];
afterEach(async () => {
  vi.mocked(writeFile).mockReset();
  vi.mocked(readFile).mockReset();
  vi.mocked(rm).mockReset();
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

// A joined copy's rebuild saved some live drafts in its recovery folder:
// main deletes exactly those, and only once the engine finished.
it("deletes only the drafts a finished rebuild saved, and none when it could not finish", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dohc-rebuild-drafts-"));
  directories.push(directory);
  const update = new Uint8Array([0, 0]);
  const draft = (path: string) => ({
    path,
    objectId: path,
    contentKind: "plaintext" as const,
    text: path,
    update,
  });
  await preserveLiveDraft(directory, "joined", draft("saved.md"));
  await preserveLiveDraft(directory, "joined", draft("open.md"));
  const paths = async () =>
    (await listLiveDraftRecovery(directory, "joined")).map((record) => record.path).sort();
  const saved = (await listLiveDraftRecovery(directory, "joined")).find(
    (record) => record.path === "saved.md",
  )!.recordId;
  await expect(
    finishRebuildDrafts(directory, "joined", async () => {
      throw new Error("share-view-rebuild-unfinished");
    }),
  ).rejects.toThrow("share-view-rebuild-unfinished");
  expect(await paths()).toEqual(["open.md", "saved.md"]);
  await finishRebuildDrafts(directory, "joined", async () => [saved]);
  expect(await paths()).toEqual(["open.md"]);
});

it("lists typing kept for workspaces no longer listed, and removes one record only for its workspace", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dohc-kept-typing-"));
  directories.push(directory);
  const update = new Uint8Array([0, 0]);
  await writeTypingCheckpoint(directory, {
    version: 2,
    checkpointId: "joining",
    workspaceId: "removed",
    versionId: "main",
    objectId: "object",
    path: "plan.txt",
    expectedClaimId: null,
    expectedStateVectorSha256: "a".repeat(64),
    expectedDiskSha256: null,
    text: "typed while joining",
    updateBase64: Buffer.from(update).toString("base64"),
    admittedBaseBase64: Buffer.from(update).toString("base64"),
    updates: [],
  });
  await preserveLiveDraft(directory, "removed", {
    path: "notes.txt",
    objectId: "notes",
    contentKind: "plaintext",
    text: "set aside",
    update,
  });
  await preserveLiveDraft(directory, "listed", {
    path: "a.txt",
    objectId: "object",
    contentKind: "plaintext",
    text: "still listed",
    update,
  });
  await preserveLiveDraft(directory, "Not An Id", {
    path: "b.txt",
    objectId: "b",
    contentKind: "plaintext",
    text: "unnamed",
    update,
  });
  const kept = await listKeptTyping(directory, (workspaceId) => workspaceId === "listed");
  expect(
    kept
      .map(({ workspaceId, path, text }) => ({ workspaceId, path, text }))
      .sort((a, b) => a.path.localeCompare(b.path)),
  ).toEqual([
    { workspaceId: "removed", path: "notes.txt", text: "set aside" },
    { workspaceId: "removed", path: "plan.txt", text: "typed while joining" },
  ]);
  const [listedRecord] = await listLiveDraftRecovery(directory, "listed");
  await expect(removeKeptTyping(directory, "removed", listedRecord!.recordId)).rejects.toThrow();
  expect(await listLiveDraftRecovery(directory, "listed")).toEqual([listedRecord]);
  const plan = kept.find((record) => record.path === "plan.txt")!;
  await removeKeptTyping(directory, "removed", plan.recordId);
  expect(
    (await listKeptTyping(directory, (workspaceId) => workspaceId === "listed")).map(
      (record) => record.path,
    ),
  ).toEqual(["notes.txt"]);
  await removeKeptTyping(directory, "removed", plan.recordId);
  // An interrupted rewrite of a checkpoint shares its record id. Only the
  // saved record lists, so a dismissal deletes exactly the text it showed,
  // and the interrupted write stays for the store's own recovery.
  await writeTypingCheckpoint(directory, {
    version: 2,
    checkpointId: "rewritten",
    workspaceId: "removed",
    versionId: "main",
    objectId: "object",
    path: "draft.txt",
    expectedClaimId: null,
    expectedStateVectorSha256: "a".repeat(64),
    expectedDiskSha256: null,
    text: "saved",
    updateBase64: Buffer.from(update).toString("base64"),
    admittedBaseBase64: Buffer.from(update).toString("base64"),
    updates: [],
  });
  const saved = (await listKeptTyping(directory, (workspaceId) => workspaceId === "listed")).find(
    (record) => record.path === "draft.txt",
  )!;
  const interrupted = join(directory, `${saved.recordId}.json.interrupted.tmp`);
  await writeFile(
    interrupted,
    (await readFile(join(directory, `${saved.recordId}.json`), "utf8")).replace(
      '"saved"',
      '"newer"',
    ),
  );
  const listed = (
    await listKeptTyping(directory, (workspaceId) => workspaceId === "listed")
  ).filter((record) => record.path === "draft.txt");
  expect(listed.map((record) => record.text)).toEqual(["saved"]);
  await removeKeptTyping(directory, "removed", saved.recordId);
  expect(await readFile(interrupted, "utf8")).toContain('"newer"');
  expect(await listKeptTyping(join(directory, "absent"), () => false)).toEqual([]);
});

it("lists and discards only set-aside drafts while pending typing checkpoints still protect the file and workspace", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dohc-mixed-recovery-"));
  directories.push(directory);
  const update = new Uint8Array([0, 0]);
  const checkpoint: OutageTypingCheckpoint = {
    version: 2,
    checkpointId: "pending-session",
    workspaceId: "workspace",
    versionId: "main",
    objectId: "object",
    path: "a.txt",
    expectedClaimId: null,
    expectedStateVectorSha256: "a".repeat(64),
    expectedDiskSha256: null,
    text: "pending typing",
    updateBase64: Buffer.from(update).toString("base64"),
    admittedBaseBase64: Buffer.from(update).toString("base64"),
    updates: [],
  };
  await writeTypingCheckpoint(directory, checkpoint);
  await preserveLiveDraft(directory, "workspace", {
    path: "a.txt",
    objectId: "object",
    contentKind: "plaintext",
    text: "set-aside draft",
    update,
  });
  const [typing] = await readTypingCheckpoints(directory, "workspace");
  const listed = await listLiveDraftRecovery(directory, "workspace");
  expect(listed.map((record) => record.text)).toEqual(["set-aside draft"]);
  expect(
    await removeLiveDraftCopies(
      directory,
      "workspace",
      "object",
      snapshotSha(update),
      Date.now(),
      "a.txt",
      basename(typing!.file, ".json"),
    ),
  ).toEqual(listed);
  expect(await readFile(typing!.file, "utf8")).toBe(typing!.content);
  expect(
    await removeLiveDraftCopies(
      directory,
      "workspace",
      "object",
      snapshotSha(update),
      Date.now(),
      "a.txt",
    ),
  ).toEqual([]);
  expect(await readTypingCheckpoints(directory, "workspace")).toEqual([typing]);
  expect(await hasRetainedLiveDraft(directory, "workspace", "renamed.txt", "object")).toBe(true);
  expect(await hasRetainedLiveDraft(directory, "workspace", "a.txt", "replacement")).toBe(true);
  expect(await hasRetainedLiveDraft(directory, "workspace", "other.txt", "other")).toBe(false);
  expect(await hasRetainedLiveDraft(directory, "other", "a.txt", "object")).toBe(false);
  expect(await hasWorkspaceLiveDrafts(directory, "workspace")).toBe(true);
  expect(await hasWorkspaceLiveDrafts(directory, "other")).toBe(false);
  await removeWorkspaceLiveDrafts(directory, "workspace");
  expect(await readTypingCheckpoints(directory, "workspace")).toEqual([]);
  expect(await hasRetainedLiveDraft(directory, "workspace", "a.txt", "object")).toBe(false);
  expect(await hasWorkspaceLiveDrafts(directory, "workspace")).toBe(false);
});

it.each(["EBUSY"])(
  "reports %s as a read failure and refuses to prove restore safe",
  async (code) => {
    const directory = await mkdtemp(join(tmpdir(), "dohc-recovery-io-"));
    directories.push(directory);
    await preserveLiveDraft(directory, "workspace", {
      path: "a.txt",
      objectId: "object",
      contentKind: "plaintext",
      text: "unseen typing",
      update: new Uint8Array([0, 0]),
    });
    const error = Object.assign(new Error("temporary read failure"), { code });
    vi.mocked(readFile).mockRejectedValue(error);
    await expect(listLiveDraftRecovery(directory, "workspace")).rejects.toBe(error);
    await expect(hasRetainedLiveDraft(directory, "workspace", "a.txt", "object")).rejects.toBe(
      error,
    );
    await expect(
      removeLiveDraftCopies(
        directory,
        "workspace",
        "object",
        snapshotSha(new Uint8Array([0, 0])),
        Date.now(),
        "a.txt",
      ),
    ).rejects.toBe(error);
    expect(await readdir(directory)).toHaveLength(1);
  },
);

it("keeps a complete recovery when a repeated snapshot write fails after partial output", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dohc-atomic-recovery-"));
  directories.push(directory);
  const draft = {
    path: "docs/a.md",
    objectId: "object",
    remoteWorkspaceId: "owner",
    update: new Uint8Array([0, 0]),
  };
  await preserveLiveDraft(directory, "recipient", draft);
  const names = await readdir(directory);
  const original = await readFile(join(directory, names[0]!));
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(writeFile).mockImplementationOnce(async (path, _content, options) => {
    await actual.writeFile(path, "partial", options);
    throw new Error("flush failed");
  });
  await expect(preserveLiveDraft(directory, "recipient", draft)).rejects.toThrow("flush failed");
  expect(await readdir(directory)).toEqual(names);
  expect(await readFile(join(directory, names[0]!))).toEqual(original);
  await preserveLiveDraft(directory, "recipient", draft);
  expect(await readdir(directory)).toEqual(names);
  expect(await readFile(join(directory, names[0]!))).toEqual(original);
});

it("preserves faithful richdoc text and exact CRDT state in a local set-aside draft", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dohc-unsent-recovery-"));
  directories.push(directory);
  const text = "# Plan\n\nTyped **before** terminal refusal.\n";
  const doc = markdownToYDoc(text);
  const projection = yDocToMarkdown(doc);
  try {
    await preserveUnsentLiveDraft(directory, "local-workspace", {
      path: "notes/plan.md",
      objectId: "object",
      contentKind: "richdoc",
      doc,
    });
    const names = await readdir(directory);
    expect(names).toHaveLength(1);
    const stored = JSON.parse(await readFile(join(directory, names[0]!), "utf8"));
    expect(stored).toMatchObject({
      workspaceId: "local-workspace",
      path: "notes/plan.md",
      objectId: "object",
      text: projection,
    });
    expect(stored).not.toHaveProperty("remoteWorkspaceId");
    expect(await listLiveDraftRecovery(directory, "local-workspace")).toEqual([
      expect.objectContaining({ text: projection, objectId: "object" }),
    ]);
    const recovered = new Y.Doc();
    try {
      Y.applyUpdate(recovered, Buffer.from(stored.updateBase64, "base64"));
      expect(yDocToMarkdown(recovered)).toBe(projection);
    } finally {
      recovered.destroy();
    }
  } finally {
    doc.destroy();
  }
});

it("writes sensitive recovery records with owner-only permissions", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dohc-private-recovery-"));
  directories.push(directory);
  await preserveLiveDraft(directory, "workspace", {
    path: "a.md",
    objectId: "object",
    remoteWorkspaceId: "owner",
    update: new Uint8Array([0, 0]),
  });
  expect(vi.mocked(writeFile).mock.calls[0]?.[2]).toMatchObject({
    mode: 0o600,
    flush: true,
    flag: "wx",
  });
  if (process.platform !== "win32")
    expect((await stat(join(directory, (await readdir(directory))[0]!))).mode & 0o777).toBe(0o600);
});

it.each([true])(
  "keeps recovery records until registry removal succeeds: refusal=%s",
  async (refused) => {
    const directory = await mkdtemp(join(tmpdir(), "dohc-forget-confirmed-"));
    directories.push(directory);
    const initial = { workspaceId: "workspace", rootPath: "original-root" };
    let registered: typeof initial | null = initial;
    const owner = createWorkspaceAuthorityOwner({
      findWorkspace: () => registered,
      canonicalizeRoot: (path) => path,
      createState: () => ({}),
    });
    const binding = owner.currentBinding(initial.workspaceId);
    await preserveLiveDraft(directory, initial.workspaceId, {
      path: "a.md",
      objectId: "object",
      remoteWorkspaceId: "owner",
      update: new Uint8Array([0, 0]),
    });
    const names = await readdir(directory);
    const original = await readFile(join(directory, names[0]!));
    const removeDrafts = vi.fn((workspaceId: string) =>
      removeWorkspaceLiveDrafts(directory, workspaceId),
    );
    const removeWorkspace = vi.fn(() => {
      registered = null;
    });
    const removePhysicalWorkspace = createPhysicalWorkspaceRemoval({
      retireBinding: (target, retirement) => owner.retireBinding(target, retirement),
      findWorkspace: () => registered,
      removeWorkspace,
      removeDrafts,
      onError: vi.fn(),
    });
    const removing = removePhysicalWorkspace(binding, () => {
      if (refused) registered = { ...initial, rootPath: "replacement-root" };
    });
    if (refused) {
      await expect(removing).rejects.toThrow(
        "The workspace registry binding changed before removal completed.",
      );
      expect(registered).toEqual({ ...initial, rootPath: "replacement-root" });
      expect(await readdir(directory)).toEqual(names);
      expect(await readFile(join(directory, names[0]!))).toEqual(original);
      expect(removeWorkspace).not.toHaveBeenCalled();
      expect(removeDrafts).not.toHaveBeenCalled();
    } else {
      await removing;
      expect(registered).toBeNull();
      expect(removeWorkspace).toHaveBeenCalledOnce();
      expect(removeDrafts).toHaveBeenCalledExactlyOnceWith(initial.workspaceId);
      expect(removeWorkspace.mock.invocationCallOrder[0]).toBeLessThan(
        removeDrafts.mock.invocationCallOrder[0]!,
      );
      expect(await readdir(directory)).toEqual([]);
    }
  },
);

// A removal and a write of the same draft never overlap: the write renames
// its file before it counts itself, and a removal in that gap would delete
// the text it just wrote.
it("keeps a draft written again while an older write's removal waits", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dohc-draft-order-"));
  directories.push(directory);
  const update = new Uint8Array([0, 0]);
  const draft = {
    path: "a.md",
    objectId: "object",
    contentKind: "plaintext" as const,
    text: "kept",
    update,
  };
  const older = await preserveLiveDraft(directory, "workspace", draft);
  const held = deferredVoid();
  const reached = deferredVoid();
  const actualRm = vi.mocked(rm).getMockImplementation()!;
  vi.mocked(rm).mockImplementation(async (path, options) => {
    if (String(path).endsWith(".tmp")) {
      reached.resolve();
      await held.promise;
    }
    return await actualRm(path, options);
  });
  const writing = preserveLiveDraft(directory, "workspace", draft);
  await reached.promise;
  const removing = removeLiveDraft(directory, older);
  held.resolve();
  expect(await writing).not.toBe(older);
  await expect(removing).resolves.toBe(false);
  expect(
    (await listLiveDraftRecovery(directory, "workspace")).map((record) => record.text),
  ).toEqual(["kept"]);
});

// The checkpoint calls main gives each capture. Typing recovery hears each
// write that lands or fails, and the engine recording the typing. The
// synchronous write runs while the OS ends the session and stays silent. Only
// the checkpoint exactly as written retires, so a newer write stays.
it("tells typing recovery which checkpoint writes landed or failed, and retires only the one written", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dohc-draft-store-typing-"));
  directories.push(directory);
  const heard: string[] = [];
  const store = workspaceDraftStore(directory, "workspace", () => heard.push("drafts"), {
    resolved: (path) => heard.push(`resolved ${path}`),
    failed: (path, error) => heard.push(`failed ${path}: ${(error as Error).message}`),
  });
  const update = Buffer.from(new Uint8Array([0, 0])).toString("base64");
  const checkpoint = (text: string): OutageTypingCheckpoint => ({
    version: 2,
    checkpointId: "session",
    workspaceId: "workspace",
    versionId: "main",
    objectId: "object",
    path: "a.txt",
    expectedClaimId: null,
    expectedStateVectorSha256: "a".repeat(64),
    expectedDiskSha256: null,
    text,
    updateBase64: update,
    admittedBaseBase64: update,
    updates: [],
  });

  await store.writeTypingCheckpoint(checkpoint("first"));
  store.onTypingCheckpointRecovered("a.txt");
  expect(heard).toEqual(["resolved a.txt", "resolved a.txt"]);

  vi.mocked(writeFile).mockRejectedValueOnce(new Error("disk full"));
  await expect(store.writeTypingCheckpoint(checkpoint("refused"))).rejects.toThrow("disk full");
  expect(heard.at(-1)).toBe("failed a.txt: disk full");

  store.writeTypingCheckpointSync(checkpoint("at session end"));
  expect(heard).toHaveLength(3);
  const texts = async () =>
    (await readTypingCheckpoints(directory, "workspace")).map((row) => row.checkpoint.text);
  expect(await texts()).toEqual(["at session end"]);

  await store.retireTypingCheckpoint(checkpoint("first"));
  expect(await texts()).toEqual(["at session end"]);
  // Reading a folder fails on every platform.
  const unread = join(directory, `${"0".repeat(64)}.json`);
  await mkdir(unread);
  await expect(store.retireTypingCheckpoint(checkpoint("first"))).rejects.toThrow();
  await rm(unread, { recursive: true });
  await store.retireTypingCheckpoint(checkpoint("at session end"));
  expect(await texts()).toEqual([]);
});

function deferredVoid() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
