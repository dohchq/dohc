import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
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
import { createTestScratch } from "./testTemp";

// Simulate a separate editor winning the gap before the filesystem changes a name.
let beforeRemove: ((path: unknown) => Promise<void>) | undefined;
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    async unlink(path: string) {
      await beforeRemove?.(path);
      return fs.unlink(path);
    },
    async rename(from: string, to: string) {
      await beforeRemove?.(from);
      return fs.rename(from, to);
    },
  };
});

const personAuthor: Extract<MomentWriteAuthor, { kind: "human" }> = {
  kind: "human",
  humanId: "user-1",
};

async function makeWorkspace(overrides?: Partial<InboxOperationLike["workspace"]>) {
  const rootPath = await createTestScratch("dohc-inbox-test-");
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
        if (options?.expectedContentHash !== undefined) throw new Error("Unexpected Inbox rewrite");
        await mkdir(dirname(absolutePath), { recursive: true });
        await writeFile(absolutePath, content, options?.createOnly ? { flag: "wx" } : undefined);
        return {
          materializeOutcome: "applied",
          objectId: `obj-${createHash("sha256").update(absolutePath).digest("hex").slice(0, 8)}`,
          momentId: `mom-${createHash("sha256").update(absolutePath).digest("hex").slice(0, 8)}`,
          deduped: false,
        };
      },
      openRecordSession: async () => {
        throw new Error("Unexpected Inbox record session");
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
    },
    registeredRoots: () => [rootPath],
    onChanged: vi.fn(),
  };
  return { rootPath, operation, host };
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

  it("starts the bounded disk fallback with the newest dated filenames", async () => {
    const { rootPath, operation, host } = await makeWorkspace();
    await mkdir(join(rootPath, INBOX_COLLECTION_PATH));
    await writeFile(join(rootPath, INBOX_SCHEMA_PATH), "name: Incoming\n");
    for (let i = 0; i <= 250; i++) {
      const date = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
      await writeFile(
        join(rootPath, INBOX_COLLECTION_PATH, date + ".md"),
        "---\nTitle: " + i + "th\nStatus: " + (i === 0 ? "New" : "Archived") + "\n---\n",
      );
    }
    const listed = await listInboxItems(operation.workspace, { limit: 1 }, host);
    expect(listed.items[0]?.title).toBe("250th");
    expect(listed.hasMore).toBe(true);
    expect(await listInboxItems(operation.workspace, { status: "New" }, host)).toEqual({
      exists: true,
      items: [],
      hasMore: true,
    });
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
    const externalDir = await createTestScratch("dohc-drop-src-");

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

  it("rolls back only unchanged files and names the outside edits after a failed capture", async () => {
    const { rootPath, operation, host } = await makeWorkspace();
    const source = await createTestScratch("inbox-source-");
    const names = ["edited.txt", "replaced.txt", "untouched.txt", "last.txt"];
    const pickedPaths = names.map((name) => join(source, name));
    for (const path of pickedPaths) await writeFile(path, "sent");
    const files = join(rootPath, INBOX_FILES_DIR);
    const edited = join(files, "edited.txt");
    const replaced = join(files, "replaced.txt");
    const schema = join(rootPath, INBOX_SCHEMA_PATH);
    const write = host.capture.writeAuthoredFile;
    host.capture.writeAuthoredFile = async (...args) => {
      if (args[0] === join(files, "last.txt")) {
        // A different file, even though its bytes are identical.
        await writeFile(join(rootPath, "replacement"), "sent");
        await rename(join(rootPath, "replacement"), replaced);
        await writeFile(schema, "name: Personal\n");
        throw new Error("Last attachment failed");
      }
      const result = await write(...args);
      // A save can even land before the engine's reply reaches the caller.
      if (args[0] === edited) await writeFile(edited, "mine");
      return result;
    };

    const failure = await captureFilesToInbox(
      operation,
      { title: "Receipts", pickedPaths },
      personAuthor,
      host,
    ).catch((error: Error) => error.message);
    expect(await readFile(edited, "utf8")).toBe("mine");
    expect(await readFile(replaced, "utf8")).toBe("sent");
    expect(await readFile(schema, "utf8")).toBe("name: Personal\n");
    await expect(lstat(join(files, "untouched.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    for (const detail of [
      "Last attachment failed",
      "edited.txt",
      "replaced.txt",
      INBOX_SCHEMA_PATH,
    ])
      expect(failure).toContain(detail);
  });

  it("does not follow a redirected attachment folder during rollback or strand it without a schema", async () => {
    const { rootPath, operation, host } = await makeWorkspace();
    const folder = join(rootPath, INBOX_FILES_DIR);
    const moved = join(rootPath, "Moved");
    const write = host.capture.writeAuthoredFile;
    host.capture.writeAuthoredFile = async (...args) => {
      if (args[0].endsWith(".md")) {
        await rename(folder, moved);
        await symlink(moved, folder, "junction");
        throw new Error("Note failed");
      }
      return write(...args);
    };
    const picked = join(await createTestScratch("inbox-source-"), "file.txt");
    await writeFile(picked, "original");
    await expect(
      captureFilesToInbox(operation, { pickedPaths: [picked] }, personAuthor, host),
    ).rejects.toThrow("Note failed");
    expect(await readFile(join(moved, "file.txt"), "utf8")).toBe("original");
    expect(await readFile(join(rootPath, INBOX_SCHEMA_PATH), "utf8")).toContain("name: Incoming");
  });

  it("keeps a new schema version that arrives during rollback", async ({ onTestFinished }) => {
    const { rootPath, operation, host } = await makeWorkspace();
    const schema = join(rootPath, INBOX_SCHEMA_PATH);
    const write = host.capture.writeAuthoredFile;
    host.capture.writeAuthoredFile = async (...args) => {
      if (args[0] === schema) return write(...args);
      beforeRemove = async (path) => {
        if (path !== schema) return;
        beforeRemove = undefined;
        await writeFile(schema, "name: Saved by editor\n");
      };
      throw new Error("Note refused");
    };
    onTestFinished(() => {
      beforeRemove = undefined;
    });
    await expect(
      captureFilesToInbox(operation, { title: "Receipt" }, personAuthor, host),
    ).rejects.toThrow("Note refused");
    expect(await readFile(schema, "utf8")).toBe("name: Saved by editor\n");
  });

  it("removes an unchanged new batch and schema when a later note fails", async () => {
    const { rootPath, operation, host } = await makeWorkspace();
    const write = host.capture.writeAuthoredFile;
    let notes = 0;
    host.capture.writeAuthoredFile = async (...args) => {
      if (args[0].endsWith(".md") && ++notes === 2) throw new Error("Second note failed");
      return write(...args);
    };
    const pastedImages = ["first.png", "second.png"].map((name) => ({
      name,
      mimeType: "image/png" as const,
      bytesBase64: Buffer.from([0x89, 0, 0x50]).toString("base64"),
    }));
    await expect(
      captureFilesToInbox(operation, { pastedImages }, personAuthor, host),
    ).rejects.toThrow("Second note failed");
    await expect(lstat(join(rootPath, INBOX_COLLECTION_PATH))).rejects.toMatchObject({
      code: "ENOENT",
    });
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

    await symlink(join(rootPath, "Projects"), join(rootPath, INBOX_FILES_DIR), "junction");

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

  it.each([
    { name: "read-only workspaces", overrides: { readOnly: true } },
    { name: "received share views", overrides: { shareView: { shareId: "s1" } } },
  ])("refuses $name at every entry point", async ({ overrides }) => {
    const { operation, host } = await makeWorkspace(overrides);
    await expect(listInboxItems(operation.workspace, {}, host)).rejects.toThrow(
      /owning writable workspace/,
    );
    await expect(
      addInboxItem(operation, { title: "Blocked" }, personAuthor, "capture", host),
    ).rejects.toThrow(/owning writable workspace/);
    await expect(
      archiveInboxItem(operation, { item: "Incoming/a.md" }, personAuthor, personAuthor, host),
    ).rejects.toThrow(/owning writable workspace/);
    await expect(
      moveInboxItem(operation, { item: "Incoming/a.md", targetFolder: "" }, personAuthor, host),
    ).rejects.toThrow(/owning writable workspace/);
  });
});
