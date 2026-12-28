import { createHash } from "node:crypto";
import { mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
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
  listInboxItems,
  moveInboxItem,
  type InboxOperationLike,
  type WorkspaceInboxHost,
} from "./workspaceInbox";
import { createTestScratch } from "./testTemp";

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

  it("keeps outside saves to the schema and note when a failed add is retried", async () => {
    const { rootPath, operation, host } = await makeWorkspace();
    const schema = join(rootPath, INBOX_SCHEMA_PATH);
    const write = host.capture.writeAuthoredFile;
    const failure = new Error("Note write failed");
    let original = "";
    host.capture.writeAuthoredFile = async (...args) => {
      if (args[0] === schema) return write(...args);
      original = args[0];
      await writeFile(schema, "name: Personal\n");
      await writeFile(original, "Outside note", { flag: "wx" });
      throw failure;
    };

    const add = () => addInboxItem(operation, { title: "Receipts" }, personAuthor, "cli", host);
    await expect(add()).rejects.toBe(failure);
    host.capture.writeAuthoredFile = write;
    const retry = await add();
    expect(retry.createdInbox).toBe(false);
    expect(await readFile(join(rootPath, retry.path), "utf8")).toContain("Title: Receipts");
    expect(host.onChanged).toHaveBeenCalledExactlyOnceWith([retry.path]);
    expect(await readFile(original, "utf8")).toBe("Outside note");
    expect(await readFile(schema, "utf8")).toBe("name: Personal\n");
  });

  it("restores the note and leaves the target untouched when Incoming/files is a symlink", async () => {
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

    const note = join(rootPath, INBOX_COLLECTION_PATH, "trick.md");
    const markdown =
      "---\nid: rec_aaaaaaaaaaaaaaaaaaaaaaaaaa\nTitle: Trick\nStatus: New\nAttachment: Incoming/files/important.txt\n---\n\n[important](files/important.txt)\n";
    await writeFile(note, markdown);
    await expect(
      moveInboxItem(
        operation,
        { item: "Incoming/trick.md", targetFolder: "Projects" },
        personAuthor,
        host,
      ),
    ).rejects.toThrow(/not a real folder|symbolic link|outside/i);
    expect(await readFile(note, "utf8")).toBe(markdown);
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
