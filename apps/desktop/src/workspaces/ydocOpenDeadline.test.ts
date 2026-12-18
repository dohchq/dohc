import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  DaemonRefusalError,
  YDOC_OPEN_DEADLINE_MS,
  YdocOpenTimedOutError,
  type Request,
  type Response,
  type Event,
} from "@dohc/workspace-engine-client";
import { VersionedLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import {
  EngineRequestDeadlineError,
  EngineWorkspaceRetryDeadlineError,
  EngineWorkspaceSessions,
  isEngineWorkspaceOpenRefusedError,
  type EngineWorkspaceRunOptions,
} from "@dohc/workspace-engine-client/daemon";
import { daemonCaptureLifecycleAnswer, mockLiveSessions } from "../testing/liveEngineSessions";
import {
  YDOC_OPEN_RETRY_DEADLINE_MS,
  YDocUncapturedArtifactError,
  createWorkspaceEngineCapture as createAttachedWorkspaceEngineCapture,
  type WorkspaceEngineCaptureOptions,
} from "./workspaceEngineCapture";

import { createTestScratch } from "./testTemp";
function createWorkspaceEngineCapture(
  options: Omit<WorkspaceEngineCaptureOptions, "attachmentId">,
) {
  return createAttachedWorkspaceEngineCapture({
    ...options,
    attachmentId: Symbol(`test-workspace-attachment:${options.workspaceId}`),
  });
}

// One document open may not hold the capture chain for the whole
// six-attempt transport ladder. The deadline lives in the sessions layer
// (engineWorkspaceSessions.test.ts proves what it does); these prove the
// desktop passes it for exactly the open that holds the chain, and record
// the measured healthy range the limit sits beyond.

const WORKSPACE_ID = "ydoc-open-deadline-test";

async function write(root: string, path: string, contents: string) {
  const absolute = join(root, path);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, contents);
}

function recordingSessions(): {
  sessions: EngineWorkspaceSessions;
  runOptions: Array<EngineWorkspaceRunOptions | undefined>;
} {
  const sessions = mockLiveSessions(new VersionedLoopbackEngine());
  const runOptions: Array<EngineWorkspaceRunOptions | undefined> = [];
  const originalRun = sessions.run.bind(sessions);
  sessions.run = ((workspace, operation, options) => {
    runOptions.push(options);
    return originalRun(workspace, operation, options);
  }) as typeof sessions.run;
  return { sessions, runOptions };
}

function captureWith(root: string, sessions: EngineWorkspaceSessions, onProviderOpen = () => {}) {
  const doc = new Y.Doc();
  doc.getText("plainText").insert(0, "seed");
  return createWorkspaceEngineCapture({
    workspaceId: WORKSPACE_ID,
    rootPath: root,
    rustEngineSessions: sessions,
    // The loopback speaks no ydoc.* method, so the provider is stubbed at the
    // same seam the drift/buffer fixtures use. head "present" keeps the open
    // off the absent-head disk checks — this file is about the chain hold,
    // not the admission rules.
    openRustYDocProviderSession: async () => {
      onProviderOpen();
      return {
        doc,
        initialUpdate: Y.encodeStateAsUpdate(doc),
        contentKind: "plaintext" as const,
        path: "note.md",
        head: "present" as const,
        lineage: "existing" as const,
        unsettled: false,
        applyLocalUpdate: async () => undefined,
        settleNow: async () => ({ sha256: "a".repeat(64), content: "" }) as never,
        applyExternalMarkdownEdit: async () => ({ kind: "merged" }) as never,
        close: async () => undefined,
        evict: async () => undefined,
      };
    },
  });
}

describe("the document open's capture-chain hold", () => {
  // The daemon's answer to opening a file a new folder's import has not
  // captured yet. The active version is not fenced: only this open waits.
  const importRefusal = () =>
    new DaemonRefusalError(
      {
        code: "OVERLOADED",
        message: "Workspace is still updating. Try again.",
        retry: "afterBackoff",
      },
      undefined,
    );

  function importingClient(loopback: VersionedLoopbackEngine) {
    const handlers = new Set<(event: Event) => void>();
    const methods: string[] = [];
    return {
      handlers,
      methods,
      wake(name: "capture.importProgress" | "capture.initialSettled") {
        for (const handler of [...handlers])
          handler({
            name,
            payload: { workspaceId: WORKSPACE_ID },
            seq: 1,
            sessionGeneration: 1,
          });
      },
      client: {
        close: () => undefined,
        onEvent(handler: (event: Event) => void) {
          handlers.add(handler);
          return () => {
            handlers.delete(handler);
          };
        },
        async sendRequest(request: Request): Promise<Response> {
          methods.push(request.method);
          if (request.method === "workspace.open") {
            return { id: request.id, result: { workspace: WORKSPACE_ID } };
          }
          if (request.method === "workspace.close") {
            return { id: request.id, result: { closed: true } };
          }
          return daemonCaptureLifecycleAnswer(request) ?? (await loopback.sendRequest(request));
        },
      },
    };
  }

  it("opens the document once the import captures it, before the import settles", async () => {
    const root = await createTestScratch("dohc-ydoc-capture-wake-");
    await write(root, "note.md", "hello\n");
    const daemon = importingClient(new VersionedLoopbackEngine());
    const sleep = vi.fn(async () => undefined);
    let captured = false;
    let providerOpens = 0;
    const sessions = new EngineWorkspaceSessions({ currentClient: () => daemon.client }, { sleep });
    const engine = captureWith(root, sessions, () => {
      providerOpens += 1;
      if (!captured) throw importRefusal();
    });
    engine.start();
    await engine.flush();
    vi.useFakeTimers();
    const methodsBefore = daemon.methods.length;
    const opening = engine.openYDocSession({ path: "note.md", onRemoteUpdate: () => undefined });
    try {
      await vi.advanceTimersByTimeAsync(42_000);
      expect(daemon.methods.slice(methodsBefore)).toContain("versions.active");
      expect(providerOpens).toBe(1);
      daemon.wake("capture.importProgress");
      await vi.advanceTimersByTimeAsync(0);
      expect(providerOpens).toBe(2);
      captured = true;
      daemon.wake("capture.importProgress");
      await opening;
      expect(providerOpens).toBe(3);
      expect(sleep).not.toHaveBeenCalled();
      expect(daemon.handlers.size).toBe(0);
    } finally {
      captured = true;
      sessions.beginShutdown();
      await opening.catch(() => undefined);
      vi.useRealTimers();
      await engine.stop();
    }
  });

  it("frees the chain at the ydoc.open bound when the daemon never answers", async () => {
    // The retry budget above bounds retry waiting, and a daemon that
    // accepts `ydoc.open` and then says nothing never fails once — so before
    // this bound the chain was held for as long as the silence lasted.
    const root = await createTestScratch("dohc-ydoc-deadline-");
    await write(root, "note.md", "hello\n");
    const loopback = new VersionedLoopbackEngine();
    // The EngineClient seam, and only it: a deadlined request arms a timer at
    // `request.deadlineMs` and rejects with EngineRequestDeadlineError
    // (engineClient.ts, `sendRequest`). Everything else answers normally, so
    // the open reaches `ydoc.open` through the real provider and the real
    // adapter rather than a stub standing in for them.
    const client = {
      close: () => undefined,
      onEvent: () => () => undefined,
      async sendRequest(request: Request): Promise<Response> {
        if (request.method === "workspace.open") {
          return { id: request.id, result: { workspace: String(WORKSPACE_ID) } };
        }
        if (request.method === "workspace.close") {
          return { id: request.id, result: { closed: true } };
        }
        if (request.method === "ydoc.open") {
          const deadlineMs = request.deadlineMs;
          if (deadlineMs === undefined || deadlineMs === null) {
            return await new Promise<never>(() => undefined);
          }
          return await new Promise<never>((_resolve, reject) => {
            setTimeout(() => {
              reject(new EngineRequestDeadlineError(request.id, request.method, deadlineMs));
            }, deadlineMs);
          });
        }
        return daemonCaptureLifecycleAnswer(request) ?? (await loopback.sendRequest(request));
      },
    };
    const sessions = new EngineWorkspaceSessions({ currentClient: () => client });
    const engine = createWorkspaceEngineCapture({
      workspaceId: WORKSPACE_ID,
      rootPath: root,
      rustEngineSessions: sessions,
    });
    engine.start();
    await engine.flush();

    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    try {
      const opening = engine
        .openYDocSession({ path: "note.md", onRemoteUpdate: () => undefined })
        .catch((error: unknown) => error);
      // Ordinary chain traffic, queued behind the open. Whether it runs is how
      // "the chain is held" is observed rather than asserted.
      let chainFreed = false;
      const queued = engine
        .listMoments({ limit: 1 })
        .then(() => {
          chainFreed = true;
        })
        .catch(() => {
          chainFreed = true;
        });

      await vi.advanceTimersByTimeAsync(YDOC_OPEN_DEADLINE_MS - 1);
      expect(chainFreed).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      const refusal = await opening;
      expect(
        refusal,
        "translate the deadline into a plain transport error -> the run ladder retries it, each retry costs another full bound, and the refusal that eventually reaches main names the retry budget instead of the limit that actually fired.",
      ).toBeInstanceOf(YdocOpenTimedOutError);
      expect((refusal as Error).message).toContain(
        `The ydoc.open deadlineMs limit of ${YDOC_OPEN_DEADLINE_MS}ms was reached`,
      );
      // The surface answer must be read-only with a retry, never the
      // writable plain editor.
      expect(isEngineWorkspaceOpenRefusedError(refusal)).toBe(true);
      await queued;
      expect(chainFreed).toBe(true);
    } finally {
      vi.useRealTimers();
      await engine.stop();
    }
  });

  // The absent-head branches refuse by releasing the
  // session and then throwing a refusal that describes the DISK. That release
  // runs inside the same budget the task opened, so a flaky transport can
  // leave it spent — and then the close rejects with the deadline error, the
  // daemon still holds the restart-safe session, and the refusal thrown in its
  // place is one main answers with a plain `available:false`. The renderer
  // hands the user a writable plain editor over a session the engine has not
  // released: a double writer.
  describe("a release the budget refused is not a disk verdict", () => {
    it("discharges the session it could not release, so the retry binds", async () => {
      const root = await createTestScratch("dohc-ydoc-deadline-");
      await write(root, "note.md", "uncaptured bytes\n");
      const { sessions } = recordingSessions();
      const doc = new Y.Doc();
      let opens = 0;
      let closes = 0;
      let evicts = 0;
      const engine = createWorkspaceEngineCapture({
        workspaceId: WORKSPACE_ID,
        rootPath: root,
        rustEngineSessions: sessions,
        openRustYDocProviderSession: async () => {
          opens += 1;
          // Open 1 binds absent-head over content and refuses. Open 2 is the
          // user's retry, by which point the racing update has landed — the
          // daemon has a head, so the document binds normally.
          const absent = opens === 1;
          return {
            doc,
            initialUpdate: Y.encodeStateAsUpdate(doc),
            contentKind: "plaintext" as const,
            path: "note.md",
            head: absent ? ("absent" as const) : ("present" as const),
            lineage: absent ? ("absent" as const) : ("existing" as const),
            unsettled: false,
            applyLocalUpdate: async () => undefined,
            settleNow: async () => ({ sha256: "a".repeat(64), content: "" }) as never,
            applyExternalMarkdownEdit: async () => ({ kind: "merged" }) as never,
            close: async () => {
              closes += 1;
              if (closes === 1) {
                throw new EngineWorkspaceRetryDeadlineError(
                  WORKSPACE_ID,
                  "withRetryBudget budgetMs",
                  YDOC_OPEN_RETRY_DEADLINE_MS,
                  "since the first failure",
                  YDOC_OPEN_RETRY_DEADLINE_MS,
                  YDOC_OPEN_RETRY_DEADLINE_MS,
                  2,
                  new Error("transport-error"),
                );
              }
            },
            evict: async () => {
              evicts += 1;
            },
          };
        },
      });
      engine.start();
      await engine.flush();

      const refusal = await engine
        .openYDocSession({ path: "note.md", onRemoteUpdate: () => undefined })
        .catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(EngineWorkspaceRetryDeadlineError);

      const session = await engine.openYDocSession({
        path: "note.md",
        onRemoteUpdate: () => undefined,
      });
      expect(session.doc).toBe(doc);
      expect(closes).toBe(2);
      // And it closed it — a spent transport budget is waited out, never
      // evicted.
      expect(evicts).toBe(0);

      await session.close({ settle: false });
      await engine.stop();
    });

    it("evicts a dirty orphan instead of settling it over the file", async () => {
      // The discharge must release on the same terms as the release that
      // orphaned the session. Without `settleOnRefusal: false`, a repeated
      // UnsettledClose escalates to a settling close inside the provider. The
      // doc this session holds was seeded from neither a head nor a snapshot,
      // so settling it writes what replication delivered over bytes the
      // watcher has not captured yet, which is what rule 1 refuses the open
      // to prevent.
      //
      // A close that keeps refusing must not leave the orphan retained and
      // holding its lease: on a path no capture will ever reach
      // (policy-excluded, or over the 10 MiB capture limit) the document
      // would stay read-only until the daemon restarted. The orphan evicts:
      // the daemon lets go of the session while its lineage stays durable, so
      // nothing is written and nothing is discarded.
      const root = await createTestScratch("dohc-ydoc-deadline-");
      const uncaptured = "bytes the watcher has not ingested yet\n";
      await write(root, "note.md", uncaptured);
      const { sessions } = recordingSessions();
      const doc = new Y.Doc();
      const closeCalls: Array<{ settle?: boolean; settleOnRefusal?: boolean }> = [];
      let evicts = 0;
      const engine = createWorkspaceEngineCapture({
        workspaceId: WORKSPACE_ID,
        rootPath: root,
        rustEngineSessions: sessions,
        openRustYDocProviderSession: async () => ({
          doc,
          initialUpdate: Y.encodeStateAsUpdate(doc),
          contentKind: "plaintext" as const,
          path: "note.md",
          head: "absent" as const,
          lineage: "absent" as const,
          unsettled: false,
          applyLocalUpdate: async () => undefined,
          settleNow: async () => ({ sha256: "a".repeat(64), content: "" }) as never,
          applyExternalMarkdownEdit: async () => ({ kind: "merged" }) as never,
          close: async (closeOptions?: { settle?: boolean; settleOnRefusal?: boolean }) => {
            closeCalls.push({ ...closeOptions });
            throw new DaemonRefusalError(
              {
                code: "INVALID_PARAMS",
                message: "ydoc-unsettled-close",
                retry: "no",
              },
              undefined,
            );
          },
          evict: async () => {
            evicts += 1;
          },
        }),
      });
      engine.start();
      await engine.flush();

      const first = await engine
        .openYDocSession({ path: "note.md", onRemoteUpdate: () => undefined })
        .catch((error: unknown) => error);
      // The session is gone, so the refusal may describe the disk again: the
      // file is really there and the plain editor shows its real bytes.
      expect(
        first,
        "drop the evict fallback (#665) -> a YDocSessionUnreleasedError, an orphan holding its lease, and a path that stays read-only until the daemon restarts.",
      ).toBeInstanceOf(YDocUncapturedArtifactError);
      expect(evicts).toBe(1);

      const retry = await engine
        .openYDocSession({ path: "note.md", onRemoteUpdate: () => undefined })
        .catch((error: unknown) => error);
      expect(retry).toBeInstanceOf(YDocUncapturedArtifactError);
      expect(evicts).toBe(2);

      expect(
        closeCalls,
        "discharge with `{ settle: false }` alone -> the provider escalates the repeated refusal to a settling close, and the doc lands on top of the user's uncaptured bytes.",
      ).toEqual([
        { settle: false, settleOnRefusal: false },
        { settle: false, settleOnRefusal: false },
      ]);
      expect(await readFile(join(root, "note.md"), "utf8")).toBe(uncaptured);
      await engine.stop();
    });
  });
});
