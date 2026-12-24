import { createHash } from "node:crypto";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { VersionedTextStoreError } from "@dohc/workspace-contracts/engine";
import { EngineDaemonUnavailableError } from "@dohc/workspace-engine-client/daemon";
import { VersionedLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  ShareViewFileChangeOutcome,
  ShareViewFileChangeValue,
  ShareViewFiles,
} from "./shareViewFiles";
import { atOneVersion } from "../ipc/workspaceFilesIpc";
import { readWorkspaceText, withExclusiveWorkspaceOperation } from "./workspaceAssets";
import {
  AuthoredTextChangedError,
  CaptureNotReadyError,
  EngineWritePolicyError,
  createWorkspaceEngineCapture,
  type WorkspaceEngineCapture,
} from "./workspaceEngineCapture";
import {
  createWorkspaceFileMutationOwner,
  type WorkspaceFileMutationYDocPort,
} from "./workspaceFileMutationOwner";
import { readWorkspaceEnginePolicy } from "./workspaceEnginePolicyFile";
import { writeWorkspaceFilesAs } from "./workspaceFileWrites";
import { waitForRecoveryPrune } from "./workspaceDeleteRecovery";
import { mockDaemonSessions } from "../testing/liveEngineSessions";
import { openedLocalState } from "../testing/preparedLocalState";

interface TestEvent {
  trusted: boolean;
  authorityId?: symbol;
}

interface TestWorkspace {
  workspaceId: string;
  rootPath: string;
  readOnly?: boolean;
  shareView?: unknown;
  shareMounts?: unknown;
}

type MutationCapture = Pick<
  WorkspaceEngineCapture,
  "changePathsAs" | "beginFileRename" | "writeAuthoredFile" | "withOpenVersion"
>;
// What the fake path change does before its work, and the finisher it ends with.
type TestCapture = {
  vacate(path: string): Promise<(removed: boolean) => void>;
} & Partial<MutationCapture>;

const roots: string[] = [];
const trustedEvent: TestEvent = { trusted: true };
const CONTENT_HASH = "a".repeat(64);

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await withExclusiveWorkspaceOperation(root, async () => undefined);
      // A move or delete schedules a prune of old recovery records, which reads the workspace's trash.
      await waitForRecoveryPrune(root);
      await rm(root, { recursive: true, force: true });
    }),
  );
});

function hash(text: string | Uint8Array): string {
  return createHash("sha256").update(text).digest("hex");
}

function defaultShareChange(
  kind: "save" | "create" | "move" | "delete" | "import",
  value: unknown,
): ShareViewFileChangeOutcome {
  return {
    status: "committed",
    kind,
    value: value as ShareViewFileChangeValue,
    projection: "current",
  };
}

async function harness(
  options: {
    shareView?: unknown;
    shareMounts?: unknown;
    trashItem?: (path: string) => Promise<void>;
    beforeDocumentMutation?: (authorityId: symbol, path: string) => Promise<void>;
    beforeOperation?: () => Promise<void>;
    // The home is opened through a link to the folder that holds its files.
    linkedRoot?: boolean;
  } = {},
) {
  const realRoot = await mkdtemp(join(tmpdir(), "dohc-file-mutations-"));
  const rootPath = options.linkedRoot ? `${realRoot}-link` : realRoot;
  if (options.linkedRoot) {
    await symlink(realRoot, rootPath, process.platform === "win32" ? "junction" : "dir");
    roots.push(realRoot);
  }
  roots.push(rootPath);
  const workspace: TestWorkspace = {
    workspaceId: `workspace-${roots.length}`,
    rootPath,
    ...(options.shareView === undefined ? {} : { shareView: options.shareView }),
    ...(options.shareMounts === undefined ? {} : { shareMounts: options.shareMounts }),
  };
  let authorityId = Symbol(`attachment:${workspace.workspaceId}`);
  let capture: MutationCapture | null = null;
  let pathChanges: MutationCapture["changePathsAs"];
  const openYDocs: Array<{
    authorityId: symbol;
    path: string;
    markDeleted: () => void;
  }> = [];
  const ownsDocument = vi.fn((candidateAuthorityId: symbol, path: string) =>
    openYDocs.some(
      (session) => session.authorityId === candidateAuthorityId && session.path === path,
    ),
  );
  const withDocumentUnowned: WorkspaceFileMutationYDocPort["withDocumentUnowned"] = async <T>(
    candidateAuthorityId: symbol,
    path: string,
    mutation: () => Promise<T>,
  ): Promise<T> => {
    await options.beforeDocumentMutation?.(candidateAuthorityId, path);
    if (ownsDocument(candidateAuthorityId, path)) {
      throw new Error(
        "The engine owns this live document. Close its editor before writing the file directly.",
      );
    }
    return mutation();
  };
  const markDeletedUnderPath = vi.fn<WorkspaceFileMutationYDocPort["markDeletedUnderPath"]>(
    (candidateAuthorityId, pathOrPrefix) => {
      for (const session of openYDocs) {
        if (
          session.authorityId === candidateAuthorityId &&
          (session.path === pathOrPrefix || session.path.startsWith(`${pathOrPrefix}/`))
        ) {
          session.markDeleted();
        }
      }
    },
  );
  const yDocSessions: WorkspaceFileMutationYDocPort = {
    withDocumentUnowned,
    markDeletedUnderPath,
  };
  const changeImpl: ShareViewFiles["change"] = async (_lease, _target, change) => {
    switch (change.kind) {
      case "create":
        return defaultShareChange("create", change.path);
      case "move":
        return defaultShareChange("move", change.toPath);
      case "delete":
        return defaultShareChange("delete", { trashed: false });
      case "save":
        return defaultShareChange("save", {
          status: "written",
          contentHash: change.expectedContentHash,
        });
      case "import":
        return defaultShareChange("import", { imported: [], skipped: 0 });
    }
  };
  const change = vi.fn(changeImpl);
  const assertTrustedSender = vi.fn((event: TestEvent) => {
    if (!event.trusted) throw new Error("Untrusted renderer.");
  });
  const requireWorkspace = vi.fn((workspaceId: string) => {
    if (workspaceId !== workspace.workspaceId) {
      throw new Error("This workspace is not open. Open it again.");
    }
    return workspace;
  });
  const notifyRenderer = vi.fn();
  const onPathSetChanged = vi.fn();
  const shareViewEdited = vi.fn();
  const logError = vi.fn();
  const trashItem = vi.fn(
    options.trashItem ?? (async (path: string) => rm(path, { recursive: true, force: true })),
  );
  const rendererOperationCalls = vi.fn();
  const retirement = new AbortController();
  const withRendererWorkspaceOperation = async <Result>(
    event: TestEvent,
    workspaceId: string,
    work: (authority: {
      authorityId: symbol;
      workspace: Readonly<TestWorkspace>;
      signal: AbortSignal;
      capture: MutationCapture | null;
      yDocSessions: WorkspaceFileMutationYDocPort;
      assertCurrent(): void;
    }) => Promise<Result>,
  ): Promise<Result> => {
    rendererOperationCalls(event, workspaceId);
    if (options.beforeOperation) await options.beforeOperation();
    if (event.authorityId !== undefined && event.authorityId !== authorityId) {
      throw new Error("File change stopped because this window changed workspaces.");
    }
    return await work({
      authorityId,
      workspace: requireWorkspace(workspaceId),
      signal: retirement.signal,
      capture,
      yDocSessions,
      assertCurrent: () => {
        if (
          retirement.signal.aborted ||
          (event.authorityId !== undefined && event.authorityId !== authorityId)
        )
          throw new Error("File change stopped because this window changed workspaces.");
      },
    });
  };
  let account = "account-alice";
  const deletedBy: string[] = [];
  const history = {
    resolveFiles: vi.fn(async () => ({ versionId: "main", results: [] })),
    readHistoryOperation: vi.fn(async (input: { operationId: string }) => ({
      operationId: input.operationId,
      versionId: "main",
      momentCount: 0,
      kind: null,
    })),
    readHistoryPage: vi.fn(
      async () =>
        ({
          moments: [{ operation: "rename", path: "b.txt", beforePath: "a.txt" }],
          nextCursor: null,
        }) as never,
    ),
    undoHistoryOperation: vi.fn(async () => {
      throw new Error("Unexpected Undo");
    }),
  };
  const owner = createWorkspaceFileMutationOwner({
    historyFor: () => history,
    assertTrustedSender,
    withRendererWorkspaceOperation,
    shareViewFiles: { change },
    trashItem,
    localPerson: async () => ({ kind: "human", humanId: account }),
    notifyRenderer,
    onPathSetChanged,
    shareViewEdited,
    logError,
  });
  return {
    rootPath,
    workspace,
    owner,
    history,
    change,
    assertTrustedSender,
    rendererOperationCalls,
    retirement,
    requireWorkspace,
    notifyRenderer,
    onPathSetChanged,
    shareViewEdited,
    logError,
    trashItem,
    ownsDocument,
    withDocumentUnowned,
    markDeletedUnderPath,
    deletedBy,
    switchAccount(next: string) {
      account = next;
    },
    get authorityId(): symbol {
      return authorityId;
    },
    registerYDoc(path: string, markDeleted: () => void, sessionAuthorityId = authorityId) {
      openYDocs.push({
        authorityId: sessionAuthorityId,
        path,
        markDeleted,
      });
    },
    setAuthorityId(next: symbol) {
      authorityId = next;
    },
    get pathChanges() {
      return pathChanges;
    },
    setCapture(next: TestCapture | null) {
      if (next === null) {
        capture = null;
        return;
      }
      pathChanges = async (paths, authored, work, removed) => {
        if (authored.author.kind === "human") deletedBy.push(authored.author.humanId);
        const finishDebts = await next.vacate(paths[0]!);
        let gone = false;
        try {
          const value = await work({
            policy: await readWorkspaceEnginePolicy(rootPath),
            readDuplicate: async () => null,
            hasPath: async () => false,
            duplicateFile: async () => {
              throw new Error("unexpected Duplicate");
            },
            recordDisk: async (_path, files) => [...files],
            moveFile: async () => false,
            rename: async () => undefined,
            delete: async () => "moment",
            undoDelete: async () => undefined,
          });
          gone = removed(value).length > 0;
          return value;
        } finally {
          finishDebts(gone);
        }
      };
      capture = {
        changePathsAs: next.changePathsAs ?? pathChanges,
        beginFileRename: next.beginFileRename ?? (async () => async () => undefined),
        writeAuthoredFile:
          next.writeAuthoredFile ??
          (async () => {
            throw new Error("unexpected authored write");
          }),
        withOpenVersion: next.withOpenVersion ?? (async (work) => work("main")),
      };
    },
  };
}

function observePathChanges(
  test: Awaited<ReturnType<typeof harness>>,
  before: (paths: readonly string[]) => Promise<void> = async () => undefined,
  after: () => Promise<void> = async () => undefined,
): MutationCapture["changePathsAs"] {
  return vi.fn<MutationCapture["changePathsAs"]>(async (paths, authored, work, removed) => {
    await before(paths);
    const value = await test.pathChanges(paths, authored, work, removed);
    await after();
    return value;
  }) as MutationCapture["changePathsAs"];
}

async function openYDoc(
  test: Awaited<ReturnType<typeof harness>>,
  path: string,
  markDeleted = vi.fn(),
) {
  test.registerYDoc(path, markDeleted);
  return { markDeleted };
}

describe("WorkspaceFileMutationOwner", () => {
  it("rejects untrusted Duplicate and forged operation ids before workspace admission", async () => {
    const test = await harness();
    const payload = { workspaceId: test.workspace.workspaceId, relativePath: "source.md" };
    await expect(test.owner.duplicateFile({ trusted: false }, payload)).rejects.toThrow(
      "Untrusted renderer",
    );
    await expect(
      test.owner.duplicateFile(trustedEvent, { ...payload, operationId: "dohc-operation:forged" }),
    ).rejects.toThrow();
    expect(test.requireWorkspace).not.toHaveBeenCalled();
  });

  it("checks sender trust and payload shape before resolving a workspace", async () => {
    const test = await harness();

    await expect(
      test.owner.createFile(
        { trusted: false },
        {
          workspaceId: test.workspace.workspaceId,
          relativePath: "notes.md",
          initialText: "text",
        },
      ),
    ).rejects.toThrow("Untrusted renderer.");
    expect(test.requireWorkspace).not.toHaveBeenCalled();

    await expect(
      test.owner.createFile(trustedEvent, {
        workspaceId: "",
        relativePath: "notes.md",
        initialText: "text",
      }),
    ).rejects.toThrow();
    expect(test.requireWorkspace).not.toHaveBeenCalled();
  });

  it("rejects every stale renderer mutation before replacement authority is exposed", async () => {
    const test = await harness();
    const staleEvent: TestEvent = {
      trusted: true,
      authorityId: Symbol("attachment-a"),
    };
    const workspaceId = test.workspace.workspaceId;
    const mutations = [
      () => test.owner.duplicateFile(staleEvent, { workspaceId, relativePath: "source.md" }),
      () =>
        test.owner.createFile(staleEvent, {
          workspaceId,
          relativePath: "created.md",
          initialText: "created\n",
        }),
      () =>
        test.owner.createFolder(staleEvent, {
          workspaceId,
          relativePath: "created-folder",
        }),
      () =>
        test.owner.movePath(staleEvent, {
          workspaceId,
          fromPath: "before.md",
          toPath: "after.md",
        }),
      () =>
        test.owner.deletePath(staleEvent, {
          workspaceId,
          relativePath: "deleted.md",
        }),
      () =>
        test.owner.writeText(staleEvent, {
          workspaceId,
          relativePath: "written.md",
          text: "written\n",
          expectedContentHash: CONTENT_HASH,
        }),
      () =>
        test.owner.writeAsset(staleEvent, {
          workspaceId,
          relativePath: "assets/image.png",
          bytes: new Uint8Array([1, 2, 3]),
        }),
    ];

    for (const mutate of mutations) {
      await expect(mutate()).rejects.toThrow(
        "File change stopped because this window changed workspaces.",
      );
    }

    expect(test.rendererOperationCalls).toHaveBeenCalledTimes(mutations.length);
    expect(test.requireWorkspace).not.toHaveBeenCalled();
    expect(test.ownsDocument).not.toHaveBeenCalled();
    expect(test.change).not.toHaveBeenCalled();
    expect(await readdir(test.rootPath)).toEqual([]);
  });

  it("creates files and folders, writes text, and writes assets locally", async () => {
    const test = await harness();

    await expect(
      test.owner.createFile(trustedEvent, {
        workspaceId: test.workspace.workspaceId,
        relativePath: "notes/a.md",
        initialText: "first\n",
      }),
    ).resolves.toEqual({ path: "notes/a.md" });
    await expect(
      test.owner.createFolder(trustedEvent, {
        workspaceId: test.workspace.workspaceId,
        relativePath: "empty/deep",
      }),
    ).resolves.toEqual({ path: "empty/deep" });
    await expect(
      test.owner.writeText(trustedEvent, {
        workspaceId: test.workspace.workspaceId,
        relativePath: "notes/a.md",
        text: "second\n",
        expectedContentHash: hash("first\n"),
      }),
    ).resolves.toEqual({
      status: "written",
      contentHash: hash("second\n"),
    });
    await expect(
      test.owner.writeAsset(trustedEvent, {
        workspaceId: test.workspace.workspaceId,
        relativePath: "assets/pixel.png",
        bytes: new Uint8Array([1, 2, 3]),
      }),
    ).resolves.toBeUndefined();

    expect(await readFile(join(test.rootPath, "notes/a.md"), "utf8")).toBe("second\n");
    await expect(access(join(test.rootPath, "empty/deep"))).resolves.toBeUndefined();
    expect(await readFile(join(test.rootPath, "assets/pixel.png"))).toEqual(Buffer.from([1, 2, 3]));
  });

  it("routes received-share changes through ShareViewFiles", async () => {
    const test = await harness({ shareView: { granterEmail: "owner@example.com" } });

    await expect(
      test.owner.createFile(trustedEvent, {
        workspaceId: test.workspace.workspaceId,
        relativePath: "new.txt",
        initialText: "new\n",
      }),
    ).resolves.toEqual({ path: "new.txt" });
    await expect(
      test.owner.movePath(trustedEvent, {
        workspaceId: test.workspace.workspaceId,
        fromPath: "new.txt",
        toPath: "moved.txt",
      }),
    ).resolves.toEqual({ path: "moved.txt" });
    await expect(
      test.owner.deletePath(trustedEvent, {
        workspaceId: test.workspace.workspaceId,
        relativePath: "moved.txt",
      }),
    ).resolves.toEqual({ trashed: false });
    await expect(
      test.owner.writeText(trustedEvent, {
        workspaceId: test.workspace.workspaceId,
        relativePath: "notes.txt",
        text: "saved\n",
        expectedContentHash: CONTENT_HASH,
      }),
    ).resolves.toEqual({
      status: "written",
      contentHash: CONTENT_HASH,
    });

    expect(test.change.mock.calls.map((call) => call[2].kind)).toEqual([
      "create",
      "move",
      "delete",
      "save",
    ]);
    expect(test.shareViewEdited.mock.calls).toEqual([
      [test.workspace.workspaceId],
      [test.workspace.workspaceId],
    ]);
    for (const [, target] of test.change.mock.calls) {
      expect(target).toEqual({
        kind: "standalone",
        workspaceId: test.workspace.workspaceId,
      });
    }
    expect(await readdir(test.rootPath)).toEqual([]);
  });

  it("refuses moves into or out of a mounted share", async () => {
    const test = await harness({
      shareMounts: [
        {
          shareId: "share-1",
          label: "Team",
          granterEmail: "owner@example.com",
          relayUrl: "https://relay.example.com",
          grantedSelector: { access: "view", kind: "workspace" },
        },
      ],
    });
    await mkdir(join(test.rootPath, "shared-with-me/Team"), { recursive: true });
    await writeFile(join(test.rootPath, "shared-with-me/Team/notes.txt"), "shared\n");

    await expect(
      test.owner.movePath(trustedEvent, {
        workspaceId: test.workspace.workspaceId,
        fromPath: "shared-with-me/Team/notes.txt",
        toPath: "notes.txt",
      }),
    ).rejects.toThrow(
      "A mounted share is read-only. Move the item somewhere outside the mounted share.",
    );
    await expect(
      access(join(test.rootPath, "shared-with-me/Team/notes.txt")),
    ).resolves.toBeUndefined();
  });

  it("refuses symlinked move endpoints before the engine sees either path", async () => {
    for (const escapedEndpoint of ["source", "destination"] as const) {
      const test = await harness();
      const outside = await mkdtemp(join(tmpdir(), "dohc-file-move-outside-"));
      roots.push(outside);
      await writeFile(join(test.rootPath, "inside.md"), "inside\n");
      await writeFile(join(outside, "outside.md"), "outside\n");
      await symlink(
        outside,
        join(test.rootPath, "escape"),
        process.platform === "win32" ? "junction" : "dir",
      );
      const changePathsAs = observePathChanges(test);
      test.setCapture({
        changePathsAs,
        vacate: vi.fn(async () => () => undefined),
      });

      await expect(
        test.owner.movePath(trustedEvent, {
          workspaceId: test.workspace.workspaceId,
          fromPath: escapedEndpoint === "source" ? "escape/outside.md" : "inside.md",
          toPath: escapedEndpoint === "destination" ? "escape/moved.md" : "moved.md",
        }),
      ).rejects.toThrow(/escapes (?:the )?workspace|reserved/);
      expect(changePathsAs).not.toHaveBeenCalled();
      expect(await readFile(join(test.rootPath, "inside.md"), "utf8")).toBe("inside\n");
      expect(await readFile(join(outside, "outside.md"), "utf8")).toBe("outside\n");
    }
  });

  it("refuses a direct write when the Y.Doc mutation port owns the normalized path", async () => {
    const test = await harness();
    await mkdir(join(test.rootPath, "notes"));
    await writeFile(join(test.rootPath, "notes/a.md"), "before\n");
    await openYDoc(test, "notes/a.md");

    await expect(
      test.owner.writeText(trustedEvent, {
        workspaceId: test.workspace.workspaceId,
        relativePath: "notes/./a.md",
        text: "after\n",
        expectedContentHash: hash("before\n"),
      }),
    ).rejects.toThrow(
      "The engine owns this live document. Close its editor before writing the file directly.",
    );
    expect(test.ownsDocument).toHaveBeenCalledWith(test.authorityId, "notes/a.md");
    expect(test.change).not.toHaveBeenCalled();
    expect(await readFile(join(test.rootPath, "notes/a.md"), "utf8")).toBe("before\n");
  });

  it("still trashes a person's delete recoverably when History is unavailable", async () => {
    const test = await harness({
      trashItem: async () => {
        throw new Error("OS trash unavailable");
      },
    });
    await openedLocalState(test.workspace);
    await mkdir(join(test.rootPath, "notes"));
    await writeFile(join(test.rootPath, "notes/a.txt"), "text\n");
    await expect(
      test.owner.deletePath(trustedEvent, {
        workspaceId: test.workspace.workspaceId,
        relativePath: "notes",
      }),
    ).resolves.toEqual({
      trashed: false,
      operationId: expect.stringMatching(/^dohc-operation:[0-9a-f-]{36}$/u),
      undo: { available: true },
    });
    await expect(access(join(test.rootPath, "notes"))).rejects.toThrow();
    const [entry] = await readdir(join(test.rootPath, ".dohc/local/trash"));
    expect(await readFile(join(test.rootPath, ".dohc/local/trash", entry!, "a.txt"), "utf8")).toBe(
      "text\n",
    );
    expect(test.markDeletedUnderPath).toHaveBeenCalledWith(test.authorityId, "notes");
    expect(test.deletedBy).toEqual([]);
  });
});

it("admits operation Undo through the mutation owner and refuses missing recovery records", async () => {
  const h = await harness();
  const payload = {
    workspaceId: h.workspace.workspaceId,
    operationId: "dohc-operation:11111111-1111-4111-8111-111111111111",
  };
  await expect(h.owner.undoHistoryOperation({ trusted: false }, payload)).rejects.toThrow();
  await expect(
    h.owner.undoHistoryOperation(trustedEvent, { ...payload, workspaceId: "other" }),
  ).rejects.toThrow();
  await expect(
    h.owner.undoHistoryOperation(trustedEvent, {
      ...payload,
      operationId: "11111111-1111-4111-8111-111111111111",
    }),
  ).rejects.toThrow();
  expect(h.history.readHistoryPage).not.toHaveBeenCalled();
  const refused = (reason: string) => ({ ok: false, reason, refusal: { code: "unexplained" } });
  expect(await h.owner.undoHistoryOperation(trustedEvent, payload)).toEqual(
    refused(
      "Cannot undo the rename. Its recovery record is missing or expired. Rename it back yourself.",
    ),
  );
  h.history.readHistoryPage.mockResolvedValue({
    moments: [{ operation: "delete", path: "a.txt" }],
    nextCursor: null,
  } as never);
  expect(await h.owner.undoHistoryOperation(trustedEvent, payload)).toEqual(
    refused(
      "Cannot undo the delete. Its recovery record is missing or expired. Restore files from History, the system trash, or .dohc/local/trash.",
    ),
  );
  expect(h.history.undoHistoryOperation).not.toHaveBeenCalled();
  h.workspace.readOnly = true;
  expect(await h.owner.undoHistoryOperation(trustedEvent, payload)).toEqual(
    refused("History operations require the owning workspace. Open it to continue."),
  );
  h.workspace.readOnly = false;
  h.workspace.shareView = { access: "read-only" };
  expect(await h.owner.undoHistoryOperation(trustedEvent, payload)).toEqual(
    refused("History operations require the owning workspace. Open it to continue."),
  );
});

describe("a person's own file writes", () => {
  // Records each authored write and lands it on disk, as the engine would.
  function recordingCapture(rootPath: string) {
    const writes: Array<{
      path: string;
      author: unknown;
      options: { expectedContentHash?: string; createOnly?: boolean };
    }> = [];
    const writeAuthoredFile = vi.fn<MutationCapture["writeAuthoredFile"]>(
      async (absolutePath, content, author, options = {}) => {
        const path = relative(await realpath(rootPath), absolutePath)
          .split(sep)
          .join("/");
        await options.beforeWrite?.(absolutePath);
        writes.push({
          path,
          author,
          options: {
            ...(options.expectedContentHash !== undefined
              ? { expectedContentHash: options.expectedContentHash }
              : {}),
            ...(options.createOnly ? { createOnly: true } : {}),
          },
        });
        await mkdir(dirname(absolutePath), { recursive: true });
        await writeFile(absolutePath, content);
        return {
          resolvedAbsolutePath: absolutePath,
          materializeOutcome: "applied",
          objectId: "object",
          momentId: "moment",
          deduped: false,
        };
      },
    );
    return { writes, writeAuthoredFile };
  }

  it("pins a local Main edit to History and never falls back to a different version or the disk", async () => {
    const test = await harness();
    const path = join(test.rootPath, "index.html");
    await writeFile(path, "first");
    const input = {
      workspaceId: test.workspace.workspaceId,
      relativePath: "index.html",
      text: "second",
      expectedContentHash: hash("first"),
      localMainOnly: true,
    };
    const capture = recordingCapture(test.rootPath);
    test.setCapture({
      vacate: async () => () => undefined,
      writeAuthoredFile: capture.writeAuthoredFile,
    });
    for (const field of ["remote", "pausedRemote", "shareView"]) {
      Reflect.set(test.workspace, field, true);
      await expect(test.owner.writeText(trustedEvent, input)).rejects.toThrow("local home");
      Reflect.deleteProperty(test.workspace, field);
    }
    expect(capture.writeAuthoredFile).not.toHaveBeenCalled();
    for (const refusal of [
      new CaptureNotReadyError(new Error("Updating")),
      new EngineWritePolicyError("files.toml leaves it out."),
    ]) {
      capture.writeAuthoredFile.mockRejectedValueOnce(refusal);
      await expect(test.owner.writeText(trustedEvent, input)).rejects.toThrow("History");
      expect(await readFile(path, "utf8")).toBe("first");
    }
    await expect(test.owner.writeText(trustedEvent, input)).resolves.toMatchObject({
      status: "written",
    });
    expect(capture.writeAuthoredFile.mock.calls.at(-1)?.[3]).toMatchObject({
      expectedVersionId: "main",
      expectedContentHash: hash("first"),
    });
  });

  it("records a save, a new file and an image through History as the person who asked", async () => {
    const test = await harness();
    const capture = recordingCapture(test.rootPath);
    test.setCapture({
      vacate: async () => () => undefined,
      writeAuthoredFile: capture.writeAuthoredFile,
    });
    const workspaceId = test.workspace.workspaceId;

    await expect(
      test.owner.createFile(trustedEvent, {
        workspaceId,
        relativePath: "notes/sketch.excalidraw",
        initialText: "{}\n",
        exclusive: true,
      }),
    ).resolves.toEqual({ path: "notes/sketch.excalidraw" });
    await writeFile(join(test.rootPath, "notes/plan.txt"), "first\n");
    await expect(
      test.owner.writeText(trustedEvent, {
        workspaceId,
        relativePath: "notes/plan.txt",
        text: "second\n",
        expectedContentHash: hash("first\n"),
      }),
    ).resolves.toEqual({ status: "written", contentHash: hash("second\n") });
    await expect(
      test.owner.writeAsset(trustedEvent, {
        workspaceId,
        relativePath: "assets/pixel.png",
        bytes: new Uint8Array([1, 2, 3]),
      }),
    ).resolves.toBeUndefined();

    const person = { kind: "human", humanId: "account-alice" };
    expect(capture.writes).toEqual([
      { path: "notes/sketch.excalidraw", author: person, options: { createOnly: true } },
      {
        path: "notes/plan.txt",
        author: person,
        options: { expectedContentHash: hash("first\n") },
      },
      { path: "assets/pixel.png", author: person, options: { createOnly: true } },
    ]);
    expect(await readFile(join(test.rootPath, "notes/plan.txt"), "utf8")).toBe("second\n");
  });

  it("tells the window History kept a save the disk had changed under", async () => {
    const test = await harness();
    await mkdir(join(test.rootPath, "notes"), { recursive: true });
    // History took the text, then found the file changed before it reached disk.
    for (const materializeOutcome of ["conflict", "superseded"]) {
      test.setCapture({
        vacate: async () => () => undefined,
        writeAuthoredFile: async (absolutePath) => {
          await writeFile(absolutePath, "theirs\n");
          return {
            resolvedAbsolutePath: absolutePath,
            materializeOutcome,
            objectId: "object",
            momentId: "moment",
            deduped: false,
          };
        },
      });
      await writeFile(join(test.rootPath, "notes/plan.txt"), "first\n");
      await expect(
        test.owner.writeText(trustedEvent, {
          workspaceId: test.workspace.workspaceId,
          relativePath: "notes/plan.txt",
          text: "mine\n",
          expectedContentHash: hash("first\n"),
        }),
      ).resolves.toEqual({
        status: "conflict",
        currentContentHash: hash("theirs\n"),
        keptInHistory: true,
      });
    }
  });

  it("writes nothing for a save of the text the file already holds", async () => {
    const test = await harness();
    const capture = recordingCapture(test.rootPath);
    test.setCapture({
      vacate: async () => () => undefined,
      writeAuthoredFile: capture.writeAuthoredFile,
    });
    const workspaceId = test.workspace.workspaceId;
    await writeFile(join(test.rootPath, "plan.txt"), "first\n");
    const save = (text: string, expected: string) =>
      test.owner.writeText(trustedEvent, {
        workspaceId,
        relativePath: "plan.txt",
        text,
        expectedContentHash: hash(expected),
      });

    await expect(save("first\n", "first\n")).resolves.toEqual({
      status: "written",
      contentHash: hash("first\n"),
    });
    expect(capture.writes).toEqual([]);
    // The file changed since the editor read it: the write decides.
    await writeFile(join(test.rootPath, "plan.txt"), "theirs\n");
    await save("first\n", "first\n");
    expect(capture.writes).toHaveLength(1);
  });

  it("refuses to save over a file that isn't UTF-8, with or without History", async () => {
    const test = await harness();
    const capture = recordingCapture(test.rootPath);
    const path = join(test.rootPath, "names.csv");
    const save = (bytes: Buffer, text: string) =>
      test.owner.writeText(trustedEvent, {
        workspaceId: test.workspace.workspaceId,
        relativePath: "names.csv",
        text,
        expectedContentHash: hash(bytes),
      });
    const windows1252 = Buffer.from([0x6e, 0x0a, 0x4a, 0x6f, 0x73, 0xe9, 0x0a]);
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("n\nJosé\n", "utf16le")]);

    for (const history of ["ready", "not ready", "none"] as const) {
      test.setCapture(
        history === "none"
          ? null
          : {
              vacate: async () => () => undefined,
              writeAuthoredFile: async (...args) => {
                if (history === "not ready") throw new CaptureNotReadyError(new Error("Updating"));
                return await capture.writeAuthoredFile(...args);
              },
            },
      );
      for (const bytes of [windows1252, utf16]) {
        await writeFile(path, bytes);
        await expect(save(bytes, `${bytes.toString("utf8")}Ana\n`)).rejects.toThrow("UTF-8");
        expect(await readFile(path)).toEqual(bytes);
      }
      // An editor that read another version still gets the save's own conflict.
      // The recording History above doesn't check hashes, so only the disk answers.
      if (history !== "ready") {
        await expect(save(Buffer.from("n\n"), "n\nAna\n")).resolves.toEqual({
          status: "conflict",
          currentContentHash: hash(utf16),
        });
        expect(await readFile(path)).toEqual(utf16);
      }

      const marked = Buffer.from("\uFEFFn\nJosé\n");
      await writeFile(path, marked);
      await expect(save(marked, "\uFEFFn\nJosé\nAna\n")).resolves.toMatchObject({
        status: "written",
      });
      expect(await readFile(path)).toEqual(Buffer.from("\uFEFFn\nJosé\nAna\n"));
    }
  });

  it("writes the disk itself where History does not record the path or capture is not ready", async () => {
    const test = await harness();
    const capture = recordingCapture(test.rootPath);
    let ready = false;
    test.setCapture({
      vacate: async () => () => undefined,
      writeAuthoredFile: async (...args) => {
        if (!ready)
          throw new CaptureNotReadyError(new Error("Workspace is still updating. Try again."));
        return await capture.writeAuthoredFile(...args);
      },
    });
    const workspaceId = test.workspace.workspaceId;
    await writeFile(join(test.rootPath, "plan.txt"), "first\n");

    await expect(
      test.owner.writeText(trustedEvent, {
        workspaceId,
        relativePath: "plan.txt",
        text: "second\n",
        expectedContentHash: hash("first\n"),
      }),
    ).resolves.toEqual({ status: "written", contentHash: hash("second\n") });
    await expect(
      test.owner.createFile(trustedEvent, {
        workspaceId,
        relativePath: "new.txt",
        initialText: "new\n",
      }),
    ).resolves.toEqual({ path: "new.txt" });
    ready = true;
    // History never records a secret file, so nothing can credit it to anyone.
    await expect(
      test.owner.createFile(trustedEvent, {
        workspaceId,
        relativePath: ".env",
        initialText: "KEY=1\n",
      }),
    ).resolves.toEqual({ path: ".env" });

    // Nor a file over the size History keeps, such as a large CSV export.
    const large = "a".repeat(10 * 1024 * 1024 + 1);
    await expect(
      test.owner.createFile(trustedEvent, {
        workspaceId,
        relativePath: "export.csv",
        initialText: large,
      }),
    ).resolves.toEqual({ path: "export.csv" });

    expect(capture.writes).toEqual([]);
    expect((await readFile(join(test.rootPath, "export.csv"), "utf8")).length).toBe(large.length);
    expect(await readFile(join(test.rootPath, "plan.txt"), "utf8")).toBe("second\n");
    expect(await readFile(join(test.rootPath, "new.txt"), "utf8")).toBe("new\n");
    expect(await readFile(join(test.rootPath, ".env"), "utf8")).toBe("KEY=1\n");
  });

  it("distinguishes a newer History edit from a version switch for a local Main write", async () => {
    const test = await harness();
    const { rootPath, workspace } = test;
    const { workspaceId } = workspace;
    const engine = createWorkspaceEngineCapture({
      workspaceId,
      rootPath,
      attachmentId: Symbol(workspaceId),
      rustEngineSessions: mockDaemonSessions({
        rootPath,
        workspaceId,
        loopback: new VersionedLoopbackEngine(),
      }),
    });
    test.setCapture({
      vacate: async () => () => undefined,
      writeAuthoredFile: engine.writeAuthoredFile,
      withOpenVersion: engine.withOpenVersion,
    });
    const path = join(rootPath, "index.html");
    const input = {
      workspaceId,
      relativePath: "index.html",
      expectedContentHash: hash("before"),
      text: "fixed",
      localMainOnly: true,
    };
    try {
      await engine.writeAuthoredFile(path, "later", { kind: "human", humanId: "account-alice" });
      await expect(test.owner.writeText(trustedEvent, input)).resolves.toEqual({
        status: "conflict",
        currentContentHash: hash("later"),
      });
      expect(await readFile(path, "utf8")).toBe("later");
      await engine.createVersion("Draft");
      await expect(test.owner.writeText(trustedEvent, input)).rejects.toThrow(
        "workspace version changed",
      );
      expect(await readFile(path, "utf8")).toBe("later");
      // Text typed on Main, with the same bytes open in the version that opened since.
      const typed = { ...input, localMainOnly: undefined, expectedContentHash: hash("later") };
      await expect(
        test.owner.writeText(trustedEvent, { ...typed, expectedVersionId: "main" }),
      ).resolves.toEqual({ status: "version-changed" });
      expect(await readFile(path, "utf8")).toBe("later");
    } finally {
      await engine.stop();
    }
  });

  describe.each(["notes.txt", "canvas-0f8c/canvas.dohc.json"])(
    "a save of %s that names its version",
    (relativePath) => {
      // A real capture whose engine can stop answering.
      async function setup() {
        const test = await harness();
        const { rootPath } = test;
        const { workspaceId } = test.workspace;
        const path = join(rootPath, relativePath);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, "first");
        const daemon = { down: false, refuses: "", asked: () => Promise.resolve() };
        const engine = createWorkspaceEngineCapture({
          workspaceId,
          rootPath,
          attachmentId: Symbol(workspaceId),
          rustEngineSessions: mockDaemonSessions({
            rootPath,
            workspaceId,
            loopback: new VersionedLoopbackEngine(),
            beforeRequest: async ({ method }) => {
              if (method === daemon.refuses) await daemon.asked();
              if (daemon.down || method === daemon.refuses)
                throw new EngineDaemonUnavailableError("The engine stopped.");
            },
          }),
        });
        test.setCapture({ vacate: async () => () => undefined, ...engine });
        const save = (expectedVersionId: string, text = "second") =>
          test.owner.writeText(trustedEvent, {
            workspaceId,
            relativePath,
            text,
            expectedContentHash: hash("first"),
            expectedVersionId,
          });
        const onDisk = () => readFile(path, "utf8");
        const stop = async () => {
          daemon.down = false;
          await engine.stop();
        };
        return { test, engine, daemon, save, onDisk, stop };
      }
      const changed = { status: "version-changed" };

      it("lands on Main while the engine is down, and never as another version's", async () => {
        const { engine, daemon, save, onDisk, stop } = await setup();
        try {
          expect((await engine.listVersions()).activeVersionId).toBe("main");
          daemon.down = true;
          await expect(save("draft")).resolves.toEqual(changed);
          await expect(save("draft", "first")).resolves.toEqual(changed);
          expect(await onDisk()).toBe("first");
          await expect(save("main", "first")).resolves.toMatchObject({ status: "written" });
          await expect(save("main")).resolves.toMatchObject({ status: "written" });
          expect(await onDisk()).toBe("second");
        } finally {
          await stop();
        }
      });

      it("lands in the version opened last while the engine is down", async () => {
        const { engine, daemon, save, onDisk, stop } = await setup();
        try {
          const { activeVersionId } = await engine.createVersion("Draft");
          daemon.down = true;
          await expect(save("main")).resolves.toEqual(changed);
          expect(await onDisk()).toBe("first");
          await expect(save(activeVersionId)).resolves.toMatchObject({ status: "written" });
          expect(await onDisk()).toBe("second");
        } finally {
          await stop();
        }
      });

      it("lands nowhere after a change of version the engine never answered", async () => {
        const { engine, daemon, save, onDisk, stop } = await setup();
        try {
          await engine.listVersions();
          daemon.refuses = "versions.setActive";
          await expect(engine.createVersion("Draft")).rejects.toThrow();
          daemon.down = true;
          await expect(save("main")).resolves.toEqual(changed);
          expect(await onDisk()).toBe("first");
        } finally {
          await stop();
        }
      });

      it("lands nowhere when the versions were listed during that change", async () => {
        const { engine, daemon, save, onDisk, stop } = await setup();
        try {
          await engine.listVersions();
          daemon.refuses = "versions.setActive";
          daemon.asked = async () => void (await engine.listVersions());
          await expect(engine.createVersion("Draft")).rejects.toThrow();
          daemon.down = true;
          await expect(save("main")).resolves.toEqual(changed);
          expect(await onDisk()).toBe("first");
        } finally {
          await stop();
        }
      });

      it.each(["an engine that never answered", "no History", "History that has stopped"])(
        "reaches the disk as Main's, and as no other version's, with %s",
        async (state) => {
          const { test, engine, daemon, save, onDisk, stop } = await setup();
          try {
            daemon.down = true;
            if (state === "no History") test.setCapture(null);
            if (state === "History that has stopped") {
              daemon.down = false;
              await engine.stop();
            }
            await expect(save("draft")).rejects.toThrow("History is unavailable");
            expect(await onDisk()).toBe("first");
            await expect(save("main")).resolves.toMatchObject({ status: "written" });
            expect(await onDisk()).toBe("second");
          } finally {
            await stop();
          }
        },
      );

      it.each(["the save", "the agent", "a read of one version"])(
        "finishes when an agent writes the same file and %s comes first",
        async (first) => {
          const { test, engine, save, onDisk, stop } = await setup();
          try {
            await engine.listVersions();
            let open = () => {};
            const held = engine.withVersionLock(() => new Promise<void>((done) => (open = done)));
            const unchanged = () => save("main", "first");
            const agent = () =>
              writeWorkspaceFilesAs(
                {
                  workspace: { rootPath: test.rootPath, attachmentId: Symbol() },
                  state: {},
                  signal: new AbortController().signal,
                  assertCurrent: () => undefined,
                },
                [{ path: relativePath, contentBase64: Buffer.from("agent").toString("base64") }],
                { kind: "agent", agentId: "Test agent", onBehalfOf: "local" },
                { capture: engine },
              );
            const read = () =>
              atOneVersion(
                () =>
                  engine.withVersionLock(async (changes) => ({
                    versionId: (await engine.listVersions()).activeVersionId,
                    changes,
                  })),
                () => readWorkspaceText(test.rootPath, relativePath),
              );
            const other = first === "a read of one version" ? read : unchanged;
            const [one, two] = first === "the agent" ? [agent, other] : [other, agent];
            const started = [one()];
            await new Promise((resolve) => setTimeout(resolve, 100));
            started.push(two() as never);
            await new Promise((resolve) => setTimeout(resolve, 100));
            open();
            await held;
            const late = new Promise((resolve) => setTimeout(() => resolve("stuck"), 3_000));
            expect(await Promise.race([Promise.all(started), late])).not.toBe("stuck");
            expect(await onDisk()).toBe("agent");
          } finally {
            void stop();
          }
        },
      );
    },
  );

  it("refuses a read of one version when another one opened and closed meanwhile", async () => {
    let changes = 0;
    const read = (during: () => void) =>
      atOneVersion(
        async () => ({ versionId: "main", changes }),
        async () => during(),
      );
    await expect(read(() => {})).resolves.toBeUndefined();
    await expect(read(() => (changes += 2))).rejects.toThrow();
  });

  it("writes the disk itself while History's engine is down", async () => {
    const test = await harness();
    const workspaceId = test.workspace.workspaceId;
    let down = true;
    const engine = createWorkspaceEngineCapture({
      workspaceId,
      rootPath: test.rootPath,
      attachmentId: Symbol(workspaceId),
      rustEngineSessions: mockDaemonSessions({
        rootPath: test.rootPath,
        workspaceId,
        loopback: new VersionedLoopbackEngine(),
        beforeRequest: () => {
          if (down) throw new EngineDaemonUnavailableError("The engine stopped.");
        },
      }),
    });
    test.setCapture({
      vacate: async () => () => undefined,
      writeAuthoredFile: engine.writeAuthoredFile,
    });
    try {
      await writeFile(join(test.rootPath, "plan.txt"), "first\n");
      await expect(
        test.owner.writeText(trustedEvent, {
          workspaceId,
          relativePath: "plan.txt",
          text: "second\n",
          expectedContentHash: hash("first\n"),
        }),
      ).resolves.toEqual({ status: "written", contentHash: hash("second\n") });
      await expect(
        test.owner.createFile(trustedEvent, {
          workspaceId,
          relativePath: "notes/new.txt",
          initialText: "new\n",
          exclusive: true,
        }),
      ).resolves.toEqual({ path: "notes/new.txt" });
      await expect(
        test.owner.writeAsset(trustedEvent, {
          workspaceId,
          relativePath: "assets/pixel.png",
          bytes: new Uint8Array([1, 2, 3]),
        }),
      ).resolves.toBeUndefined();

      expect(await readFile(join(test.rootPath, "plan.txt"), "utf8")).toBe("second\n");
      expect(await readFile(join(test.rootPath, "notes/new.txt"), "utf8")).toBe("new\n");
      expect([...(await readFile(join(test.rootPath, "assets/pixel.png")))]).toEqual([1, 2, 3]);
    } finally {
      down = false;
      await engine.stop();
    }
  });

  it("answers a conflict for a changed file and keeps create's handling of a file already there", async () => {
    const test = await harness();
    const exists = new VersionedTextStoreError("target-path-exists", "File already exists: a.txt");
    test.setCapture({
      vacate: async () => () => undefined,
      writeAuthoredFile: async (absolutePath, _content, _author, options = {}) => {
        if (options.createOnly) throw exists;
        throw new AuthoredTextChangedError(basename(absolutePath));
      },
    });
    const workspaceId = test.workspace.workspaceId;
    await writeFile(join(test.rootPath, "a.txt"), "theirs\n");

    await expect(
      test.owner.writeText(trustedEvent, {
        workspaceId,
        relativePath: "a.txt",
        text: "mine\n",
        expectedContentHash: hash("before\n"),
      }),
    ).resolves.toEqual({ status: "conflict", currentContentHash: hash("theirs\n") });
    await expect(
      test.owner.createFile(trustedEvent, { workspaceId, relativePath: "a.txt", initialText: "" }),
    ).resolves.toEqual({ path: "a.txt" });
    await expect(
      test.owner.createFile(trustedEvent, {
        workspaceId,
        relativePath: "a.txt",
        initialText: "",
        exclusive: true,
      }),
    ).rejects.toThrow("EEXIST");
    // The same image again is accepted, as before; different bytes are refused.
    await writeFile(join(test.rootPath, "pixel.png"), Buffer.from([1, 2, 3]));
    await expect(
      test.owner.writeAsset(trustedEvent, {
        workspaceId,
        relativePath: "pixel.png",
        bytes: new Uint8Array([1, 2, 3]),
      }),
    ).resolves.toBeUndefined();
    await expect(
      test.owner.writeAsset(trustedEvent, {
        workspaceId,
        relativePath: "pixel.png",
        bytes: new Uint8Array([4]),
      }),
    ).rejects.toThrow("already exists");
    expect(await readFile(join(test.rootPath, "a.txt"), "utf8")).toBe("theirs\n");
  });

  it("saves, creates and pastes through History in a home opened through a link", async () => {
    const test = await harness({ linkedRoot: true });
    const capture = recordingCapture(test.rootPath);
    test.setCapture({
      vacate: async () => () => undefined,
      writeAuthoredFile: capture.writeAuthoredFile,
    });
    const workspaceId = test.workspace.workspaceId;
    await writeFile(join(test.rootPath, "plan.txt"), "first\n");

    await test.owner.createFile(trustedEvent, {
      workspaceId,
      relativePath: "notes/new.txt",
      initialText: "new\n",
      exclusive: true,
    });
    await expect(
      test.owner.writeText(trustedEvent, {
        workspaceId,
        relativePath: "plan.txt",
        text: "second\n",
        expectedContentHash: hash("first\n"),
      }),
    ).resolves.toEqual({ status: "written", contentHash: hash("second\n") });
    await test.owner.writeAsset(trustedEvent, {
      workspaceId,
      relativePath: "assets/pixel.png",
      bytes: new Uint8Array([1, 2, 3]),
    });

    expect(capture.writes.map((write) => write.path)).toEqual([
      "notes/new.txt",
      "plan.txt",
      "assets/pixel.png",
    ]);
  });

  it("copies an image already in the workspace, and nothing else", async () => {
    const test = await harness();
    const workspaceId = test.workspace.workspaceId;
    const copy = (copyOf: string) =>
      test.owner.writeAsset(trustedEvent, { workspaceId, relativePath: "copy/sky.png", copyOf });
    await writeFile(join(test.rootPath, "sky.png"), Buffer.from([1, 2, 3]));
    await writeFile(join(test.rootPath, "plan.txt"), "private\n");

    await expect(copy("plan.txt")).rejects.toThrow("supported image extension");
    await expect(copy("../sky.png")).rejects.toThrow("Invalid image attachment path");
    await copy("sky.png");
    expect([...(await readFile(join(test.rootPath, "copy/sky.png")))]).toEqual([1, 2, 3]);
  });

  it("writes only where the window's path check resolved", async () => {
    let repoint: (() => Promise<void>) | null = null;
    const test = await harness({
      beforeDocumentMutation: async () => {
        await repoint?.();
      },
    });
    const capture = recordingCapture(test.rootPath);
    test.setCapture({
      vacate: async () => () => undefined,
      writeAuthoredFile: capture.writeAuthoredFile,
    });
    const workspaceId = test.workspace.workspaceId;
    const kind = process.platform === "win32" ? "junction" : "dir";
    await mkdir(join(test.rootPath, "notes"));
    await mkdir(join(test.rootPath, "assets"));
    await mkdir(join(test.rootPath, "other"));
    await writeFile(join(test.rootPath, "notes/plan.txt"), "first\n");
    await writeFile(join(test.rootPath, "other/plan.txt"), "first\n");
    // The folder resolves somewhere else by the time the write starts.
    const pointElsewhere = (folder: string) => async () => {
      repoint = null;
      await rm(join(test.rootPath, folder), { recursive: true, force: true });
      await symlink(join(test.rootPath, "other"), join(test.rootPath, folder), kind);
    };

    repoint = pointElsewhere("notes");
    await expect(
      test.owner.writeText(trustedEvent, {
        workspaceId,
        relativePath: "notes/plan.txt",
        text: "second\n",
        expectedContentHash: hash("first\n"),
      }),
    ).rejects.toThrow("The file path changed.");
    repoint = pointElsewhere("assets");
    await expect(
      test.owner.writeAsset(trustedEvent, {
        workspaceId,
        relativePath: "assets/pixel.png",
        bytes: new Uint8Array([1, 2, 3]),
      }),
    ).rejects.toThrow("The file path changed.");
    // History cannot take the write, and the path changes while it waited.
    await mkdir(join(test.rootPath, "drafts"));
    await writeFile(join(test.rootPath, "drafts/plan.txt"), "first\n");
    test.setCapture({
      vacate: async () => () => undefined,
      writeAuthoredFile: async () => {
        await pointElsewhere("drafts")();
        throw new CaptureNotReadyError(new Error("Workspace is still updating. Try again."));
      },
    });
    await expect(
      test.owner.writeText(trustedEvent, {
        workspaceId,
        relativePath: "drafts/plan.txt",
        text: "second\n",
        expectedContentHash: hash("first\n"),
      }),
    ).rejects.toThrow("The file path changed.");
    // History finds the image already there, and the path changes while it waited.
    await mkdir(join(test.rootPath, "pictures"));
    test.setCapture({
      vacate: async () => () => undefined,
      writeAuthoredFile: async () => {
        await pointElsewhere("pictures")();
        throw new VersionedTextStoreError("target-path-exists", "File already exists: dot.png");
      },
    });
    await expect(
      test.owner.writeAsset(trustedEvent, {
        workspaceId,
        relativePath: "pictures/dot.png",
        bytes: new Uint8Array([1, 2, 3]),
      }),
    ).rejects.toThrow("The file path changed.");

    expect(capture.writes).toEqual([]);
    await expect(access(join(test.rootPath, "other/dot.png"))).rejects.toThrow();
    expect(await readFile(join(test.rootPath, "other/plan.txt"), "utf8")).toBe("first\n");
    await expect(access(join(test.rootPath, "other/pixel.png"))).rejects.toThrow();
  });
});
