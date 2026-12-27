import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SECRET_FILE_STORE_RELATIVE_PATH } from "./workspaceDataKey";
import type { Request, Response } from "@dohc/workspace-engine-client";
import { describe, expect, it } from "vitest";
import {
  EngineWorkspaceSessions,
  type EngineDaemonClient,
} from "@dohc/workspace-engine-client/daemon";
import { readWorkspaceDataKeyForEnrollment } from "./workspaceSecretEnrollmentState";
import { createTestScratch } from "./testTemp";

const WORKSPACE_ID = "workspace-secret-enrollment-state";
async function createEngineDb(root: string): Promise<void> {
  const path = join(root, SECRET_FILE_STORE_RELATIVE_PATH);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "daemon-owned-not-a-legacy-db");
}

class SecretStateDaemon implements EngineDaemonClient {
  openParams?: Request["params"];

  async sendRequest(request: Request): Promise<Response> {
    if (request.method === "workspace.open") {
      this.openParams = request.params;
      return { id: request.id, result: { workspace: "workspace-handle" } };
    }
    if (request.method === "workspace.close") {
      return { id: request.id, result: { closed: true } };
    }
    if (request.method === "secrets.stateExists") {
      return { id: request.id, result: true };
    }
    throw new Error(`Unexpected daemon request: ${request.method}`);
  }

  close(): void {}
}

describe("desktop workspace secret enrollment state", () => {
  it("opens the exact registry path and reports a missing key for protected files", async () => {
    const root = await createTestScratch("dohc-secret-enrollment-");
    await createEngineDb(root);
    // Make normalization observable even on systems that already use forward slashes.
    const rootPath = `${root.replaceAll("\\", "/")}/.`;
    const daemon = new SecretStateDaemon();
    const sessions = new EngineWorkspaceSessions({
      currentClient: () => daemon,
    });

    try {
      await expect(
        readWorkspaceDataKeyForEnrollment({ workspaceId: WORKSPACE_ID, rootPath }, sessions),
      ).resolves.toBe("missing");
      expect(daemon.openParams).toMatchObject({ rootDir: rootPath });
    } finally {
      await sessions.closeAll();
    }
  });
});
