import { createHash } from "node:crypto";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  ShareViewFileChangeOutcome,
  ShareViewFileChangeValue,
  ShareViewFiles,
} from "./shareViewFiles";
import { readableShareLevel } from "./shareViewMarker";
import { withExclusiveWorkspaceOperation } from "./workspaceAssets";
import type { WorkspaceEngineCapture } from "./workspaceEngineCapture";
import {
  createWorkspaceFileMutationOwner,
  type WorkspaceFileMutationYDocPort,
} from "./workspaceFileMutationOwner";
import { deferred } from "../testing/deferred";
import { readWorkspaceEnginePolicy } from "./workspaceEnginePolicyFile";
import { EMPTY_EXCALIDRAW_DOCUMENT } from "@dohc/excalidraw-scene/agent";
import { VersionedTextStoreError } from "@dohc/workspace-contracts/engine";
import { waitForRecoveryPrune } from "./workspaceDeleteRecovery";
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
  "changePathsAs" | "beginFileRename" | "writeAuthoredFile"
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

function hash(text: string): string {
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
  } = {},
) {
  const rootPath = await mkdtemp(join(tmpdir(), "dohc-file-mutations-"));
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

  it("records a file made with dohc's own controls as the person's create", async () => {
    const test = await harness();
    const written: Array<{ path: string; content: string; author: unknown; createOnly?: boolean }> =
      [];
    test.setCapture({
      vacate: async () => () => undefined,
      writeAuthoredFile: vi.fn(async (absolutePath, content, author, options) => {
        const path = absolutePath.slice(test.rootPath.length + 1).replaceAll("\\", "/");
        if (written.some((write) => write.path === path))
          throw new VersionedTextStoreError("target-path-exists", `File already exists: ${path}`);
        written.push({ path, content: String(content), author, createOnly: options?.createOnly });
        await writeFile(absolutePath, content);
        return {
          resolvedAbsolutePath: absolutePath,
          materializeOutcome: "applied",
          objectId: "object",
          momentId: "moment",
          deduped: false,
        };
      }) as MutationCapture["writeAuthoredFile"],
    });
    const create = (relativePath: string, initialText: string, exclusive = true) =>
      test.owner.createFile(trustedEvent, {
        workspaceId: test.workspace.workspaceId,
        relativePath,
        initialText,
        exclusive,
      });

    await expect(create("apps/trips/app.tsx", "export {};\n")).resolves.toEqual({
      path: "apps/trips/app.tsx",
    });
    await expect(create("Untitled.md", "")).resolves.toEqual({ path: "Untitled.md" });
    await expect(create("Untitled.excalidraw", "")).resolves.toEqual({
      path: "Untitled.excalidraw",
    });
    const person = { kind: "human", humanId: "account-alice" };
    expect(written).toEqual([
      { path: "apps/trips/app.tsx", content: "export {};\n", author: person, createOnly: true },
      { path: "Untitled.md", content: "", author: person, createOnly: true },
      {
        path: "Untitled.excalidraw",
        content: EMPTY_EXCALIDRAW_DOCUMENT,
        author: person,
        createOnly: true,
      },
    ]);

    // A taken name still reads as taken, so the caller picks the next one.
    await expect(create("Untitled.md", "")).rejects.toMatchObject({ code: "EEXIST" });
    await expect(create("Untitled.md", "", false)).resolves.toEqual({ path: "Untitled.md" });
    // History doesn't record a secret file, so it is written as before.
    await expect(create(".env", "KEY=1\n")).resolves.toEqual({ path: ".env" });
    expect(written).toHaveLength(3);
    expect(await readFile(join(test.rootPath, ".env"), "utf8")).toBe("KEY=1\n");
    // A name that resolves into a folder History doesn't record is written plainly too.
    await mkdir(join(test.rootPath, ".dohc"), { recursive: true });
    await writeFile(
      join(test.rootPath, ".dohc", "files.toml"),
      '[[rule]]\npath = "private/**"\ntracked = false\n',
    );
    await mkdir(join(test.rootPath, "private"));
    await symlink(join(test.rootPath, "private"), join(test.rootPath, "notes"), "junction");
    await expect(create("notes/plan.md", "")).resolves.toEqual({ path: "notes/plan.md" });
    expect(written).toHaveLength(3);
    expect(await readFile(join(test.rootPath, "private", "plan.md"), "utf8")).toBe("");
  });

  it("starts move and delete only after an earlier exclusive operation releases", async () => {
    for (const kind of ["move", "delete"] as const) {
      const test = await harness();
      const source = kind === "move" ? "from.txt" : "delete.txt";
      await writeFile(join(test.rootPath, source), "text\n");
      const trace: string[] = [];
      const entered = deferred();
      const release = deferred();
      const blocker = withExclusiveWorkspaceOperation(test.rootPath, async () => {
        trace.push("blocker:start");
        entered.resolve();
        await release.promise;
        trace.push("blocker:end");
      });
      await entered.promise;
      test.setCapture({
        vacate: vi.fn(async () => {
          trace.push(`${kind}:start`);
          return () => undefined;
        }),
      });

      const mutation =
        kind === "move"
          ? test.owner.movePath(trustedEvent, {
              workspaceId: test.workspace.workspaceId,
              fromPath: source,
              toPath: "to.txt",
            })
          : test.owner.deletePath(trustedEvent, {
              workspaceId: test.workspace.workspaceId,
              relativePath: source,
            });
      await Promise.resolve();
      expect(trace).toEqual(["blocker:start"]);

      release.resolve();
      await blocker;
      await mutation;
      expect(trace).toEqual(["blocker:start", "blocker:end", `${kind}:start`]);
      await expect(access(join(test.rootPath, source))).rejects.toThrow();
    }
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

  it("routes edit-granted received-share creates and writes without touching disk", async () => {
    const grantedSelector = {
      paths: ["notes.txt"],
      versionId: null,
      access: "edit",
    } as const;
    const test = await harness({
      shareView: {
        granterEmail: "owner@example.com",
        grantedSelector,
      },
    });
    expect(readableShareLevel(grantedSelector)).toBe("edit");

    await expect(
      test.owner.createFile(trustedEvent, {
        workspaceId: test.workspace.workspaceId,
        relativePath: "new.txt",
        initialText: "shared\n",
      }),
    ).resolves.toEqual({ path: "new.txt" });
    await expect(
      test.owner.writeText(trustedEvent, {
        workspaceId: test.workspace.workspaceId,
        relativePath: "notes.txt",
        text: "shared\n",
        expectedContentHash: CONTENT_HASH,
      }),
    ).resolves.toEqual({
      status: "written",
      contentHash: CONTENT_HASH,
    });
    await expect(
      test.owner.createFolder(trustedEvent, {
        workspaceId: test.workspace.workspaceId,
        relativePath: "empty",
      }),
    ).rejects.toThrow(
      "A shared view cannot hold an empty folder. Make a file in the folder you want.",
    );
    await expect(
      test.owner.writeAsset(trustedEvent, {
        workspaceId: test.workspace.workspaceId,
        relativePath: "asset.bin",
        bytes: new Uint8Array([1]),
      }),
    ).rejects.toThrow("This is a shared view. Ask owner@example.com for changes.");

    expect(test.change.mock.calls.map((call) => call[2].kind)).toEqual(["create", "save"]);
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

  it("refuses a direct write through an alias to an engine-owned document", async () => {
    const test = await harness();
    await mkdir(join(test.rootPath, "notes"));
    await writeFile(join(test.rootPath, "notes/a.md"), "before\n");
    await symlink(
      join(test.rootPath, "notes"),
      join(test.rootPath, "alias"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await openYDoc(test, "notes/a.md");

    await expect(
      test.owner.writeText(trustedEvent, {
        workspaceId: test.workspace.workspaceId,
        relativePath: "alias/a.md",
        text: "after\n",
        expectedContentHash: hash("before\n"),
      }),
    ).rejects.toThrow("The engine owns this live document");

    expect(test.ownsDocument).toHaveBeenCalledWith(test.authorityId, "notes/a.md");
    await expect(readFile(join(test.rootPath, "notes/a.md"), "utf8")).resolves.toBe("before\n");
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

  it("invalidates queued stale work after uncertain or malformed shared structural outcomes", async () => {
    const cases: Array<{
      operation: "move" | "delete";
      outcome: ShareViewFileChangeOutcome;
    }> = [
      {
        operation: "move",
        outcome: {
          status: "partial",
          kind: "move",
          effects: [{ path: "from.txt", before: "present", after: "absent" }],
          projection: "pending",
          message: "move stopped after changing canonical state",
        },
      },
      {
        operation: "delete",
        outcome: {
          status: "partial",
          kind: "delete",
          effects: [{ path: "delete.txt", before: "present", after: "absent" }],
          projection: "pending",
          message: "delete stopped after changing canonical state",
        },
      },
      {
        operation: "move",
        outcome: {
          status: "indeterminate",
          kind: "move",
          possibleEffects: [],
          projection: "pending",
          message: "move outcome is unknown",
        },
      },
      {
        operation: "delete",
        outcome: {
          status: "indeterminate",
          kind: "delete",
          possibleEffects: [],
          projection: "pending",
          message: "delete outcome is unknown",
        },
      },
      {
        operation: "move",
        outcome: defaultShareChange("move", { trashed: false }),
      },
      {
        operation: "delete",
        outcome: defaultShareChange("delete", "not-a-delete-result"),
      },
    ];

    for (const testCase of cases) {
      const test = await harness({ shareView: {} });
      const changeEntered = deferred();
      const releaseChange = deferred();
      test.change.mockImplementationOnce(async () => {
        changeEntered.resolve();
        await releaseChange.promise;
        return testCase.outcome;
      });

      const structuralMutation =
        testCase.operation === "move"
          ? test.owner.movePath(trustedEvent, {
              workspaceId: test.workspace.workspaceId,
              fromPath: "from.txt",
              toPath: "to.txt",
            })
          : test.owner.deletePath(trustedEvent, {
              workspaceId: test.workspace.workspaceId,
              relativePath: "delete.txt",
            });
      await changeEntered.promise;
      const queuedCreate = test.owner.createFile(trustedEvent, {
        workspaceId: test.workspace.workspaceId,
        relativePath: "queued.txt",
        initialText: "queued\n",
      });

      releaseChange.resolve();
      await expect(structuralMutation).rejects.toThrow();
      await expect(queuedCreate).rejects.toThrow(
        "A file or folder changed before this write started. Try the action again.",
      );
      expect(test.change).toHaveBeenCalledOnce();
    }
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
