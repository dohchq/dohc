import { createHash } from "node:crypto";
import { mkdir, readFile, rmdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MAX_FILE_WRITE_BYTES } from "@dohc/cli/protocol";
import { VersionedTextStoreError } from "@dohc/workspace-contracts/engine";
import { createTestScratch } from "./testTemp";
import {
  AuthoredTextChangedError,
  HistoryBehindDiskError,
  type WorkspaceEngineCapture,
} from "./workspaceEngineCapture";
import { decodeFileWriteContent, writeWorkspaceFilesAs } from "./workspaceFileWrites";

const author = { kind: "agent", agentId: "Test agent", onBehalfOf: "local", depth: 3 } as const;
const file = (path: string, content = "new") => ({
  path,
  contentBase64: Buffer.from(content).toString("base64"),
});
async function fixture() {
  const rootPath = await createTestScratch("dohc-file-writes-");
  await mkdir(join(rootPath, ".dohc"));
  const operation = {
    workspace: {
      rootPath,
      attachmentId: Symbol(),
      readOnly: false,
      shareView: undefined as unknown,
    },
    state: {},
    signal: new AbortController().signal,
    assertCurrent: vi.fn(),
  };
  const capture = {
    writeAuthoredFile: vi.fn<WorkspaceEngineCapture["writeAuthoredFile"]>(
      async (absolute, content, _author, options) => {
        await options?.beforeWrite?.(absolute);
        await mkdir(dirname(absolute), { recursive: true });
        await writeFile(absolute, content);
        return {
          resolvedAbsolutePath: absolute,
          materializeOutcome: "applied",
          objectId: "object",
          momentId: "moment",
          deduped: false,
        };
      },
    ),
  };
  return {
    rootPath,
    operation,
    capture,
    run: (files: Parameters<typeof writeWorkspaceFilesAs>[1]) =>
      writeWorkspaceFilesAs(operation, files, author, { capture, requestId: "batch" }),
  };
}

describe("workspace file write admission", () => {
  it.each(["file", "link"])("refuses a %s at .dohc in the desktop", async (kind) => {
    const f = await fixture();
    await rmdir(join(f.rootPath, ".dohc"));
    if (kind === "file") await writeFile(join(f.rootPath, ".dohc"), "blocked");
    else {
      const outside = await createTestScratch("dohc-metadata-outside-");
      await symlink(
        outside,
        join(f.rootPath, ".dohc"),
        process.platform === "win32" ? "junction" : "dir",
      );
    }
    expect(await f.run([file("plain.txt")])).toMatchObject({
      ok: false,
      written: [],
      reason: expect.stringContaining("policy directory"),
    });
    expect(f.capture.writeAuthoredFile).not.toHaveBeenCalled();
    await expect(readFile(join(f.rootPath, "plain.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.skipIf(process.platform !== "win32").each(["notes.md.", "build./x"])(
    "refuses Windows alias %s before writing",
    async (path) => {
      const f = await fixture();
      await writeFile(
        join(f.rootPath, ".dohc/files.toml"),
        '[[rule]]\npath = "build/**"\ntracked = false\n',
      );
      expect(await f.run([file("first.txt"), file(path)])).toMatchObject({
        ok: false,
        written: [],
        reason: expect.stringContaining("trailing dots and spaces"),
      });
      expect(f.capture.writeAuthoredFile).not.toHaveBeenCalled();
    },
  );

  it.each(["../escape.txt", ".env", "shared-with-me/a.txt"])(
    "refuses %s before writing the batch",
    async (path) => {
      const f = await fixture();
      expect(await f.run([file("first.txt"), file(path)])).toMatchObject({
        ok: false,
        written: [],
      });
      expect(f.capture.writeAuthoredFile).not.toHaveBeenCalled();
    },
  );

  it.each(["notes.md", ".env"])("refuses an alias to %s", async (target) => {
    const f = await fixture();
    await writeFile(join(f.rootPath, target), "original");
    await writeFile(
      join(f.rootPath, ".dohc/files.toml"),
      '[[rule]]\npath = "hidden.txt"\ntracked = false\n',
    );
    await symlink(join(f.rootPath, target), join(f.rootPath, "alias.txt"));
    expect(await f.run([file("alias.txt")])).toMatchObject({ ok: false, written: [] });
    expect(await readFile(join(f.rootPath, target), "utf8")).toBe("original");
    expect(f.capture.writeAuthoredFile).not.toHaveBeenCalled();
  });

  it("checks the spelled path's policy and secret floor too", async () => {
    const f = await fixture();
    await writeFile(join(f.rootPath, "plain.txt"), "original");
    await symlink(join(f.rootPath, "plain.txt"), join(f.rootPath, ".env"));
    expect(await f.run([file(".env")])).toMatchObject({ ok: false });
    await symlink(join(f.rootPath, "plain.txt"), join(f.rootPath, "excluded.txt"));
    await writeFile(
      join(f.rootPath, ".dohc/files.toml"),
      '[[rule]]\npath = "excluded.txt"\ntracked = false\n',
    );
    expect(await f.run([file("excluded.txt")])).toMatchObject({ ok: false });
    expect(f.capture.writeAuthoredFile).not.toHaveBeenCalled();
  });

  it("refuses a symlink escape", async () => {
    const f = await fixture();
    const outside = await createTestScratch("dohc-file-outside-");
    await symlink(
      outside,
      join(f.rootPath, "alias"),
      process.platform === "win32" ? "junction" : "dir",
    );
    expect(await f.run([file("alias/new.txt")])).toMatchObject({ ok: false, written: [] });
    expect(f.capture.writeAuthoredFile).not.toHaveBeenCalled();
  });

  it("tells only an agent that a create meets a file deleted from disk", async () => {
    const f = await fixture();
    f.capture.writeAuthoredFile.mockRejectedValue(
      new VersionedTextStoreError("target-path-exists", "File already exists: plan.txt"),
    );
    const create = [{ ...file("plan.txt"), createOnly: true }];
    expect(await f.run(create)).toMatchObject({
      reason: expect.stringContaining("plan.txt is not on disk"),
    });
    const person = { kind: "human", humanId: "person" } as const;
    expect(
      await writeWorkspaceFilesAs(f.operation, create, person, { capture: f.capture }),
    ).toMatchObject({ ok: false, reason: "File already exists: plan.txt" });
  });

  it("accepts exactly 10 MiB and refuses one extra byte or invalid base64", () => {
    expect(
      decodeFileWriteContent(Buffer.alloc(MAX_FILE_WRITE_BYTES).toString("base64")),
    ).toHaveLength(MAX_FILE_WRITE_BYTES);
    expect(() =>
      decodeFileWriteContent(Buffer.alloc(MAX_FILE_WRITE_BYTES + 1).toString("base64")),
    ).toThrow("10 MiB");
    for (const value of ["!", "Zg", "Zh==", "Zg==\n"])
      expect(() => decodeFileWriteContent(value)).toThrow("base64");
  });
});

describe("a write that found the file changed", () => {
  const onDisk = createHash("sha256").update("outside").digest("hex");
  it.each([
    ["changed since dohc read it", new AuthoredTextChangedError("plan.txt"), onDisk],
    ["name-the-hash", new HistoryBehindDiskError("plan.txt", "name-the-hash"), onDisk],
    ["untracked", new HistoryBehindDiskError("plan.txt", "untracked"), onDisk],
    ["refused", new HistoryBehindDiskError("plan.txt", "refused"), onDisk],
    ["missing", new HistoryBehindDiskError("plan.txt", "missing"), null],
    ["held", new HistoryBehindDiskError("plan.txt", "held"), undefined],
    ["conflict", new HistoryBehindDiskError("plan.txt", "conflict"), undefined],
    ["too-big", new HistoryBehindDiskError("plan.txt", "too-big"), undefined],
  ])(
    "names the hash to write against only when writing again can help: %s",
    async (_, error, hash) => {
      const f = await fixture();
      if (hash !== null) await writeFile(join(f.rootPath, "plan.txt"), "outside");
      f.capture.writeAuthoredFile.mockRejectedValueOnce(error);
      const result = await f.run([file("plan.txt")]);
      expect(result).toMatchObject({ ok: false, path: "plan.txt", reason: error.message });
      expect(result.ok ? "written" : result.currentSha256).toBe(hash);
    },
  );
});
