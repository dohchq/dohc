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
  it("lazily creates Incoming/collection.yaml on first add and lists captured items", async () => {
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
    expect(added.path).toMatch(/^Incoming\/\d{4}-\d{2}-\d{2}-read-spec\.md$/);
    expect(added.recordId).toMatch(/^rec_[a-z2-7]{26}$/);

    const schema = await readFile(join(rootPath, INBOX_SCHEMA_PATH), "utf8");
    expect(schema).toContain("name: Incoming");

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

  it("leaves an Inbox folder from before the rename alone and adds to Incoming", async () => {
    const { rootPath, operation, host } = await makeWorkspace();
    const oldSchema = "version: 1\nname: Inbox\nfields:\n  Title:\n    type: text\n";
    await mkdir(join(rootPath, "Inbox"), { recursive: true });
    await writeFile(join(rootPath, "Inbox", "collection.yaml"), oldSchema);
    await writeFile(join(rootPath, "Inbox", "old.md"), "---\nTitle: Old\nStatus: New\n---\n");

    const added = await addInboxItem(operation, { title: "New note" }, personAuthor, "cli", host);

    expect(added.path).toMatch(/^Incoming\/\d{4}-\d{2}-\d{2}-new-note\.md$/);
    expect(await readFile(join(rootPath, "Incoming", "collection.yaml"), "utf8")).toContain(
      "name: Incoming",
    );
    expect(await readFile(join(rootPath, "Inbox", "collection.yaml"), "utf8")).toBe(oldSchema);
    expect(await readFile(join(rootPath, "Inbox", "old.md"), "utf8")).toContain("Title: Old");
    const listed = await listInboxItems(operation.workspace, {}, host);
    expect(listed.items.map((item) => item.path)).toEqual([added.path]);
  });

  it("refuses to turn a person's own Incoming folder into a Collection", async () => {
    const { rootPath, operation, host } = await makeWorkspace();
    await mkdir(join(rootPath, "Incoming"), { recursive: true });
    await writeFile(join(rootPath, "Incoming", "scan.txt"), "mine");

    await expect(
      addInboxItem(operation, { title: "New note" }, personAuthor, "cli", host),
    ).rejects.toThrow(
      "A folder named Incoming already exists and is not a Collection. Rename it, then try again.",
    );
    await expect(readFile(join(rootPath, "Incoming", "collection.yaml"), "utf8")).rejects.toThrow();
  });

  it("refuses .env files, secret ancestor directories, and nested .env.* before copying bytes or creating Incoming", async () => {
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

  it("refuses in-workspace symlinks at Incoming or Incoming/files across capture and move", async () => {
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
      "---\nid: rec_aaaaaaaaaaaaaaaaaaaaaaaaaa\nTitle: Trick\nStatus: New\nAttachment: Incoming/files/important.txt\n---\n\n[important](files/important.txt)\n",
      "utf8",
    );
    await expect(
      moveInboxItem(
        operation,
        { item: "Incoming/trick.md", targetFolder: "Projects" },
        personAuthor,
        host,
      ),
    ).rejects.toThrow(/not a real folder|symbolic link|outside/i);
    await expect(readFile(join(rootPath, "Projects", "important.txt"), "utf8")).resolves.toBe(
      "Do not steal\n",
    );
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
        { item: "Incoming/a.md" },
        personAuthor,
        personAuthor,
        readOnly.host,
      ),
    ).rejects.toThrow(/owning writable workspace/);
    await expect(
      moveInboxItem(
        readOnly.operation,
        { item: "Incoming/a.md", targetFolder: "" },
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
        { item: "Incoming/a.md" },
        personAuthor,
        personAuthor,
        shared.host,
      ),
    ).rejects.toThrow(/owning writable workspace/);
    await expect(
      moveInboxItem(
        shared.operation,
        { item: "Incoming/a.md", targetFolder: "" },
        personAuthor,
        shared.host,
      ),
    ).rejects.toThrow(/owning writable workspace/);
  });
});
