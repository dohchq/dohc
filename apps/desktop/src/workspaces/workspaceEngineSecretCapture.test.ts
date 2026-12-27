import { VERSIONED_METHOD, type Request, type Response } from "@dohc/workspace-engine-client";
import { VersionedLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import { mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import * as fsPromises from "node:fs/promises";

// A built-in ESM module's namespace is not configurable, so `vi.spyOn`
// cannot wrap it directly — `vi.mock` with `importOriginal` is the
// supported way to keep the real implementation while tracking calls
// (used only by the plaintext-reader isolation pin below; every other
// test in this file calls through unchanged).
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { mockDaemonSessions, mockLiveSessions } from "../testing/liveEngineSessions";
import {
  createWorkspaceEngineCapture,
  type WorkspaceEngineCapture,
} from "./workspaceEngineCapture";

import { createTestScratch } from "./testTemp";

const RESTORER = { kind: "human", humanId: "local-person" } as const;

const MARKER = "DESKTOP_SECRET_MARKER_31337";
const ENV_A = `API_KEY=${MARKER}\n`;
const ENV_B = `API_KEY=${MARKER}\nEXTRA=b\n`;

async function write(root: string, path: string, contents: string) {
  const absolute = join(root, path);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, contents);
}

async function readText(root: string, path: string): Promise<string | null> {
  try {
    return await readFile(join(root, path), "utf8");
  } catch {
    return null;
  }
}

function daemonCapture(
  root: string,
  loopback: VersionedLoopbackEngine,
  requests?: Request[],
): WorkspaceEngineCapture {
  const workspaceId = "engine-secret-test";
  return createWorkspaceEngineCapture({
    workspaceId,
    rootPath: root,
    attachmentId: Symbol("test-workspace-attachment"),
    rustEngineSessions: mockDaemonSessions({ rootPath: root, workspaceId, loopback, requests }),
  });
}

class SecretMergeLoopbackEngine extends VersionedLoopbackEngine {
  override async sendRequest(request: Request): Promise<Response> {
    if (request.method === "conflicts.list") {
      return {
        id: request.id,
        result: { conflicts: [], nextAfterConflictId: null },
      };
    }
    return await super.sendRequest(request);
  }
}

describe("secret capture through the desktop pipeline (daemon path)", () => {
  it("captures metadata-only .env batches, coalesces no-op rewrites, and retires deletions", async () => {
    const root = await createTestScratch("dohc-engine-secret-");
    await write(root, ".env", ENV_A);
    const loopback = new VersionedLoopbackEngine();
    const requests: Request[] = [];
    const engine = daemonCapture(root, loopback, requests);
    engine.start();
    await engine.flush();

    const methods = requests.map((request) => request.method);
    expect(methods).toContain("workspace.open");
    expect(methods).not.toContain(VERSIONED_METHOD.secretsWrite);
    expect(loopback.requests.map((request) => request.method)).toContain(
      VERSIONED_METHOD.secretsWrite,
    );

    engine.observeFileEvents([{ path: ".env", operation: "update" }]);
    await engine.flush();
    let page = await engine.listMoments();
    let protectedMoments = page.moments.filter((moment) => moment.protected);
    expect(protectedMoments).toHaveLength(1);
    expect(protectedMoments[0].path).toBe(".env");
    expect(protectedMoments[0].metadata.summary).toBe("Updated .env");
    expect(JSON.stringify(protectedMoments[0]).includes(MARKER)).toBe(false);

    const detail = await engine.readMoment(protectedMoments[0].id);
    expect(detail?.protected).toBe(true);
    expect(JSON.stringify(detail).includes(MARKER)).toBe(false);
    expect(requests.map((request) => request.method)).toContain(VERSIONED_METHOD.secretsMomentsGet);

    await write(root, ".env", ENV_B);
    engine.observeFileEvents([{ path: ".env", operation: "update" }]);
    await engine.flush();
    page = await engine.listMoments();
    expect(page.moments.filter((moment) => moment.protected)).toHaveLength(2);

    await rm(join(root, ".env"));
    engine.observeFileEvents([{ path: ".env", operation: "delete" }]);
    await engine.flush();
    page = await engine.listMoments();
    protectedMoments = page.moments.filter((moment) => moment.protected);
    expect(protectedMoments).toHaveLength(3);
    expect(protectedMoments[0].operation).toBe("delete");
    expect(protectedMoments[0].metadata.summary).toBe("Deleted .env");
    expect(loopback.requests.map((request) => request.method)).toContain(
      VERSIONED_METHOD.secretsDelete,
    );
    await engine.stop();
  });
});

describe("the stand-down marker cleanup must never touch secret paths", () => {
  it("a secret path's watcher event never reaches the plaintext reader", async () => {
    // The stand-down cleanup once called the plaintext reader
    // (readDiskTextState) for every event, before the secret floor, reading
    // secret bytes through a reader with no secret-store awareness. The
    // daemon reads the file for capture; the chain has no reason to. The
    // sessions here carry no daemon disk side, so every readFile of .env
    // after the flush is the chain's own.
    const root = await createTestScratch("dohc-engine-secret-");
    await write(root, ".env", ENV_A);
    const engine = createWorkspaceEngineCapture({
      workspaceId: "engine-secret-test",
      rootPath: root,
      attachmentId: Symbol("test-workspace-attachment"),
      rustEngineSessions: mockLiveSessions(new VersionedLoopbackEngine()),
    });
    engine.start();
    await engine.flush();

    const envAbsolute = join(root, ".env");
    const trackedReadFile = vi.mocked(fsPromises.readFile);
    trackedReadFile.mockClear();
    await write(root, ".env", ENV_B);
    engine.observeFileEvents([{ path: ".env", operation: "update" }]);
    await engine.flush();

    const envReads = trackedReadFile.mock.calls.filter((call) => call[0] === envAbsolute);
    expect(envReads).toHaveLength(0);
    await engine.stop();
  });
});

describe("secret version operations through the desktop daemon path", () => {
  it("merges a version's secret into Main and materializes it", async () => {
    const root = await createTestScratch("dohc-engine-secret-");
    await write(root, ".env", ENV_A);
    const loopback = new SecretMergeLoopbackEngine();
    const requests: Request[] = [];
    const engine = daemonCapture(root, loopback, requests);
    engine.start();
    await engine.flush();
    const created = await engine.createVersion("Experiment");
    await write(root, ".env", ENV_B);
    engine.observeFileEvents([{ path: ".env", operation: "update" }]);
    await engine.flush();

    // Merge while Main is active so the merged secret must land on disk.
    await engine.switchVersion("main");
    expect(await readText(root, ".env")).toBe(ENV_A);
    const result = await engine.mergeVersionIntoMain(created.activeVersionId);
    expect(result.mergedFileCount).toBeGreaterThanOrEqual(1);
    // The dialog names the protected files a merge replaced, since they never conflict.
    expect(result.replacedProtectedPaths).toEqual([".env"]);
    expect(await readText(root, ".env")).toBe(ENV_B);

    const methods = requests.map((request) => request.method);
    expect(methods).toContain("conflicts.list");
    expect(methods).toContain(VERSIONED_METHOD.secretsApply);
    expect(methods).toContain(VERSIONED_METHOD.secretsMaterialize);
    expect(methods).not.toContain(VERSIONED_METHOD.versionsMerge);
    await engine.stop();
  });

  it("restores a protected file to before a moment and materializes it", async () => {
    const root = await createTestScratch("dohc-engine-secret-");
    await write(root, ".env", ENV_A);
    const loopback = new VersionedLoopbackEngine();
    const requests: Request[] = [];
    const engine = daemonCapture(root, loopback, requests);
    engine.start();
    await engine.flush();
    await write(root, ".env", ENV_B);
    engine.observeFileEvents([{ path: ".env", operation: "update" }]);
    await engine.flush();

    const page = await engine.listMoments();
    const editMoment = page.moments.find(
      (moment) => moment.protected && moment.operation === "write",
    );
    expect(editMoment).toBeDefined();
    const result = await engine.restoreFileToBeforeMoment(editMoment?.id ?? "", RESTORER);
    expect(result.restored).toBe("text");
    expect(result.path).toBe(".env");
    expect(await readText(root, ".env")).toBe(ENV_A);

    engine.observeFileEvents([{ path: ".env", operation: "update" }]);
    await engine.flush();
    const after = await engine.listMoments();
    expect(after.moments[0].id).toBe(result.restoredMomentId);
    expect(after.moments[0].metadata.summary).toBe("Restored .env");
    expect(JSON.stringify(after).includes(MARKER)).toBe(false);
    const methods = requests.map((request) => request.method);
    expect(methods).toContain(VERSIONED_METHOD.secretsRestore);
    expect(methods).toContain(VERSIONED_METHOD.secretsMaterialize);

    // Restoring the same content again should leave the file on disk untouched.
    const path = join(root, ".env");
    await utimes(path, 1_700_000_000, 1_700_000_000);
    const before = await stat(path);
    await engine.restoreFileToBeforeMoment(editMoment!.id, RESTORER);
    expect((await stat(path)).mtimeMs).toBe(before.mtimeMs);
    await engine.stop();
  });
});
