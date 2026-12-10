import { describe, expect, it } from "vitest";
import type { SecretFileComparePage, SecretFileStore } from "@dohc/workspace-contracts/engine";
import { VersionedLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import { mockLiveSessions } from "../testing/liveEngineSessions";
import {
  createWorkspaceEngineCapture,
  type WorkspaceEngineCapture,
} from "./workspaceEngineCapture";
import type { CaptureVersionedTextStore } from "./workspaceEngineCaptureLiveStore";

import { createTestScratch } from "./testTemp";

const WORKSPACE_ID = "engine-capture-test";

interface FakeTextPage {
  entries: Array<{ path: string; status: "added" | "modified" | "deleted" }>;
  nextAfterPath: string | null;
}

function captureWith(
  root: string,
  textPages: Map<string | undefined, FakeTextPage>,
  secretPages: Map<string | undefined, SecretFileComparePage>,
  secretCalls: Array<string | undefined>,
): WorkspaceEngineCapture {
  const store = {
    ensureMainVersion: async () => ({ id: "main" }),
    getActiveVersion: async () => ({ id: "main" }),
    flushCapture: async () => undefined,
    compareVersionFilesPage: async (input: { afterPath?: string }) => {
      const page = textPages.get(input.afterPath);
      if (!page) throw new Error(`No fake text page after ${input.afterPath}`);
      return page;
    },
    readTextFile: async (input: { versionId: string; path: string }) => ({
      objectId: `object-${input.path}`,
      versionId: input.versionId,
      path: input.path,
      text: `${input.versionId} body of ${input.path}`,
      updatedAtMs: 1,
      latestMomentId: `moment-${input.path}`,
      metadata: { origin: "local-file" as const },
    }),
  } as unknown as CaptureVersionedTextStore;
  const secretStore = {
    compareSecretFileVersions: async (input: { afterPath?: string }) => {
      secretCalls.push(input.afterPath);
      const page = secretPages.get(input.afterPath);
      if (!page) throw new Error(`No fake secret page after ${input.afterPath}`);
      return page;
    },
  } as unknown as SecretFileStore;
  return createWorkspaceEngineCapture({
    workspaceId: WORKSPACE_ID,
    rootPath: root,
    attachmentId: Symbol("test-workspace-attachment"),
    rustEngineSessions: mockLiveSessions(new VersionedLoopbackEngine()),
    store,
    secretStore,
  });
}

describe("capture.compareVersions pages both sources under one cursor", () => {
  it("carries one engine page of protected rows per compare page", async () => {
    const root = await createTestScratch("dohc-compare-paging-");
    const secretCalls: Array<string | undefined> = [];
    const engine = captureWith(
      root,
      new Map<string | undefined, FakeTextPage>([
        [undefined, { entries: [], nextAfterPath: null }],
        [".env-a", { entries: [], nextAfterPath: null }],
      ]),
      new Map<string | undefined, SecretFileComparePage>([
        [
          undefined,
          {
            entries: [{ path: ".env-a", status: "modified" }],
            nextAfterPath: ".env-a",
          },
        ],
        [
          ".env-a",
          {
            entries: [{ path: ".env-b", status: "added" }],
            nextAfterPath: null,
          },
        ],
      ]),
      secretCalls,
    );
    engine.start();

    const first = await engine.compareVersions("v-1");
    expect(
      first.files,
      "restore the drain -> both protected rows land on this page and a second secrets.compare call rides the same comparison page.",
    ).toEqual([{ path: ".env-a", status: "modified", protected: true }]);
    expect(first.nextAfterPath).toBe(".env-a");
    expect(secretCalls).toEqual([undefined]);

    const second = await engine.compareVersions("v-1", {
      afterPath: first.nextAfterPath!,
    });
    expect(second.files).toEqual([{ path: ".env-b", status: "added", protected: true }]);
    expect(second.nextAfterPath).toBeNull();
    expect(secretCalls).toEqual([undefined, ".env-a"]);
    await engine.stop();
  });
});
