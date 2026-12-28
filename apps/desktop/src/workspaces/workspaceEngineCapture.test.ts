import {
  VersionedTextStoreError,
  type VersionedTextStoreErrorCode,
} from "@dohc/workspace-contracts/engine";
import type { MomentAuthor } from "@dohc/workspace-contracts";
import type {
  MaterializeRelayPullPage,
  RelayMaterializedPath,
} from "@dohc/workspace-contracts/relay";
import { createHash } from "node:crypto";
import { resolveEngineFileTargets } from "./resolveEngineFiles";
import { MAX_ENGINE_CAPTURE_BINARY_BYTES } from "./workspaceEngineCaptureLimits";
import { type PathLike } from "node:fs";
import {
  link as hardLink,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { protectedWriteCopies } from "./protectedWriteCopies";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockLiveSessions } from "../testing/liveEngineSessions";
import {
  AuthoredTextChangedError,
  CaptureNotReadyError,
  createDefaultDiskWriter,
  HistoryBehindDiskError,
  createWorkspaceEngineCapture,
  type WorkspaceEngineCapture,
  type WorkspaceEngineCaptureOptions,
  type EngineDiskWriter,
} from "./workspaceEngineCapture";
import {
  type EngineYdocProviderSessionOptions,
  VERSIONED_METHOD,
  type Request,
} from "@dohc/workspace-engine-client";
import { VersionedLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import { createCaptureLiveStores } from "./workspaceEngineCaptureLiveStore";
import * as Y from "yjs";
import { createTestScratch, writeTestFile as write } from "./testTemp";
import { openedLocalState } from "../testing/preparedLocalState";

vi.mock("node:timers/promises", { spy: true });
vi.mock("node:fs/promises", { spy: true });

const RESTORER = { kind: "human", humanId: "local-person" } as const;
const AGENT_RUN = { agentId: "test-agent", onBehalfOf: "local", agentRunId: "run", depth: 0 };

afterEach(async () => {
  vi.restoreAllMocks();
});

function sha256Utf8(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

const WORKSPACE_ID = "engine-capture-test";
const WORKSPACE_ATTACHMENT_ID = Symbol("workspace-engine-capture-test");

it("replays a keyed text restore without reversing a later edit", async () => {
  const root = await createTestScratch("dohc-keyed-restore-");
  const sessions = mockLiveSessions(new VersionedLoopbackEngine());
  const store = createCaptureLiveStores(
    { workspaceId: WORKSPACE_ID, rootPath: root, attachmentId: WORKSPACE_ATTACHMENT_ID },
    sessions,
  ).store;
  const target = {
    workspaceId: WORKSPACE_ID,
    versionId: "main",
    path: "notes/file.txt",
    metadata: { origin: "api" as const },
  };
  await store.ensureMainVersion({ workspaceId: WORKSPACE_ID });
  await store.writeTextFile({ ...target, text: "old" });
  const changed = await store.writeTextFile({ ...target, text: "new" });
  await write(root, target.path, "new");
  const engine = capture(root, { store, rustEngineSessions: sessions });
  const options = {
    expectedHeadMomentId: changed.moment.id,
    requestId: "restore/saved-session-file",
  };
  const first = await engine.tryRestoreFileToBeforeMoment(changed.moment.id, RESTORER, options);
  const newer = await store.writeTextFile({ ...target, text: "teammate" });
  await write(root, target.path, "teammate");
  await expect(
    engine.tryRestoreFileToBeforeMoment(changed.moment.id, RESTORER, {
      ...options,
      requestId: "another-session",
    }),
  ).resolves.toEqual({ kind: "changed" });
  expect(
    await engine.tryRestoreFileToBeforeMoment(
      changed.moment.id,
      { kind: "human", humanId: "another-owner" },
      options,
    ),
  ).toEqual(first);
  const moments = await store.listMoments({
    workspaceId: WORKSPACE_ID,
    versionId: "main",
    objectId: changed.moment.objectId,
    limit: 100,
  });
  expect(
    moments.moments.filter(
      (m) => m.metadata.correlationId === options.requestId && m.metadata.origin === "restore",
    ),
  ).toHaveLength(1);
  expect((await store.readTextFile(target))?.objectId).toBe(newer.moment.objectId);
  expect(await readFile(join(root, target.path), "utf8")).toBe("teammate");
  await engine.stop();
});

type CaptureOptions = Partial<
  Pick<
    WorkspaceEngineCaptureOptions,
    "diskWriter" | "store" | "onError" | "rustEngineSessions" | "openRustYDocProviderSession"
  >
>;

function capture(root: string, options: CaptureOptions = {}) {
  const { rustEngineSessions, ...rest } = options;
  return createWorkspaceEngineCapture({
    workspaceId: WORKSPACE_ID,
    rootPath: root,
    attachmentId: WORKSPACE_ATTACHMENT_ID,
    rustEngineSessions: rustEngineSessions ?? mockLiveSessions(new VersionedLoopbackEngine()),
    ...rest,
  });
}

// Daemon-path capture: `rustEngineSessions` selects the Rust engine, and the
// VersionedLoopbackEngine behind it holds real state and real sha256 — so the
// history these tests read back is recorded engine state, not a hand-written
// responder.
function liveCapture(
  root: string,
  loopback: VersionedLoopbackEngine,
  options: Omit<CaptureOptions, "rustEngineSessions"> & { requests?: Request[] } = {},
): WorkspaceEngineCapture {
  const { requests, ...rest } = options;
  const completed = new Set<string>();
  const publishing = new Proxy(loopback, {
    get(target, property, receiver) {
      if (property !== "sendRequest") return Reflect.get(target, property, receiver);
      return async (request: Request) => {
        const params = request.params as {
          createOnly?: boolean;
          path: string;
          text?: string;
          bytesBase64?: string;
          expectedSha256?: string;
        };
        const writing =
          request.method === VERSIONED_METHOD.textWrite ||
          request.method === VERSIONED_METHOD.textWriteBlob;
        const key = request.idempotencyKey ?? String(request.id);
        if (writing && !completed.has(key)) {
          const current = await readFile(join(root, params.path)).catch(() => null);
          if (params.createOnly && current !== null)
            throw new VersionedTextStoreError("target-path-exists", "target-path-exists");
          if (
            params.expectedSha256 !== undefined &&
            (current === null ||
              createHash("sha256").update(current).digest("hex") !== params.expectedSha256)
          ) {
            throw new VersionedTextStoreError(
              "write-precondition-failed",
              "write-precondition-failed",
            );
          }
        }
        const response = await target.sendRequest(request);
        if (writing && !completed.has(key)) {
          const path = join(root, params.path);
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, params.text ?? Buffer.from(params.bytesBase64!, "base64"), {
            flag: params.createOnly ? "wx" : "w",
          });
          completed.add(key);
        }
        return response;
      };
    },
  });
  return capture(root, { rustEngineSessions: mockLiveSessions(publishing, requests), ...rest });
}

async function liveMomentAuthors(
  engine: WorkspaceEngineCapture,
): Promise<Array<MomentAuthor[] | null>> {
  const page = await engine.listMoments({ limit: 500 });
  return [...page.moments]
    .reverse()
    .filter((moment) => !moment.protected)
    .map((moment) => moment.authors ?? null);
}

describe("workspaceEngineCapture batch capture", () => {
  it("admits the moment path inside restore before any mutation", async () => {
    const root = await createTestScratch("dohc-restore-path-admission-");
    const sessions = mockLiveSessions(new VersionedLoopbackEngine());
    const store = createCaptureLiveStores(
      { workspaceId: WORKSPACE_ID, rootPath: root, attachmentId: WORKSPACE_ATTACHMENT_ID },
      sessions,
    ).store;
    await store.ensureMainVersion({ workspaceId: WORKSPACE_ID });
    const target = {
      workspaceId: WORKSPACE_ID,
      versionId: "main",
      path: "notes/a.md",
      metadata: { origin: "api" as const },
    };
    await store.writeTextFile({ ...target, text: "old" });
    const changed = await store.writeTextFile({ ...target, text: "current" });
    await write(root, target.path, "current");
    await write(root, ".dohc/files.toml", '[[rule]]\npath = "private/**"\ntracked = false\n');
    vi.spyOn(store, "getMoment").mockResolvedValue({ ...changed.moment, path: "private/a.md" });
    const engine = capture(root, { store, rustEngineSessions: sessions });
    try {
      await expect(engine.restoreFileToBeforeMoment(changed.moment.id, RESTORER)).rejects.toThrow(
        "This history moment is no longer available.",
      );
      expect((await store.readTextFile(target))?.text).toBe("current");
      expect(
        (await store.listMoments({ workspaceId: WORKSPACE_ID, limit: 20 })).moments,
      ).toHaveLength(2);
      expect(await readFile(join(root, target.path), "utf8")).toBe("current");
    } finally {
      await engine.stop();
    }
  });

  // The fake daemon session calls the real onSettled where runSettle does.
  function driftFixture(settled: { sha256: string; content: string | null; path?: string }) {
    return async (options: EngineYdocProviderSessionOptions) => {
      const doc = new Y.Doc();
      return {
        doc,
        initialUpdate: Y.encodeStateAsUpdate(doc),
        contentKind: "plaintext",
        path: settled.path ?? "note.md",
        // The cast below hides missing fields from tsc. Omitting head would
        // silently disable the absent-head check.
        head: "present" as const,
        // A fresh document: an existing lineage would settle once at open.
        lineage: "absent" as const,
        evict: async () => undefined,
        applyLocalUpdate: async () => undefined,
        settleNow: async () => {
          await options.onSettled?.({ ...settled, materialized: true } as never, 1);
          return settled as never;
        },
        close: async (closeOptions?: { settle?: boolean }) => {
          if (closeOptions?.settle === false) return;
          await options.onSettled?.({ ...settled, materialized: true } as never, 2);
        },
      } as never;
    };
  }

  const EDITOR_TEXT = "typed in dohc\n";

  // Containment, the same invariant the disk writer holds: a parent directory
  // replaced by a link out of the workspace must not be read through. A file
  // out there whose bytes matched would otherwise report a save — and arm a
  // self-write suppression — for an artifact that is not in the workspace.
  it("refuses to read the settled file through a folder that leaves the workspace", async () => {
    const root = await createTestScratch("dohc-engine-capture-");
    const outside = await createTestScratch("dohc-engine-capture-");
    await write(outside, "note.md", EDITOR_TEXT);
    await symlink(outside, join(root, "notes"), process.platform === "win32" ? "junction" : "dir");

    const states: string[] = [];
    const errors: Array<{ context: string; error: unknown }> = [];
    const engine = capture(root, {
      onError: (context, error) => errors.push({ context, error }),
      openRustYDocProviderSession: driftFixture({
        sha256: sha256Utf8(EDITOR_TEXT),
        content: EDITOR_TEXT,
        path: "notes/note.md",
      }),
    });
    const session = await engine.openYDocSession({
      path: "notes/note.md",
      onRemoteUpdate: () => undefined,
      onSaveState: (state) => states.push(state),
    });
    await session.close();
    await engine.stop();

    expect(
      states,
      "drop the containment check and the matching file outside the workspace reports ['saved'].",
    ).toEqual(["error"]);
    expect(String(errors[0]?.error)).toContain("outside the workspace");
  });
});

describe("workspaceEngineCapture relay sync materialization", () => {
  it.each([false, true])(
    "cleans a stopped write before replacing its parent folder, blocked first=%s",
    async (blocked) => {
      const root = await createTestScratch("relay-delete-staging-");
      await openedLocalState({ workspaceId: WORKSPACE_ID, rootPath: root });
      const loopback = new VersionedLoopbackEngine();
      const incoming = Buffer.from([0xff, 0, 1]);
      loopback.seedBinaryFile({
        workspace: WORKSPACE_ID,
        path: "d",
        bytes: [...incoming],
        origin: "sync",
      });
      const engine = liveCapture(root, loopback);
      const commit = vi.fn(async () => {});
      const pull = () =>
        engine.runRelaySync((page) =>
          deliverRelayPage(
            page,
            {
              fastForwardedPaths: [
                {
                  versionId: "main",
                  path: "d/photo.png",
                  operation: "delete",
                  contentKind: "binary",
                },
                { versionId: "main", path: "d", operation: "write", contentKind: "binary" },
              ],
            },
            commit,
          ),
        );
      const temp = join(root, "d", `.dohc-write-${sha256Utf8("photo.png").slice(0, 16)}.tmp`);
      try {
        await mkdir(join(root, "d"));
        if (blocked) {
          // A directory at the staging name stops cleanup. No recursive deletion.
          await mkdir(temp);
          await expect(pull()).rejects.toThrow("Could not update d/photo.png on disk");
          expect(commit).not.toHaveBeenCalled();
          expect((await lstat(temp)).isDirectory()).toBe(true);
          await rm(temp, { recursive: true });
        }
        await writeFile(temp, "interrupted");
        await pull();
        expect(commit).toHaveBeenCalledOnce();
        expect(await readFile(join(root, "d"))).toEqual(incoming);
      } finally {
        await engine.stop();
      }
    },
  );

  it("does not create an absent parent to clean up an incoming delete", async () => {
    const root = await createTestScratch("relay-delete-missing-parent-");
    await openedLocalState({ workspaceId: WORKSPACE_ID, rootPath: root });
    const engine = liveCapture(root, new VersionedLoopbackEngine());
    try {
      await engine.runRelaySync((page) =>
        page([
          {
            versionId: "main",
            path: "missing/photo.png",
            operation: "delete",
            contentKind: "binary",
          },
        ]),
      );
      await expect(lstat(join(root, "missing"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await engine.stop();
    }
  });

  it("does not mistake a directory or a linked folder for a missing file", async () => {
    const root = await createTestScratch("relay-delete-entry-");
    await openedLocalState({ workspaceId: WORKSPACE_ID, rootPath: root });
    await mkdir(join(root, "real"));
    await symlink(
      join(root, "real"),
      join(root, "link"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const diskWriter = createDefaultDiskWriter(root);
    const remove = vi.spyOn(diskWriter, "deletePath").mockRejectedValue(new Error("blocked"));
    const engine = liveCapture(root, new VersionedLoopbackEngine(), { diskWriter });
    try {
      const receiveDelete = (path: string) =>
        engine.runRelaySync((page) =>
          page([{ versionId: "main", path, operation: "delete", contentKind: "binary" }]),
        );
      await receiveDelete("real");
      expect(remove).not.toHaveBeenCalled();
      expect((await lstat(join(root, "real"))).isDirectory()).toBe(true);
      await expect(receiveDelete("link/missing.bin")).rejects.toThrow("blocked");
      expect(remove).toHaveBeenCalledWith(join(root, "link/missing.bin"));
    } finally {
      await engine.stop();
    }
  });

  it.each([false, true])(
    "preserves the outside write before relay commit, copyFails=%s",
    async (copyFails) => {
      const root = await createTestScratch("relay-outside-copy-");
      await openedLocalState({ workspaceId: WORKSPACE_ID, rootPath: root });
      const loopback = new VersionedLoopbackEngine();
      loopback.seedTextFile({
        workspace: WORKSPACE_ID,
        versionId: "main",
        path: "n.md",
        text: "OWNER-1",
        origin: "sync",
      });
      await write(root, "n.md", "AGENT-1");
      const requests: Request[] = [];
      const engine = capture(root, {
        rustEngineSessions: mockLiveSessions(loopback, requests, async (request) => {
          if (copyFails && request.method === "files.materializeHeads")
            throw new Error("Could not preserve draft");
        }),
      });
      const commit = vi.fn(async () => undefined);
      try {
        const run = engine.runRelaySync((page) =>
          deliverRelayPage(
            page,
            {
              fastForwardedPaths: [
                {
                  versionId: "main",
                  path: "n.md",
                  operation: "write",
                  contentKind: "text",
                },
              ],
            },
            commit,
          ),
        );
        if (copyFails) {
          await expect(run).rejects.toThrow("Could not preserve draft");
          expect(commit).not.toHaveBeenCalled();
          expect(await readFile(join(root, "n.md"), "utf8")).toBe("AGENT-1");
        } else {
          await run;
          expect(commit).toHaveBeenCalledOnce();
          expect(await readdir(root)).not.toContain("n (kept copy).md");
          expect(
            requests.find((request) => request.method === "files.materializeHeads")?.params,
          ).toEqual({
            files: [
              {
                path: "n.md",
                diskSha256: sha256Utf8("AGENT-1"),
                pull: { versionId: "main", target: sha256Utf8("OWNER-1"), keepOriginal: true },
              },
            ],
          });
          expect(await readFile(join(root, "n.md"), "utf8")).toBe("OWNER-1");
        }
      } finally {
        await engine.stop();
      }
    },
  );

  it("keeps a protected removal pending when the disk cannot apply it", async () => {
    const root = await createTestScratch("relay-protected-storage-");
    await openedLocalState({ workspaceId: WORKSPACE_ID, rootPath: root });
    const engine = liveCapture(root, new VersionedLoopbackEngine());
    try {
      await write(root, ".env", "SAMPLE=before");
      await expect(
        engine.runRelaySync((page) =>
          page([
            {
              path: ".env",
              versionId: "main",
              operation: "delete",
              contentKind: "secret",
              placement: "storageBlocked",
            },
          ]),
        ),
      ).rejects.toThrow(/remove .env/);
      expect((await readFile(join(root, ".env"), "utf8")) === "SAMPLE=before").toBe(true);
    } finally {
      await engine.stop();
    }
  });

  it("has the engine write a file too large for one message, and keeps a linked original", async () => {
    const root = await createTestScratch("relay-large-file-");
    await openedLocalState({ workspaceId: WORKSPACE_ID, rootPath: root });
    const loopback = new VersionedLoopbackEngine();
    const film = Buffer.alloc(MAX_ENGINE_CAPTURE_BINARY_BYTES + 1, 0xff);
    const paths = ["film.mov", "new.mov"];
    for (const path of paths)
      loopback.seedBinaryFile({ workspace: WORKSPACE_ID, path, bytes: [...film], origin: "sync" });
    await write(root, "film.mov", "only here");
    // Linked originals must keep the existing inode for the other name.
    await hardLink(join(root, "film.mov"), join(root, "linked.mov"));
    const requests: Request[] = [];
    let edited = false;
    const onError = vi.fn();
    const engine = capture(root, {
      onError,
      rustEngineSessions: mockLiveSessions(loopback, requests, async (request) => {
        if (request.method === "files.replace" && !edited) {
          edited = true;
          await write(root, "film.mov", "a second edit");
        }
      }),
    });
    try {
      const change = { versionId: "main", operation: "write", contentKind: "binary" } as const;
      await engine.runRelaySync((page) =>
        page([{ ...change, path: "film.mov", placement: "setAside" }]),
      );
      expect(await readFile(join(root, "film.mov"), "utf8")).toBe("only here");
      await engine.runRelaySync((page) =>
        page([
          { ...change, path: "film.mov", placement: "arriving" },
          { ...change, path: "new.mov" },
        ]),
      );
      expect(onError).toHaveBeenCalledWith("arrival of film.mov", expect.any(Error));
      if (process.platform === "win32") {
        await expect(
          engine.runRelaySync((page) => page([{ ...change, path: "film.mov" }])),
        ).rejects.toThrow(/link/);
        expect(requests.some((request) => request.method === "files.replace")).toBe(false);
        expect(await readFile(join(root, "film.mov"), "utf8")).toBe("only here");
        expect(await readFile(join(root, "linked.mov"), "utf8")).toBe("only here");
        expect(film.equals(await readFile(join(root, "new.mov")))).toBe(true);
        expect(await readdir(root)).not.toContain("film (kept copy).mov");
        return;
      }
      expect(await readFile(join(root, "film.mov"), "utf8")).toBe("a second edit");
      // Before the move, the original stayed under its own name.
      await expect(lstat(join(root, "film (kept copy).mov"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await engine.runRelaySync((page) => page([{ ...change, path: "film.mov" }]));
      for (const path of paths) expect(film.equals(await readFile(join(root, path)))).toBe(true);
      expect(await readFile(join(root, "film (kept copy).mov"), "utf8")).toBe("a second edit");
      const sent = (method: string) =>
        requests.filter((request) => request.method === method).map((request) => request.params);
      expect(sent("files.materializeHeads")).toEqual([
        {
          files: [
            {
              path: "new.mov",
              diskSha256: null,
              pull: {
                versionId: "main",
                target: createHash("sha256").update(film).digest("hex"),
                keepOriginal: false,
              },
            },
          ],
        },
      ]);
      expect(sent("files.replace")).toEqual(
        ["only here", "a second edit"].map((text) => ({
          path: "film.mov",
          temporary: expect.stringMatching(/^\.dohc-write-/),
          sha256: createHash("sha256").update(film).digest("hex"),
          diskSha256: sha256Utf8(text),
          diskIdentity: expect.stringMatching(/^\d+:\d+$/),
          keepAs: "film (kept copy).mov",
        })),
      );
      expect(sent(VERSIONED_METHOD.binaryReadBlob)).toEqual([]);
    } finally {
      await engine.stop();
    }
  });

  it.each([false, true])(
    "keeps an open original away from another arrival through a folder alias, later page=%s",
    async (later) => {
      const root = await createTestScratch("relay-kept-name-");
      await openedLocalState({ workspaceId: WORKSPACE_ID, rootPath: root });
      const large = "real/film.mov";
      const small = "link/film (kept copy).mov";
      await write(root, large, "local");
      await hardLink(join(root, large), join(root, "linked.mov"));
      await symlink(
        join(root, "real"),
        join(root, "link"),
        process.platform === "win32" ? "junction" : "dir",
      );
      const loopback = new VersionedLoopbackEngine();
      const film = Buffer.alloc(MAX_ENGINE_CAPTURE_BINARY_BYTES + 1, 0xff);
      for (const [path, bytes] of [
        [large, film],
        [small, Buffer.from("other")],
      ] as const)
        loopback.seedBinaryFile({
          workspace: WORKSPACE_ID,
          path,
          bytes: [...bytes],
          origin: "sync",
        });
      const engine = capture(root, { rustEngineSessions: mockLiveSessions(loopback) });
      const editor = await open(join(root, large), "a");
      try {
        const change = { versionId: "main", operation: "write", contentKind: "binary" } as const;
        const a = { ...change, path: large };
        const b = { ...change, path: small, placement: "arriving" } as const;
        if (process.platform === "win32") {
          await expect(engine.runRelaySync((page) => page(later ? [a] : [a, b]))).rejects.toThrow(
            /link/,
          );
          await editor.write(" edit");
          expect(await readFile(join(root, large), "utf8")).toBe("local edit");
          expect(await readFile(join(root, "linked.mov"), "utf8")).toBe("local edit");
          expect(await readdir(join(root, "real"))).toEqual(["film.mov"]);
          return;
        }
        if (later) {
          await engine.runRelaySync((page) => page([a]));
          await engine.runRelaySync((page) => page([b]));
        } else await engine.runRelaySync((page) => page([a, b]));
        await editor.write(" edit");
        expect(film.equals(await readFile(join(root, large)))).toBe(true);
        expect(await readFile(join(root, small), "utf8")).toBe("other");
        expect(await readFile(join(root, "real/film (kept copy 2).mov"), "utf8")).toBe(
          "local edit",
        );
      } finally {
        await editor.close();
        await engine.stop();
      }
    },
  );

  it("leaves competing large arrivals through two aliases pending on replay", async () => {
    const root = await createTestScratch("relay-competing-aliases-");
    await openedLocalState({ workspaceId: WORKSPACE_ID, rootPath: root });
    await mkdir(join(root, "real"));
    const loopback = new VersionedLoopbackEngine();
    const updates: RelayMaterializedPath[] = [];
    for (const [link, byte] of [
      ["a", 0xfe],
      ["b", 0xff],
    ] as const) {
      await symlink(
        join(root, "real"),
        join(root, link),
        process.platform === "win32" ? "junction" : "dir",
      );
      const path = link + "/film.mov";
      const film = Buffer.alloc(MAX_ENGINE_CAPTURE_BINARY_BYTES + 1, byte);
      loopback.seedBinaryFile({ workspace: WORKSPACE_ID, path, bytes: [...film], origin: "sync" });
      updates.push({
        versionId: "main",
        operation: "write",
        contentKind: "binary",
        placement: "arriving",
        path,
      } as const);
    }
    const onError = vi.fn();
    const engine = capture(root, { rustEngineSessions: mockLiveSessions(loopback), onError });
    try {
      for (let i = 0; i < 2; i++) {
        await engine.runRelaySync((page) => page(updates));
      }
      expect(await readdir(join(root, "real"))).toEqual([]);
      expect(onError).toHaveBeenCalledTimes(4);
    } finally {
      await engine.stop();
    }
  });

  it("does not duplicate a large file already present under a folder alias on replay", async () => {
    const root = await createTestScratch("relay-replay-alias-");
    await openedLocalState({ workspaceId: WORKSPACE_ID, rootPath: root });
    await mkdir(join(root, "real"));
    await symlink(
      join(root, "real"),
      join(root, "link"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const film = Buffer.alloc(MAX_ENGINE_CAPTURE_BINARY_BYTES + 1, 0xff);
    const path = "link/film.mov";
    await writeFile(join(root, path), film);
    const loopback = new VersionedLoopbackEngine();
    loopback.seedBinaryFile({ workspace: WORKSPACE_ID, path, bytes: [...film], origin: "sync" });
    const engine = capture(root, { rustEngineSessions: mockLiveSessions(loopback) });
    try {
      const update = {
        versionId: "main",
        operation: "write",
        contentKind: "binary",
        placement: "arriving",
        path,
      } as const;
      await engine.runRelaySync((page) => page([update]));
      await engine.runRelaySync((page) => page([update]));
      expect(await readdir(join(root, "real"))).toEqual(["film.mov"]);
      expect(film.equals(await readFile(join(root, path)))).toBe(true);
    } finally {
      await engine.stop();
    }
  });

  async function protectedCopyFiles(root: string): Promise<string[]> {
    const dir = join(root, ".dohc/local/protected-copies");
    const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    return Promise.all(
      names
        .filter((name) => name.endsWith(".json"))
        .map((name) => readFile(join(dir, name), "utf8")),
    );
  }

  it("keeps and restores no protected text through a folder swapped for an outside link after the check", async () => {
    const root = await createTestScratch("relay-protected-copy-");
    const outside = await createTestScratch("relay-protected-copy-");
    await write(outside, ".env", "TOKEN=outside\n");
    await write(root, "real/.env", "TOKEN=inside\n");
    const type = process.platform === "win32" ? "junction" : "dir";
    const link = join(root, "linked");
    await symlink(join(root, "real"), link, type);
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let swap = true;
    vi.mocked(lstat).mockImplementation((async (path: PathLike) => {
      if (swap && String(path) === join(link, ".env")) {
        swap = false;
        await actual.rm(link);
        await actual.symlink(outside, link, type);
      }
      return await actual.lstat(path);
    }) as typeof lstat);
    await openedLocalState({ workspaceId: WORKSPACE_ID, rootPath: root });
    const loopback = new VersionedLoopbackEngine();
    loopback.seedSecretFile({
      workspace: WORKSPACE_ID,
      versionId: "main",
      path: "linked/.env",
      text: "TOKEN=theirs\n",
      origin: "sync",
    });
    const sessions = mockLiveSessions(loopback);
    const engine = capture(root, { rustEngineSessions: sessions, onError: () => undefined });
    try {
      await engine
        .runRelaySync((materializePage) =>
          deliverRelayPage(materializePage, {
            fastForwardedPaths: [
              {
                versionId: "main",
                path: "linked/.env",
                operation: "write" as const,
                contentKind: "secret" as const,
              },
            ],
          }),
        )
        .catch(() => undefined);
      expect((await protectedCopyFiles(root)).join()).not.toContain("TOKEN=outside");

      swap = true;
      await actual.rm(link);
      await actual.symlink(join(root, "real"), link, type);
      const copies = protectedWriteCopies({ workspaceId: WORKSPACE_ID, rootPath: root });
      await copies.keep("linked/.env", "TOKEN=mine\n", "main");
      for (const [, id] of await copies.list())
        await engine.restoreProtectedCopy(id).catch(() => undefined);
      const { secretStore } = createCaptureLiveStores(
        { workspaceId: WORKSPACE_ID, rootPath: root, attachmentId: WORKSPACE_ATTACHMENT_ID },
        sessions,
      );
      expect(
        await secretStore.secretTextRecorded({
          workspaceId: WORKSPACE_ID,
          path: "linked/.env",
          text: "TOKEN=outside\n",
        }),
      ).toBe(false);
    } finally {
      vi.mocked(lstat).mockReset();
      await engine.stop();
    }
  });

  async function deliverRelayPage<
    T extends {
      fastForwardedPaths: readonly RelayMaterializedPath[];
    },
  >(
    materializePage: MaterializeRelayPullPage,
    result: T,
    commit: () => Promise<void> = async () => undefined,
  ): Promise<T> {
    await materializePage(result.fastForwardedPaths);
    await commit();
    return result;
  }

  it("includes the pinned version when sizing file lookups for a relay page", async () => {
    const root = await createTestScratch("resolve-page-");
    await openedLocalState({ workspaceId: WORKSPACE_ID, rootPath: root });
    const loopback = new VersionedLoopbackEngine();
    // The targets alone take 49,141 bytes. With the version and keys they exceed 48 KiB.
    const first = "a".repeat(103) + ".md";
    const dir = "界".repeat(60);
    const paths = [
      first,
      ...Array.from({ length: 127 }, (_, i) => `${dir}/${dir}/${String(i).padStart(9, "0")}.md`),
    ];
    const page: RelayMaterializedPath[] = paths.map((path) => {
      loopback.seedTextFile({
        workspace: WORKSPACE_ID,
        versionId: "main",
        path,
        text: "new",
        origin: "sync",
      });
      return { path, versionId: "main", operation: "write", contentKind: "text" };
    });
    await write(root, first, "local");
    const requests: Request[] = [];
    const engine = liveCapture(root, loopback, { requests });
    try {
      await engine.runRelaySync((apply) => apply(page));
      // A checked pull no longer needs a History lookup to keep a local
      // save. Exercise the bounded resolver explicitly on the same page.
      expect(requests.filter((r) => r.method === "files.resolve")).toEqual([]);
      const batches: unknown[] = [];
      await resolveEngineFileTargets(
        {
          resolveFiles: async ({ versionId, targets }) => {
            batches.push({ versionId, targets });
            return {
              versionId: "main",
              results: targets.map(() => ({ status: "invalid" as const })),
            };
          },
        },
        WORKSPACE_ID,
        paths.map((path) => ({ path })),
        undefined,
        "main",
      );
      expect(batches).toEqual([
        { versionId: "main", targets: paths.slice(0, -1).map((path) => ({ path })) },
        { versionId: "main", targets: [{ path: paths.at(-1) }] },
      ]);
      expect(await readFile(join(root, paths.at(-1)!), "utf8")).toBe("new");
    } finally {
      await engine.stop();
    }
  });

  // Data-safety gate finding: the relay fetch cursor must only commit after
  // the pulled state is safely on disk. A failed materialization leaves the
  // cursor un-advanced so the next pass retries the same ops.
  it("commits the relay fetch cursor only after disk materialization succeeds", async () => {
    const root = await createTestScratch("dohc-engine-capture-");
    const loopback = new VersionedLoopbackEngine();
    const requests: Request[] = [];
    const engine = liveCapture(root, loopback, { requests });
    loopback.seedTextFile({
      workspace: WORKSPACE_ID,
      versionId: "main",
      path: "notes/remote.md",
      text: "remote machine wrote this\n",
      origin: "sync",
    });

    await write(root, "notes/remote.md/keep.txt", "mine\n");
    const commit = vi.fn(async () => {});
    const pullResult = () => ({
      fastForwardedPaths: [
        {
          versionId: "main",
          path: "notes/remote.md",
          operation: "write" as const,
          contentKind: "text" as const,
        },
      ],
    });
    await expect(
      engine.runRelaySync(
        async (materializePage) => await deliverRelayPage(materializePage, pullResult(), commit),
      ),
    ).rejects.toThrow("Could not update notes/remote.md on disk:");
    expect(commit).not.toHaveBeenCalled();

    await rm(join(root, "notes/remote.md"), { recursive: true, force: true });
    await engine.runRelaySync(
      async (materializePage) => await deliverRelayPage(materializePage, pullResult(), commit),
    );
    expect(commit).toHaveBeenCalledTimes(1);
    expect(await readFile(join(root, "notes/remote.md"), "utf8")).toBe(
      "remote machine wrote this\n",
    );

    await engine.runRelaySync(async (apply) => {
      const before = requests.length;
      await apply([]);
      expect(requests).toHaveLength(before);
    });
    await engine.stop();
  });

  it("leaves out a file set aside, and finishes a page whose late file can't be written", async () => {
    const root = await createTestScratch("dohc-engine-capture-");
    const loopback = new VersionedLoopbackEngine();
    const onError = vi.fn();
    const engine = liveCapture(root, loopback, { onError });
    const page: RelayMaterializedPath[] = [];
    for (const [path, placement] of [
      ["renders/a.md", "setAside"],
      ["blocked.md", "arriving"],
      ["late.md", "arriving"],
      ["names~1.md", "stored"],
      ["plan.md", undefined],
    ] as const) {
      loopback.seedTextFile({
        workspace: WORKSPACE_ID,
        versionId: "main",
        path,
        text: `${path}\n`,
        origin: "sync",
      });
      page.push({
        versionId: "main",
        path,
        operation: "write",
        contentKind: "text",
        ...(placement ? { placement } : {}),
      });
    }
    await write(root, "blocked.md/keep.txt", "mine\n");
    try {
      await engine.runRelaySync((materializePage) => materializePage(page));
    } finally {
      await engine.stop();
    }
    expect((await readdir(root)).filter((name) => !name.startsWith(".")).toSorted()).toEqual([
      "blocked.md",
      "late.md",
      "names~1.md",
      "plan.md",
    ]);
    expect(onError).toHaveBeenCalledExactlyOnceWith("arrival of blocked.md", expect.anything());
  });
});

describe("createDefaultDiskWriter symlink containment", () => {
  it("refuses to write through a symlink leaf", async () => {
    const root = await createTestScratch("dohc-engine-capture-");
    const outside = await createTestScratch("dohc-engine-capture-");
    await write(outside, "target.md", "original outside content\n");
    await symlink(join(outside, "target.md"), join(root, "notes.md"));

    const writer = createDefaultDiskWriter(root);
    await expect(writer.writeTextFile(join(root, "notes.md"), "engine text\n")).rejects.toThrow(
      /symlink/,
    );
    expect(await readFile(join(outside, "target.md"), "utf8")).toBe("original outside content\n");
  });

  it("refuses a delete through an alias of .dohc", async () => {
    const root = await createTestScratch("dohc-engine-capture-");
    await write(root, ".dohc/settings.json", "{}\n");
    await symlink(join(root, ".dohc"), join(root, "meta"), "dir");
    const writer = createDefaultDiskWriter(root);
    for (const path of [
      join(root, "meta", "settings.json"),
      join(root, "meta", "absent", "x.md"),
    ]) {
      await expect(writer.deletePath(path)).rejects.toThrow(
        /Engine delete path leads to a reserved area/,
      );
    }
    expect(await readdir(join(root, ".dohc"))).toEqual(["settings.json"]);
  });
});

describe("createDefaultDiskWriter replaces a file whole", () => {
  const actualFs = () => vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const restoreFs = () => {
    for (const mocked of [open, rename, rm, writeFile]) vi.mocked(mocked).mockRestore();
  };

  it("keeps the old bytes and leaves no temp file when a write fails partway", async () => {
    const root = await createTestScratch("dohc-engine-capture-");
    await write(root, "notes.md", "old");
    const fs = await actualFs();
    const diskFull = Object.assign(new Error("ENOSPC: no space left on device"), {
      code: "ENOSPC",
    });
    // Every write stops after two bytes, as a full disk leaves it.
    vi.mocked(writeFile).mockImplementation(async (file, data) => {
      await fs.writeFile(file, String(data).slice(0, 2));
      throw diskFull;
    });
    vi.mocked(open).mockImplementation(async (...args) => {
      const handle = await fs.open(...args);
      handle.writeFile = async (data) => {
        await handle.write(String(data).slice(0, 2));
        throw diskFull;
      };
      return handle;
    });
    try {
      await expect(
        createDefaultDiskWriter(root).writeTextFile(join(root, "notes.md"), "new contents\n"),
      ).rejects.toBe(diskFull);
    } finally {
      restoreFs();
    }
    expect(await readFile(join(root, "notes.md"), "utf8")).toBe("old");
    expect(await readdir(root)).toEqual(["notes.md"]);
  });

  it.each([
    [
      "deleted",
      (writer: EngineDiskWriter, path: string) => writer.deletePath(path),
      [] as string[],
    ],
    [
      "written again",
      (writer: EngineDiskWriter, path: string) => writer.writeTextFile(path, "TOKEN=rotated\n"),
      [".env"],
    ],
  ])(
    "leaves no copy of a secret a crashed write left behind once the path is %s",
    async (_, next, left) => {
      const root = await createTestScratch("dohc-engine-capture-");
      await write(root, ".env", "TOKEN=old\n");
      const writer = createDefaultDiskWriter(root);
      // The app stops after the temp is flushed and before the rename, so
      // nothing renames or removes the temp. The mocked `rm` is the cleanup in
      // atomicReplaceFile's catch; an earlier `rm` in the write would use it up.
      vi.mocked(rename).mockRejectedValueOnce(new Error("the app stopped"));
      vi.mocked(rm).mockResolvedValueOnce(undefined);
      try {
        await expect(writer.writeTextFile(join(root, ".env"), "TOKEN=secret\n")).rejects.toThrow(
          "the app stopped",
        );
      } finally {
        restoreFs();
      }
      const crashed = (await readdir(root)).filter((name) => name.startsWith(".dohc-write-"));
      expect(crashed).toHaveLength(1);
      expect(await readFile(join(root, crashed[0]!), "utf8")).toBe("TOKEN=secret\n");

      await next(writer, join(root, ".env"));
      expect(await readdir(root)).toEqual(left);
    },
  );
});

describe("workspaceEngineCapture agent attribution", () => {
  it("writes an authored change only while the file is as it was read", async () => {
    const root = await createTestScratch("dohc-engine-capture-");
    const engine = liveCapture(root, new VersionedLoopbackEngine());
    const target = join(root, "automations.yaml");
    await writeFile(target, "version: 1\n");
    // The loopback engine models agent authors; the daemon takes an automation's the same way.
    const author = {
      kind: "agent",
      agentId: "test-agent",
      onBehalfOf: "local",
      agentRunId: "spawn",
    } as const;

    await expect(
      engine.writeAuthoredFile(target, "changed\n", author, {
        expectedContentHash: sha256Utf8("something else\n"),
      }),
    ).rejects.toBeInstanceOf(AuthoredTextChangedError);
    expect(await readFile(target, "utf8")).toBe("version: 1\n");

    await engine.writeAuthoredFile(target, "version: 1\nautomations: []\n", author, {
      expectedContentHash: sha256Utf8("version: 1\n"),
    });
    expect(await readFile(target, "utf8")).toBe("version: 1\nautomations: []\n");
    expect(await liveMomentAuthors(engine)).toContainEqual([author]);
    await engine.stop();
  });

  it("tells an agent to read a file History has not taken in before writing again", async () => {
    const root = await createTestScratch("dohc-engine-capture-");
    const behind = new Proxy(new VersionedLoopbackEngine(), {
      get(target, property, receiver) {
        if (property !== "sendRequest") return Reflect.get(target, property, receiver);
        return async (request: Request) => {
          if (request.method === VERSIONED_METHOD.textWrite)
            throw new VersionedTextStoreError("history-behind-disk", "history-behind-disk");
          return target.sendRequest(request);
        };
      },
    });
    const engine = liveCapture(root, behind);
    const target = join(root, "plan.md");
    await writeFile(target, "edited outside\n");
    const author = { kind: "agent", agentId: "test-agent", onBehalfOf: "local" } as const;

    const refused = engine.writeAuthoredFile(target, "agent text\n", author);
    await expect(refused).rejects.toBeInstanceOf(HistoryBehindDiskError);
    await expect(refused).rejects.toThrow("write again with its current hash as expectedSha256");
    // The window's save writes the file itself when History cannot take the write.
    await expect(
      engine.writeAuthoredFile(target, "agent text\n", author, { typedNotReady: true }),
    ).rejects.toBeInstanceOf(CaptureNotReadyError);
    expect(await readFile(target, "utf8")).toBe("edited outside\n");
    await engine.stop();
  });

  const willNotHelp = "Writing again will not help";
  const onceMore = "If you are told this again, write it under another path";
  it.each([
    [
      "held",
      'changes the file as the "Outside edit not recorded" notice for it describes',
      willNotHelp,
    ],
    ["conflict", "set that version aside. History never took in that change", willNotHelp],
    ["too-big", "over the 10 MB History can take in", willNotHelp],
    ["missing", "plan.md is not on disk, and History never took in its last version", onceMore],
    ["untracked", "History has no version of the file at plan.md", onceMore],
    ["refused", "History could not take in plan.md as it is on disk", onceMore],
  ])(
    "tells an agent what will work when History cannot take in the file: %s",
    async (reason, words, next) => {
      const root = await createTestScratch("dohc-engine-capture-");
      const code = `history-behind-disk-${reason}` as VersionedTextStoreErrorCode;
      const behind = new Proxy(new VersionedLoopbackEngine(), {
        get(target, property, receiver) {
          if (property !== "sendRequest") return Reflect.get(target, property, receiver);
          return async (request: Request) => {
            if (request.method === VERSIONED_METHOD.textWrite)
              throw new VersionedTextStoreError(code, code);
            return target.sendRequest(request);
          };
        },
      });
      const engine = liveCapture(root, behind);
      const target = join(root, "plan.md");
      await writeFile(target, "edited outside\n");
      const author = { kind: "agent", agentId: "test-agent", onBehalfOf: "local" } as const;

      const refused = engine.writeAuthoredFile(target, "agent text\n", author);
      await expect(refused).rejects.toMatchObject({ name: "HistoryBehindDiskError", reason });
      await expect(refused).rejects.toThrow(words);
      await expect(refused).rejects.toThrow(next);
      await expect(refused).rejects.not.toThrow(
        "changed outside dohc and History has not taken in",
      );
      expect(await readFile(target, "utf8")).toBe("edited outside\n");
      await engine.stop();
    },
  );

  it("records the files an import adds during a run under the person, while capture records nothing", async () => {
    const root = await createTestScratch("dohc-engine-capture-");
    const requests: Request[] = [];
    const engine = liveCapture(root, new VersionedLoopbackEngine(), { requests });
    const sent = (method: string) => requests.findIndex((request) => request.method === method);

    // With no agent running, capture credits nobody, so the import holds nothing.
    await engine.addFilesAs(
      RESTORER,
      async () => [],
      (paths) => paths,
    );
    expect(sent("capture.hold")).toBe(-1);
    await engine.setActiveAgentRun(AGENT_RUN);

    const outcome = await engine.addFilesAs(
      RESTORER,
      async () => {
        expect(sent("capture.hold")).toBeGreaterThanOrEqual(0);
        await write(root, "notes/trip.txt", "Trip notes\n");
        await write(root, "notes/dot.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00]));
        return { imported: ["notes/trip.txt", "notes/dot.png"] };
      },
      (result) => result.imported,
    );

    expect(outcome.imported).toEqual(["notes/trip.txt", "notes/dot.png"]);
    expect(await liveMomentAuthors(engine)).toEqual([[RESTORER], [RESTORER]]);
    expect(sent("capture.release")).toBeGreaterThan(sent(VERSIONED_METHOD.textWrite));

    // A copy that fails once it started is not run again.
    let copies = 0;
    const failed = engine.addFilesAs(
      RESTORER,
      async () => {
        copies += 1;
        throw new Error("The copy failed.");
      },
      () => [],
    );
    await expect(failed).rejects.toThrow("The copy failed.");
    expect(copies).toBe(1);
    await engine.stop();
  });

  it("credits a run that starts during an import only after the import landed", async () => {
    const root = await createTestScratch("dohc-engine-capture-");
    const requests: Request[] = [];
    const engine = liveCapture(root, new VersionedLoopbackEngine(), { requests });
    const sent = (method: string) => requests.findIndex((request) => request.method === method);
    let landed = -1;

    await engine.addFilesAs(
      RESTORER,
      async () => {
        await write(root, "notes/trip.txt", "Trip notes\n");
        // The person asks the agent for something while the copy goes on.
        const starting = engine.setActiveAgentRun(AGENT_RUN);
        // Time for a run start that does not wait to reach the engine.
        await new Promise((resolve) => setTimeout(resolve, 50));
        await write(root, "notes/dot.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00]));
        landed = requests.length;
        void starting;
        return ["notes/trip.txt", "notes/dot.png"];
      },
      (paths) => paths,
    );
    await engine.flush();

    // Capture records the import with nobody's name before the agent is credited.
    expect(sent("capture.setAuthor")).toBeGreaterThanOrEqual(landed);
    expect(requests.slice(landed, sent("capture.setAuthor")).map((r) => r.method)).toContain(
      "capture.flush",
    );
    await engine.stop();
  });

  it("starts a run during an import that never finishes once the wait runs out", async () => {
    const root = await createTestScratch("dohc-engine-capture-");
    const engine = liveCapture(root, new VersionedLoopbackEngine());
    void engine.addFilesAs(
      RESTORER,
      () => new Promise<string[]>(() => {}),
      (paths) => paths,
    );
    vi.mocked(sleep).mockResolvedValueOnce(undefined);

    await engine.setActiveAgentRun(AGENT_RUN);
    expect(vi.mocked(sleep)).toHaveBeenCalledWith(10_000, undefined, expect.anything());
    await engine.stop();
  });

  it("records files added inside the version lock in its turn, and queues work that outlives it", async () => {
    const root = await createTestScratch("dohc-engine-capture-");
    const requests: Request[] = [];
    const engine = liveCapture(root, new VersionedLoopbackEngine(), { requests });
    await engine.setActiveAgentRun(AGENT_RUN);
    const addGuests = (path: string) =>
      engine.addFilesAs(
        RESTORER,
        async () => {
          await write(root, path, "{}\n");
          return [path];
        },
        (paths) => paths,
      );

    // Making a Collection writes its sources while holding the version lock.
    expect(await engine.withVersionLock(() => addGuests("Guests/dataset.json"))).toEqual([
      "Guests/dataset.json",
    ]);
    expect(await liveMomentAuthors(engine)).toEqual([[RESTORER]]);

    let go!: () => void;
    const gate = new Promise<void>((resolve) => (go = resolve));
    let late!: Promise<string[]>;
    await engine.withVersionLock(async () => {
      late = gate.then(() => addGuests("Hosts/dataset.json"));
    });
    // Work the first lock left running waits for the lock someone holds now,
    // so it never holds capture alongside that lock's own add.
    await engine.withVersionLock(async () => {
      go();
      await addGuests("Hosts/plan.txt");
    });
    expect(await late).toEqual(["Hosts/dataset.json"]);
    let holds = 0;
    for (const { method } of requests) {
      if (method === "capture.hold") holds += 1;
      if (method === "capture.release") holds -= 1;
      expect(holds).toBeLessThanOrEqual(1);
    }
    expect(requests.filter(({ method }) => method === "capture.hold")).toHaveLength(3);
    await engine.stop();
  });

  it("records a dropped folder's rule before the files it hides, and nothing through a link", async () => {
    const root = await createTestScratch("dohc-engine-capture-");
    const engine = liveCapture(root, new VersionedLoopbackEngine());
    const elsewhere = await createTestScratch("dohc-engine-capture-elsewhere-");
    await write(elsewhere, "key.txt", "not the person's\n");
    await mkdir(join(root, "notes"), { recursive: true });
    await engine.setActiveAgentRun(AGENT_RUN);

    await engine.addFilesAs(
      RESTORER,
      async () => {
        await write(root, "Plans/salary.md", "Salary\n");
        await write(root, "Plans/.dohc-access", "members: none\n");
        // The folder the copy made is a link by the time History reads it.
        await symlink(elsewhere, join(root, "notes/photos"), "junction");
        return ["Plans/salary.md", "Plans/.dohc-access", "notes/photos/key.txt"];
      },
      (paths) => paths,
    );

    const moments = (await engine.listMoments({ limit: 50 })).moments;
    expect(moments.map((moment) => moment.path).reverse()).toEqual([
      "Plans/.dohc-access",
      "Plans/salary.md",
    ]);
    await engine.stop();
  });
});
