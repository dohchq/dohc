import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import type { MomentWriteAuthor } from "@dohc/workspace-contracts/engine";
import {
  INBOX_COLLECTION_PATH,
  INBOX_FILES_DIR,
  INBOX_SCHEMA_PATH,
} from "@dohc/workspace-contracts/inbox";
import {
  addInboxItem,
  archiveInboxItem,
  captureFilesToInbox,
  listInboxItems,
  moveInboxItem,
  undoMoveInboxItem,
  type InboxOperationLike,
  type WorkspaceInboxHost,
} from "./workspaceInbox";
import { AuthoredTextChangedError } from "./workspaceEngineCapture";

vi.mock("electron", () => ({
  app: { isPackaged: false },
  dialog: {
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
  },
}));

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

const personAuthor: Extract<MomentWriteAuthor, { kind: "human" }> = {
  kind: "human",
  humanId: "user-1",
};

async function makeWorkspace(overrides?: Partial<InboxOperationLike["workspace"]>) {
  const rootPath = await mkdtemp(join(tmpdir(), "dohc-inbox-test-"));
  tempDirs.push(rootPath);
  const movedOps: Array<{ fromPath: string; toPath: string; operationId: string }> = [];
  const operation: InboxOperationLike = {
    workspace: {
      workspaceId: "ws-inbox-1",
      rootPath,
      ...overrides,
    },
    signal: new AbortController().signal,
    assertCurrent: () => undefined,
  };
  const host: WorkspaceInboxHost = {
    capture: {
      writeAuthoredFile: async (absolutePath, content, _author, options) => {
        if (options?.expectedContentHash !== undefined) {
          const existing = await readFile(absolutePath, "utf8");
          const actualHash = createHash("sha256").update(existing, "utf8").digest("hex");
          if (actualHash !== options.expectedContentHash) {
            throw new AuthoredTextChangedError(absolutePath);
          }
        }
        await mkdir(dirname(absolutePath), { recursive: true });
        await writeFile(absolutePath, content, options?.createOnly ? { flag: "wx" } : undefined);
        return {
          resolvedAbsolutePath: absolutePath,
          materializeOutcome: "applied",
          objectId: `obj-${createHash("sha256").update(absolutePath).digest("hex").slice(0, 8)}`,
          momentId: `mom-${createHash("sha256").update(absolutePath).digest("hex").slice(0, 8)}`,
          deduped: false,
        };
      },
      openRecordSession: async (relativePath) => {
        const absolutePath = join(rootPath, relativePath);
        const markdown = await readFile(absolutePath, "utf8");
        const doc = markdownToYDoc(markdown);
        return {
          applyDecidedLocalUpdate: async (decide, onArmed) => {
            onArmed();
            const update = decide(doc);
            if (!update) return false;
            Y.applyUpdate(doc, update);
            return true;
          },
          settleNow: async () => {
            await writeFile(absolutePath, yDocToMarkdown(doc), "utf8");
          },
          close: async () => {
            doc.destroy();
          },
        };
      },
    },
    withAdapter: async () => null,
    onCaptureSettled: () => () => undefined,
    moveFile: async ({ fromPath, toPath }) => {
      const fromAbs = join(rootPath, fromPath);
      const toAbs = join(rootPath, toPath);
      await mkdir(dirname(toAbs), { recursive: true });
      await rename(fromAbs, toAbs);
      const operationId = `dohc-operation:11111111-1111-4111-8111-${String(movedOps.length + 1).padStart(12, "0")}`;
      movedOps.push({ fromPath, toPath, operationId });
      return { fromPath, toPath, operationId };
    },
    undoOperation: async (operationId) => {
      const found = movedOps.find((entry) => entry.operationId === operationId);
      if (!found) throw new Error(`Unknown operation ${operationId}`);
      await mkdir(dirname(join(rootPath, found.fromPath)), { recursive: true });
      await rename(join(rootPath, found.toPath), join(rootPath, found.fromPath));
      return [];
    },
    registeredRoots: () => [rootPath],
    onChanged: vi.fn(),
  };
  return { rootPath, operation, host, movedOps };
}

describe("workspaceInbox", () => {
  it("lazily creates Inbox/collection.yaml on first add and lists captured items", async () => {
    const { rootPath, operation, host } = await makeWorkspace();
    const added = await addInboxItem(
      operation,
      {
        title: "Read spec",
        url: "https://example.com/spec",
        body: "Check sections 2 and 3.",
      },
      personAuthor,
      "capture",
      host,
    );
    expect(added.createdInbox).toBe(true);
    expect(added.path).toMatch(/^Inbox\/\d{4}-\d{2}-\d{2}-read-spec\.md$/);
    expect(added.recordId).toMatch(/^rec_[a-z2-7]{26}$/);

    const schema = await readFile(join(rootPath, INBOX_SCHEMA_PATH), "utf8");
    expect(schema).toContain("name: Inbox");

    const listed = await listInboxItems(operation.workspace, { status: "New" }, host);
    expect(listed.exists).toBe(true);
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]).toMatchObject({
      id: added.recordId,
      path: added.path,
      title: "Read spec",
      status: "New",
      source: "capture",
      kind: "link",
      url: "https://example.com/spec",
    });

    const second = await addInboxItem(
      operation,
      { title: "Read spec", body: "Duplicate slug" },
      personAuthor,
      "cli",
      host,
    );
    expect(second.createdInbox).toBe(false);
    expect(second.path).not.toBe(added.path);
  });

  it("refuses .env files, secret ancestor directories, and nested .env.* before copying bytes or creating Inbox", async () => {
    const { rootPath, operation, host } = await makeWorkspace();
    const externalDir = await mkdtemp(join(tmpdir(), "dohc-drop-src-"));
    tempDirs.push(externalDir);

    const envFile = join(externalDir, ".env");
    await writeFile(envFile, "API_KEY=super-secret-value\n", "utf8");
    const secretDir = join(externalDir, ".env.production");
    await mkdir(secretDir, { recursive: true });
    const fileUnderSecretDir = join(secretDir, "notes.txt");
    await writeFile(fileUnderSecretDir, "PROD_SECRET=123\n", "utf8");

    const nestedFolder = join(externalDir, "bundle");
    await mkdir(join(nestedFolder, "config", ".env"), { recursive: true });
    await writeFile(join(nestedFolder, "config", ".env.production"), "DB_PASS=nope\n", "utf8");
    await writeFile(join(nestedFolder, "config", ".env", "inner.txt"), "INNER_SECRET=1\n", "utf8");
    await writeFile(join(nestedFolder, "receipt.txt"), "Lunch $12\n", "utf8");

    // Dropping ONLY .env or a file inside .env.production/ must NOT lazily create Inbox/.
    const onlySecret = await captureFilesToInbox(
      operation,
      { droppedPaths: [envFile, fileUnderSecretDir] },
      personAuthor,
      host,
    );
    expect(onlySecret.createdInbox).toBe(false);
    expect(onlySecret.items).toEqual([]);
    expect(onlySecret.skipped).toBe(2);
    expect(onlySecret.skippedSources).toEqual([
      { name: ".env", reason: "secret-file" },
      { name: "notes.txt", reason: "secret-file" },
    ]);
    await expect(readFile(join(rootPath, INBOX_SCHEMA_PATH), "utf8")).rejects.toThrow();

    // Picking a file inside a secret ancestor directory is also refused before creating Inbox/.
    const pickedSecret = await captureFilesToInbox(
      operation,
      { pickedPaths: [fileUnderSecretDir] },
      personAuthor,
      host,
    );
    expect(pickedSecret.createdInbox).toBe(false);
    expect(pickedSecret.items).toEqual([]);
    expect(pickedSecret.skippedSources).toEqual([{ name: "notes.txt", reason: "secret-file" }]);
    await expect(readFile(join(rootPath, INBOX_SCHEMA_PATH), "utf8")).rejects.toThrow();

    // Dropping a folder prunes nested secret files & secret directories, capturing only receipt.txt.
    const mixed = await captureFilesToInbox(
      operation,
      { droppedPaths: [nestedFolder] },
      personAuthor,
      host,
    );
    expect(mixed.createdInbox).toBe(true);
    expect(mixed.items).toHaveLength(1);
    expect(mixed.items[0]!.attachments).toEqual([`${INBOX_FILES_DIR}/receipt.txt`]);
    expect(mixed.skippedSources).toContainEqual({
      name: "bundle/config/.env.production",
      reason: "secret-file",
    });
    expect(mixed.skippedSources).toContainEqual({
      name: "bundle/config/.env",
      reason: "secret-file",
    });
    const capturedBytes = await readFile(join(rootPath, INBOX_FILES_DIR, "receipt.txt"), "utf8");
    expect(capturedBytes).toBe("Lunch $12\n");
    await expect(readFile(join(rootPath, INBOX_FILES_DIR, "inner.txt"), "utf8")).rejects.toThrow();
  });

  it("refuses in-workspace symlinks at Inbox or Inbox/files across capture and move", async () => {
    const { rootPath, operation, host } = await makeWorkspace();
    await mkdir(join(rootPath, "Projects"), { recursive: true });
    await writeFile(join(rootPath, "Projects", "important.txt"), "Do not steal\n", "utf8");
    await mkdir(join(rootPath, INBOX_COLLECTION_PATH), { recursive: true });
    await writeFile(
      join(rootPath, INBOX_SCHEMA_PATH),
      "version: 1\nname: Inbox\nfields:\n  Title:\n    type: text\n",
      "utf8",
    );

    let symlinkCreated = false;
    try {
      await symlink(join(rootPath, "Projects"), join(rootPath, INBOX_FILES_DIR), "junction");
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (!symlinkCreated) return;

    const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
    await expect(
      captureFilesToInbox(
        operation,
        {
          title: "Escape attempt",
          pastedImages: [{ name: "escape.png", mimeType: "image/png", bytesBase64: pngBase64 }],
        },
        personAuthor,
        host,
      ),
    ).rejects.toThrow(/not a real folder|symbolic link|outside/i);

    await writeFile(
      join(rootPath, INBOX_COLLECTION_PATH, "trick.md"),
      "---\nid: rec_aaaaaaaaaaaaaaaaaaaaaaaaaa\nTitle: Trick\nStatus: New\nAttachment: Inbox/files/important.txt\n---\n\n[important](files/important.txt)\n",
      "utf8",
    );
    await expect(
      moveInboxItem(
        operation,
        { item: "Inbox/trick.md", targetFolder: "Projects" },
        personAuthor,
        host,
      ),
    ).rejects.toThrow(/not a real folder|symbolic link|outside/i);
    await expect(readFile(join(rootPath, "Projects", "important.txt"), "utf8")).resolves.toBe(
      "Do not steal\n",
    );
  });

  it("archives an Inbox item via live Y.Doc and derives previousStatus from live canonical state", async () => {
    const { rootPath, operation, host } = await makeWorkspace();
    const added = await addInboxItem(
      operation,
      { title: "Old receipt", body: "Done" },
      personAuthor,
      "capture",
      host,
    );

    // Simulate a live Y.Doc whose canonical Status is already "Filed" even though on-disk Markdown still says "New".
    const liveHost: WorkspaceInboxHost = {
      ...host,
      capture: {
        ...host.capture,
        openRecordSession: async (relativePath) => {
          const absolutePath = join(rootPath, relativePath);
          const markdown = (await readFile(absolutePath, "utf8")).replace(
            "Status: New",
            "Status: Filed",
          );
          const doc = markdownToYDoc(markdown);
          return {
            applyDecidedLocalUpdate: async (decide, onArmed) => {
              onArmed();
              const update = decide(doc);
              if (!update) return false;
              Y.applyUpdate(doc, update);
              return true;
            },
            settleNow: async () => {
              await writeFile(absolutePath, yDocToMarkdown(doc), "utf8");
            },
            close: async () => {
              doc.destroy();
            },
          };
        },
      },
    };

    const archived = await archiveInboxItem(
      operation,
      { item: added.path },
      personAuthor,
      personAuthor,
      liveHost,
    );
    expect(archived).toEqual({ path: added.path, previousStatus: "Filed", changed: true });

    const noteText = await readFile(join(rootPath, added.path), "utf8");
    expect(noteText).toContain("Status: Archived");

    // Re-archiving an already Archived record reports changed: false.
    const again = await archiveInboxItem(
      operation,
      { item: added.path },
      personAuthor,
      personAuthor,
      host,
    );
    expect(again).toEqual({ path: added.path, previousStatus: "Archived", changed: false });
  });

  it("moves all attachments, rewrites moved note links, and rolls back if any move fails", async () => {
    const { rootPath, operation, host } = await makeWorkspace();
    await mkdir(join(rootPath, "Projects"), { recursive: true });
    const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
    const captured = await captureFilesToInbox(
      operation,
      {
        title: "Invoice bundle",
        body: "Two attachments",
        pastedImages: [
          { name: "front.png", mimeType: "image/png", bytesBase64: pngBase64 },
          { name: "back.png", mimeType: "image/png", bytesBase64: pngBase64 },
        ],
      },
      personAuthor,
      host,
    );
    const item = captured.items[0]!;
    expect(item.attachments).toHaveLength(2);

    // If moving the second attachment fails, the first attachment and note are rolled back and stay in Inbox/.
    let moveCount = 0;
    const failingMoveHost: WorkspaceInboxHost = {
      ...host,
      moveFile: async (moveInput) => {
        moveCount += 1;
        if (moveCount === 3) {
          throw new Error("History excludes this attachment");
        }
        return host.moveFile(moveInput);
      },
    };
    await expect(
      moveInboxItem(
        operation,
        { item: item.path, targetFolder: "Projects" },
        personAuthor,
        failingMoveHost,
      ),
    ).rejects.toThrow(/History excludes this attachment/);
    await expect(readFile(join(rootPath, item.path), "utf8")).resolves.toContain("Invoice bundle");
    await expect(readFile(join(rootPath, item.attachments[0]!))).resolves.toBeTruthy();
    await expect(readFile(join(rootPath, item.attachments[1]!))).resolves.toBeTruthy();

    // Now perform the move cleanly: BOTH attachments move and note links + Attachment frontmatter are rewritten.
    const moved = await moveInboxItem(
      operation,
      { item: item.path, targetFolder: "Projects" },
      personAuthor,
      host,
    );
    expect(moved.fromPath).toBe(item.path);
    expect(moved.toPath).toMatch(/^Projects\/\d{4}-\d{2}-\d{2}-invoice-bundle\.md$/);
    expect(moved.operationId).toMatch(/^dohc-operation:/);
    expect(moved.attachments).toHaveLength(2);

    const movedNoteText = await readFile(join(rootPath, moved.toPath), "utf8");
    const firstLeaf = moved.attachments[0]!.toPath.split("/").at(-1)!;
    const secondLeaf = moved.attachments[1]!.toPath.split("/").at(-1)!;
    expect(movedNoteText).toContain(`Attachment: ${moved.attachments[0]!.toPath}`);
    expect(movedNoteText).toContain(`![front.png](${firstLeaf})`);
    expect(movedNoteText).toContain(`![back.png](${secondLeaf})`);
    expect(movedNoteText).not.toContain("(files/");

    // Refuses moving into Inbox/ or shared-with-me/.
    const another = await addInboxItem(operation, { title: "Stay" }, personAuthor, "cli", host);
    await expect(
      moveInboxItem(
        operation,
        { item: another.path, targetFolder: INBOX_COLLECTION_PATH },
        personAuthor,
        host,
      ),
    ).rejects.toThrow(/outside Inbox/);
    await expect(
      moveInboxItem(
        operation,
        { item: another.path, targetFolder: "shared-with-me/team" },
        personAuthor,
        host,
      ),
    ).rejects.toThrow(/shared-with-me/);
  });

  it("refuses read-only workspaces and received share views at every entry point", async () => {
    const readOnly = await makeWorkspace({ readOnly: true });
    await expect(listInboxItems(readOnly.operation.workspace, {}, readOnly.host)).rejects.toThrow(
      /owning writable workspace/,
    );
    await expect(
      addInboxItem(
        readOnly.operation,
        { title: "Blocked" },
        personAuthor,
        "capture",
        readOnly.host,
      ),
    ).rejects.toThrow(/owning writable workspace/);
    await expect(
      archiveInboxItem(
        readOnly.operation,
        { item: "Inbox/a.md" },
        personAuthor,
        personAuthor,
        readOnly.host,
      ),
    ).rejects.toThrow(/owning writable workspace/);
    await expect(
      moveInboxItem(
        readOnly.operation,
        { item: "Inbox/a.md", targetFolder: "" },
        personAuthor,
        readOnly.host,
      ),
    ).rejects.toThrow(/owning writable workspace/);

    const shared = await makeWorkspace({ shareView: { shareId: "s1" } });
    await expect(listInboxItems(shared.operation.workspace, {}, shared.host)).rejects.toThrow(
      /owning writable workspace/,
    );
    await expect(
      addInboxItem(shared.operation, { title: "Blocked" }, personAuthor, "capture", shared.host),
    ).rejects.toThrow(/owning writable workspace/);
    await expect(
      archiveInboxItem(
        shared.operation,
        { item: "Inbox/a.md" },
        personAuthor,
        personAuthor,
        shared.host,
      ),
    ).rejects.toThrow(/owning writable workspace/);
    await expect(
      moveInboxItem(
        shared.operation,
        { item: "Inbox/a.md", targetFolder: "" },
        personAuthor,
        shared.host,
      ),
    ).rejects.toThrow(/owning writable workspace/);
  });

  it("rolls back earlier committed items when a multi-file capture fails mid-batch and rebases ordinary relative links on Move/Undo", async () => {
    const { rootPath, operation, host } = await makeWorkspace();
    const externalDir = await mkdtemp(join(tmpdir(), "dohc-drop-rollback-"));
    tempDirs.push(externalDir);
    const firstFile = join(externalDir, "first.txt");
    const secondFile = join(externalDir, "second.txt");
    await writeFile(firstFile, "first content\n", "utf8");
    await writeFile(secondFile, "second content\n", "utf8");

    let failOnFourthWrite = true;
    let writeCount = 0;
    const flakyHost: WorkspaceInboxHost = {
      ...host,
      capture: {
        ...host.capture,
        writeAuthoredFile: async (absPath, content, author, opts) => {
          writeCount += 1;
          // 1: Inbox/collection.yaml, 2: first.txt, 3: first note, 4: second.txt (or second note)
          if (failOnFourthWrite && writeCount === 4) {
            failOnFourthWrite = false;
            throw new Error("Simulated disk failure on second file");
          }
          return host.capture.writeAuthoredFile(absPath, content, author, opts);
        },
      },
    };

    await expect(
      captureFilesToInbox(
        operation,
        { droppedPaths: [firstFile, secondFile] },
        personAuthor,
        flakyHost,
      ),
    ).rejects.toThrow(/Simulated disk failure on second file/);

    // Earlier item and newly created Inbox schema were rolled back cleanly.
    const afterFailure = await listInboxItems(operation.workspace, {}, host);
    expect(afterFailure).toEqual({ exists: false, items: [], hasMore: false });

    // Retrying the same selection creates exactly 2 items with zero duplicates.
    const retried = await captureFilesToInbox(
      operation,
      { droppedPaths: [firstFile, secondFile] },
      personAuthor,
      host,
    );
    expect(retried.items).toHaveLength(2);
    expect(retried.createdInbox).toBe(true);

    // Moving a note with ordinary relative Markdown links (and no attachments) rebases and restores them on Undo.
    const noteWithLink = await addInboxItem(
      operation,
      { title: "Brief pointer", body: "Check [Brief](../Docs/brief.md#q4) for details." },
      personAuthor,
      "capture",
      host,
    );
    const movedToRoot = await moveInboxItem(
      operation,
      { item: noteWithLink.path, targetFolder: "" },
      personAuthor,
      host,
    );
    expect(await readFile(join(rootPath, movedToRoot.toPath), "utf8")).toContain(
      "Check [Brief](Docs/brief.md#q4) for details.",
    );
    await undoMoveInboxItem(
      operation,
      {
        fromPath: movedToRoot.fromPath,
        toPath: movedToRoot.toPath,
        operationId: movedToRoot.operationId,
        attachments: movedToRoot.attachments,
      },
      personAuthor,
      host,
    );
    expect(await readFile(join(rootPath, movedToRoot.fromPath), "utf8")).toContain(
      "Check [Brief](../Docs/brief.md#q4) for details.",
    );
  });

  it("undoes a move whose History undo leaves other pages' links, and rolls back when a moved file stays", async () => {
    const { rootPath, operation, host, movedOps } = await makeWorkspace();
    await mkdir(join(rootPath, "Docs"), { recursive: true });
    const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
    const captured = await captureFilesToInbox(
      operation,
      {
        title: "Trip",
        pastedImages: [
          { name: "train.png", mimeType: "image/png", bytesBase64: pngBase64 },
          { name: "map.png", mimeType: "image/png", bytesBase64: pngBase64 },
        ],
      },
      personAuthor,
      host,
    );
    const item = captured.items[0]!;
    const linkWarning = "dohc could not restore links in index.md. Update those links yourself.";
    const exists = (path: string) =>
      readFile(join(rootPath, path)).then(
        () => true,
        () => false,
      );
    const move = () =>
      moveInboxItem(operation, { item: item.path, targetFolder: "Docs" }, personAuthor, host);
    // History puts each file back, and reports a page whose links it could not
    // restore. With `stays`, it leaves that move's file where it was moved.
    const undoHost = (stays?: string): WorkspaceInboxHost => ({
      ...host,
      undoOperation: async (operationId) => {
        const step = movedOps.find((entry) => entry.operationId === operationId)!;
        if (step.toPath === stays) {
          return [{ path: step.toPath, reason: "dohc could not restore this file." }];
        }
        await rename(join(rootPath, step.toPath), join(rootPath, step.fromPath));
        return [{ path: "index.md", reason: linkWarning }];
      },
    });

    const moved = await move();
    expect(moved.attachments).toHaveLength(2);
    const undone = await undoMoveInboxItem(operation, moved, personAuthor, undoHost());
    expect(undone).toEqual({ ok: true, warnings: [linkWarning] });
    for (const path of [item.path, ...item.attachments]) expect(await exists(path)).toBe(true);
    expect(await readFile(join(rootPath, item.path), "utf8")).toContain("(files/");

    // The first attachment is undone last. Its file stays moved, so the note
    // and the other attachment, already back, return to Docs.
    const again = await move();
    await expect(
      undoMoveInboxItem(operation, again, personAuthor, undoHost(again.attachments[0]!.toPath)),
    ).rejects.toThrow("dohc could not restore this file.");
    for (const path of [again.toPath, ...again.attachments.map((entry) => entry.toPath)]) {
      expect(await exists(path)).toBe(true);
    }
    expect(await exists(item.path)).toBe(false);

    // An occupied old path refuses before anything moves.
    await writeFile(join(rootPath, item.attachments[1]!), "someone else");
    await expect(undoMoveInboxItem(operation, again, personAuthor, undoHost())).rejects.toThrow(
      /now occupies the old path/,
    );
    expect(await exists(again.toPath)).toBe(true);
  });
});
