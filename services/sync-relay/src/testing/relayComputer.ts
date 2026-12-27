import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { VersionedLiveAdapter, type JsonValue } from "@dohc/workspace-engine-client";
import { createEngineClient } from "@dohc/workspace-engine-client/daemon";
import {
  ServiceOrdinaryReplication,
  type ServiceOrdinaryReplicationConfig,
} from "../serviceOrdinaryReplication";

/** Open owner computers and server copies with the same engine and workspace binding. */
export function createComputerFixture({
  engine,
  workspaceId,
  deadlineMs,
  cleanup,
}: {
  engine: { require(): string };
  workspaceId: string;
  deadlineMs: number;
  cleanup: Array<() => Promise<void>>;
}) {
  return async function computer(input: {
    root: string;
    relayUrl: string;
    bearerToken: string;
    identity: ServiceOrdinaryReplicationConfig["identity"];
  }) {
    await mkdir(input.root, { recursive: true });
    const client = await createEngineClient({
      command: engine.require(),
      authToken: randomBytes(32).toString("base64url"),
      protocolVersion: 2,
      capabilities: ["blobs"],
      connectTimeoutMs: deadlineMs,
    });
    let requestId = 0;
    const nextRequestId = () => ++requestId;
    const request = async (
      method: string,
      params: { [key: string]: JsonValue },
      workspace?: string,
    ) =>
      (
        await client.sendRequest({
          id: nextRequestId(),
          method,
          params,
          ...(workspace ? { workspace } : {}),
          deadlineMs,
        })
      ).result as { [key: string]: JsonValue };
    const opened = await request("workspace.open", {
      rootDir: input.root,
      workspaceId,
      captureMode: "none",
      reconcileCollections: true,
      relay: {
        baseUrl: input.relayUrl,
        bearerToken: input.bearerToken,
        allowInsecureLoopbackForTests: true,
      },
    });
    const workspace = opened.workspace as string;
    const main = await request("versions.ensureMain", { workspaceId }, workspace);
    const lifetime = new AbortController();
    const replication = new ServiceOrdinaryReplication(
      {
        client,
        workspace,
        workspaceId,
        nextRequestId,
        deadlineMs,
        signal: lifetime.signal,
        assertCurrent: () => undefined,
      },
      {
        relay: { baseUrl: "https://relay.example.test", bearerToken: input.bearerToken },
        identity: input.identity,
        maxPagesPerPull: 8,
      },
    );
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      lifetime.abort();
      await request("workspace.close", {}, workspace).catch(() => undefined);
      client.close();
      await client.waitForExit();
    };
    cleanup.push(close);
    async function push() {
      let pushed = 0;
      for (let more = true; more;) {
        const page = await replication.push();
        pushed += page.pushed;
        more = page.hasMore;
      }
      return pushed;
    }
    let holdsWork = true;
    return {
      close,
      root: input.root,
      versionId: main.id as string,
      files: new VersionedLiveAdapter(client, workspace, { workspaceId }),
      client,
      workspace,
      lifetime: lifetime.signal,
      /** What the engine said of the last page it pulled. */
      holdsWork: () => holdsWork,
      request,
      nextRequestId,
      push,
      async sync(): Promise<string[]> {
        await push();
        const paths: string[] = [];
        for (let more = true; more;) {
          const result = await replication.pull(undefined, (page) => {
            holdsWork = page.holdsWork;
            paths.push(...page.changedPaths);
          });
          more = result.hasMore;
        }
        return paths;
      },
    };
  };
}
