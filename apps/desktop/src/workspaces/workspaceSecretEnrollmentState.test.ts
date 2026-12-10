import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SECRET_FILE_STORE_RELATIVE_PATH } from "./workspaceDataKey";
import type { Request, Response } from "@dohc/workspace-engine-client";
import { describe, expect, it } from "vitest";
import {
  EngineWorkspaceSessions,
  type EngineDaemonClient,
} from "@dohc/workspace-engine-client/daemon";
import {
  readWorkspaceDataKeyForEnrollment,
  readWorkspaceSecretState,
} from "./workspaceSecretEnrollmentState";
import { createReceivedShareEngineAccess } from "./receivedShareEngineAccess";
import type { createCaptureLiveStores } from "./workspaceEngineCaptureLiveStore";

import { createTestScratch } from "./testTemp";
const WORKSPACE_ID = "workspace-secret-enrollment-state";
async function createEngineDb(root: string): Promise<void> {
  const path = join(root, SECRET_FILE_STORE_RELATIVE_PATH);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "daemon-owned-not-a-legacy-db");
}

class SecretStateDaemon implements EngineDaemonClient {
  readonly requests: Request[] = [];
  protectedRowsExist = false;

  async sendRequest(request: Request): Promise<Response> {
    this.requests.push(structuredClone(request));
    if (request.method === "workspace.open") {
      return { id: request.id, result: { workspace: "workspace-handle" } };
    }
    if (request.method === "workspace.close") {
      return { id: request.id, result: { closed: true } };
    }
    if (request.method === "secrets.stateExists") {
      return { id: request.id, result: this.protectedRowsExist };
    }
    throw new Error(`Unexpected daemon request: ${request.method}`);
  }

  close(): void {}
}

describe("desktop workspace secret enrollment state", () => {
  it("returns clean cloud-status state for a daemon-owned engine database", async () => {
    const root = await createTestScratch("dohc-secret-enrollment-");
    await createEngineDb(root);
    const daemon = new SecretStateDaemon();
    const sessions = new EngineWorkspaceSessions({
      currentClient: () => daemon,
    });

    await expect(
      readWorkspaceSecretState({ workspaceId: WORKSPACE_ID, rootPath: root }, sessions),
    ).resolves.toBe("none");
    expect(daemon.requests.at(-1)).toMatchObject({
      method: "secrets.stateExists",
      params: { workspaceId: WORKSPACE_ID },
    });
    const open = daemon.requests.find((request) => request.method === "workspace.open");
    expect(open?.params).not.toHaveProperty("captureMode");
    await sessions.closeAll();
  });

  it("keeps an exact received share capture-disabled for cloud status", async () => {
    const root = await createTestScratch("dohc-secret-enrollment-");
    await createEngineDb(root);
    const daemon = new SecretStateDaemon();
    const sessions = new EngineWorkspaceSessions({
      currentClient: () => daemon,
    });
    const access = createReceivedShareEngineAccess({
      sessions: () => sessions,
      relayClient: () => {
        throw new Error("cloud status must not open a relay client");
      },
      createStores: (() => {
        throw new Error("cloud status must not create capture stores");
      }) as unknown as typeof createCaptureLiveStores,
    });

    const attachmentId = Symbol("received-share");
    const workspace = access.workspaceForRegistered({
      workspaceId: WORKSPACE_ID,
      rootPath: root,
      attachmentId,
      shareView: null,
    });
    await readWorkspaceSecretState(workspace, sessions);

    const opens = daemon.requests.filter((request) => request.method === "workspace.open");
    expect(opens).toHaveLength(1);
    expect(opens[0]?.params).toMatchObject({
      workspaceId: WORKSPACE_ID,
      rootDir: root,
      captureMode: "none",
    });
    await sessions.closeAll();
  });

  it("reports a missing key when protected files arrived without one", async () => {
    const root = await createTestScratch("dohc-secret-enrollment-");
    await createEngineDb(root);
    const daemon = new SecretStateDaemon();
    daemon.protectedRowsExist = true;
    const sessions = new EngineWorkspaceSessions({
      currentClient: () => daemon,
    });

    await expect(
      readWorkspaceDataKeyForEnrollment({ workspaceId: WORKSPACE_ID, rootPath: root }, sessions),
    ).resolves.toBe("missing");
    await sessions.closeAll();
  });

  it("does not open the daemon or create engine.db for a workspace with no secret state", async () => {
    const root = await createTestScratch("dohc-secret-enrollment-");
    const daemon = new SecretStateDaemon();
    const sessions = new EngineWorkspaceSessions({
      currentClient: () => daemon,
    });

    await expect(
      readWorkspaceSecretState({ workspaceId: WORKSPACE_ID, rootPath: root }, sessions),
    ).resolves.toBe("none");
    expect(daemon.requests).toEqual([]);
    await expect(
      readWorkspaceDataKeyForEnrollment({ workspaceId: WORKSPACE_ID, rootPath: root }, sessions),
    ).resolves.toBeNull();
    expect(daemon.requests).toEqual([]);
    expect(existsSync(join(root, SECRET_FILE_STORE_RELATIVE_PATH))).toBe(false);
    await sessions.closeAll();
  });
});
