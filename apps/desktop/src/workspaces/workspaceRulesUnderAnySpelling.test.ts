import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { EngineYdocProviderSessionOptions } from "@dohc/workspace-engine-client";
import { VersionedLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { mockDaemonSessions } from "../testing/liveEngineSessions";
import { createTestScratch } from "./testTemp";
import {
  CaptureNotReadyError,
  createWorkspaceEngineCapture,
  EngineWritePolicyError,
  YDocUncapturedArtifactError,
  type AuthoredPathChanges,
  type WorkspaceEngineCapture,
} from "./workspaceEngineCapture";

const PERSON = { kind: "human", humanId: "local-person" } as const;
const LEFT_OUT = "files.toml leaves it out";

// The rule names the folder `docs/private`. The disk and History name it
// `Docs/private`, and History already has one file there.
describe.skipIf(process.platform === "linux")("a files.toml rule under another spelling", () => {
  let root: string;
  let capture: WorkspaceEngineCapture;
  let lineage: "existing" | "absent" = "existing";

  const write = async (path: string, text: string) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  };
  const recorded = async (path: string) => (await capture.fileObjectIdForPath(path)) !== null;
  const change = <Result>(work: (engine: AuthoredPathChanges) => Promise<Result>) =>
    capture.changePathsAs(
      ["Docs/private"],
      { operation: "move", author: PERSON, operationId: "operation" },
      work,
      () => [],
    );

  beforeEach(async () => {
    root = await createTestScratch("dohc-rules-any-spelling-");
    const workspaceId = "rules-any-spelling";
    capture = createWorkspaceEngineCapture({
      workspaceId,
      rootPath: root,
      attachmentId: Symbol(workspaceId),
      onError: () => undefined,
      rustEngineSessions: mockDaemonSessions({
        rootPath: root,
        workspaceId,
        loopback: new VersionedLoopbackEngine(),
        nativeMove: true,
      }),
      openRustYDocProviderSession: async (options: EngineYdocProviderSessionOptions) => {
        const doc = new Y.Doc();
        doc.getText("content").insert(0, "a draft");
        return {
          doc,
          initialUpdate: Y.encodeStateAsUpdate(doc),
          path: options.path,
          contentKind: "plaintext",
          head: "absent",
          lineage,
          unsettled: true,
          applyLocalUpdate: async () => undefined,
          evict: async () => undefined,
          close: async () => undefined,
          settleNow: async () => {
            throw new Error("not used");
          },
        };
      },
    });
    await write("Docs/private/kept.md", "kept\n");
    await write("Docs/open.md", "open\n");
    await capture.flush();
    await write(".dohc/files.toml", '[[rule]]\npath = "docs/private/**"\ntracked = false\n');
    await write("Docs/private/new.md", "new\n");
    await capture.flush();
  });

  afterEach(async () => {
    await capture.stop();
  });

  it("starts from History having the older file only", async () => {
    expect(await recorded("Docs/private/kept.md")).toBe(true);
    expect(await recorded("Docs/private/new.md")).toBe(false);
  });

  it("covers a new file dohc writes, and not one History has", async () => {
    const typed = (path: string) =>
      capture.writeAuthoredFile(join(root, path), "edited\n", PERSON, { typedNotReady: true });
    await expect(typed("Docs/private/new.md")).rejects.toBeInstanceOf(CaptureNotReadyError);
    await expect(
      capture.writeAuthoredFile(join(root, "Docs/private/new.md"), "edited\n", PERSON),
    ).rejects.toBeInstanceOf(EngineWritePolicyError);
    expect(await readFile(join(root, "Docs/private/new.md"), "utf8")).toBe("new\n");
    expect(await recorded("Docs/private/new.md")).toBe(false);
    await typed("Docs/private/kept.md");
    expect((await capture.listMoments()).moments[0]).toMatchObject({
      path: "Docs/private/kept.md",
      operation: "write",
    });
  });

  it("covers a page dohc generates", async () => {
    await expect(
      capture.writeGeneratedTextFile({ path: "Docs/private/chat.md", text: "chat\n" }),
    ).rejects.toThrow(LEFT_OUT);
    expect(existsSync(join(root, "Docs/private/chat.md"))).toBe(false);
    await capture.writeGeneratedTextFile({ path: "Docs/private/kept.md", text: "kept\n" });
  });

  it("covers a page dohc archives, or finds on disk while archiving", async () => {
    await expect(
      capture.archiveGeneratedTextFile({
        fromPath: "Docs/open.md",
        toPath: "Docs/private/open.md",
        recoverExistingText: () => true,
      }),
    ).rejects.toThrow(LEFT_OUT);
    await expect(
      capture.archiveGeneratedTextFile({
        fromPath: "Docs/private/new.md",
        toPath: "Docs/private/archived.md",
        recoverExistingText: () => true,
      }),
    ).rejects.toThrow(LEFT_OUT);
    expect(await recorded("Docs/open.md")).toBe(true);
    expect(await recorded("Docs/private/new.md")).toBe(false);
  });

  it("covers files a change to the folder finds on disk", async () => {
    const files = ["Docs/private/kept.md", "Docs/private/new.md"];
    expect(await change((engine) => engine.recordDisk("Docs/private", files))).toEqual([
      "Docs/private/kept.md",
    ]);
    expect(await recorded("Docs/private/new.md")).toBe(false);
  });

  it("covers a copy, and a file moved in from elsewhere", async () => {
    await expect(
      change((engine) => engine.duplicateFile("Docs/open.md", "Docs/private/copy.md")),
    ).rejects.toThrow(LEFT_OUT);
    await expect(
      change((engine) => engine.moveFile("Docs/open.md", "Docs/private/open.md")),
    ).rejects.toThrow(LEFT_OUT);
    await expect(
      change((engine) => engine.rename("Docs/open.md", "Docs/private/open.md")),
    ).rejects.toThrow(LEFT_OUT);
    expect(existsSync(join(root, "Docs/open.md"))).toBe(true);
    expect(await recorded("Docs/open.md")).toBe(true);
  });

  it("lets a file History has move inside the folder", async () => {
    const id = await capture.fileObjectIdForPath("Docs/private/kept.md");
    await change(async (engine) => {
      expect(await engine.moveFile("Docs/private/kept.md", "Docs/private/moved.md")).toBe(true);
      await engine.rename("Docs/private/kept.md", "Docs/private/moved.md");
    });
    expect(await capture.fileObjectIdForPath("Docs/private/moved.md")).toBe(id);
  });

  it("covers a file added while an agent runs", async () => {
    const run = { agentId: "agent", onBehalfOf: "local", agentRunId: "run", depth: 0 };
    await capture.setActiveAgentRun(run);
    const files = ["Docs/private/added.md", "Docs/added.md"];
    await capture.addFilesAs(
      PERSON,
      async () => {
        for (const file of files) await write(file, "added\n");
        return files;
      },
      (added) => added,
    );
    expect(await recorded("Docs/added.md")).toBe(true);
    expect(await recorded("Docs/private/added.md")).toBe(false);
  });

  it.each([
    ["Docs/open.md", "Docs/private/open.md"],
    ["Docs/private/new.md", "Docs/private/renamed.md"],
  ])("covers a rename of %s to %s", async (from, to) => {
    const finish = await capture.beginFileRename(from, to);
    await rename(join(root, from), join(root, to));
    await finish(true);
    await capture.flush();
    expect(await recorded(from)).toBe(false);
    expect(await recorded(to)).toBe(false);
  });

  it("covers a file a restore finds on disk", async () => {
    const path = "Docs/private/kept.md";
    await write(path, "edited\n");
    await capture.flush();
    const edit = (await capture.listMoments()).moments[0]!;
    await rm(join(root, path));
    await capture.flush();
    expect(await recorded(path)).toBe(false);
    await write(path, "another file\n");
    await capture.flush();
    const before = (await capture.listMoments()).moments[0]!.id;
    await expect(capture.restoreFileToBeforeMoment(edit.id, PERSON)).rejects.toMatchObject({
      reason: "path-not-admitted",
    });
    expect((await capture.listMoments()).moments[0]!.id).toBe(before);
    expect(await readFile(join(root, path), "utf8")).toBe("another file\n");
    await rm(join(root, path));
    await capture.restoreFileToBeforeMoment(edit.id, PERSON);
    expect(await readFile(join(root, path), "utf8")).toBe("kept\n");
  });

  it("covers a page opened to type in, empty or not", async () => {
    const open = (path: string) =>
      capture.openYDocSession({ path, onRemoteUpdate: () => undefined });
    await write("Docs/private/empty.md", "");
    await write("Docs/empty.md", "");
    for (lineage of ["absent", "existing"] as const) {
      for (const path of ["Docs/private/empty.md", "Docs/private/new.md"])
        await expect(open(path)).rejects.toBeInstanceOf(YDocUncapturedArtifactError);
      const session = await open("Docs/empty.md");
      await session.close({ settle: false });
    }
  });

  it("lets a file take the place of one History has", async () => {
    await change(async (engine) => {
      await rm(join(root, "Docs/private/kept.md"));
      await engine.delete("Docs/private/kept.md");
      expect(await engine.moveFile("Docs/open.md", "Docs/private/kept.md")).toBe(true);
      await engine.rename("Docs/open.md", "Docs/private/kept.md");
    });
    expect(await recorded("Docs/private/kept.md")).toBe(true);
  });
});
