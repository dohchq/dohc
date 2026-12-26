import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createTestScratch } from "../workspaces/testTemp";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeCli } from "@dohc/cli";
import { requestDeclaredTool, requestDeclaredWriteTool, type ToolContext } from "@dohc/mcp/tools";
import type { MomentWriteAuthor } from "@dohc/workspace-contracts/engine";
import { startCliServer, type CliServerHandle, type CliWorkspaceContext } from "./cliServer";
import {
  addInboxItem,
  listInboxItems,
  type WorkspaceInboxHost,
} from "../workspaces/workspaceInbox";

const handles: CliServerHandle[] = [];

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.close();
  }
});

const localPerson: Extract<MomentWriteAuthor, { kind: "human" }> = {
  kind: "human",
  humanId: "owner-1",
};

function makeFakeHost(): WorkspaceInboxHost {
  return {
    capture: {
      writeAuthoredFile: async (absolutePath, content, _author, options) => {
        await mkdir(dirname(absolutePath), { recursive: true });
        await writeFile(absolutePath, content, options?.createOnly ? { flag: "wx" } : undefined);
        return {
          resolvedAbsolutePath: absolutePath,
          materializeOutcome: "applied",
          objectId: `obj-${createHash("sha256").update(absolutePath).digest("hex").slice(0, 8)}`,
          momentId: `mom-${createHash("sha256").update(absolutePath).digest("hex").slice(0, 8)}`,
          deduped: false,
        };
      },
      openRecordSession: vi.fn(),
    },
    withAdapter: async () => null,
    onCaptureSettled: () => () => undefined,
    moveFile: vi.fn(),
  };
}

async function startInboxServer(options: { readOnly?: boolean } = {}) {
  const stateDir = await createTestScratch("dohc-inbox-cli-state-");
  const rootPath = await createTestScratch("dohc-inbox-cli-ws-");
  const host = makeFakeHost();
  const workspace = {
    workspaceId: "ws-inbox-cli",
    rootPath,
    readOnly: options.readOnly ?? false,
  };
  const operation = {
    workspace,
    signal: new AbortController().signal,
    assertCurrent: () => undefined,
  };

  const server = await startCliServer({
    stateDir,
    agentSecretHashes: async () => ({ hashes: [] }),
    listWorkspaces: () => [workspace],
    reads: {
      inboxList: (ws, input) => listInboxItems(ws, input, host),
    },
    openWorkspace: async (): Promise<CliWorkspaceContext> => {
      const inbox: NonNullable<CliWorkspaceContext["inbox"]> = {
        add: (input, source, origin) =>
          addInboxItem(
            operation,
            input,
            origin
              ? {
                  kind: "agent",
                  agentId: origin.actorOriginId ?? "agent-1",
                  onBehalfOf: localPerson.humanId,
                }
              : localPerson,
            source,
            host,
          ),
        archive: vi.fn(),
        move: vi.fn(),
      };
      return {
        workspaceId: workspace.workspaceId,
        rootPath,
        readOnly: workspace.readOnly,
        store: {} as CliWorkspaceContext["store"],
        inbox,
      } as unknown as CliWorkspaceContext;
    },
    chatWrites: {} as never,
    localUserDisplayName: () => "Owner",
    localPersonId: () => localPerson.humanId,
    agentRunSlot: () => null,
    anyAgentRun: () => false,
    anyRoomOrAutomationRun: () => false,
    anyPrivateQuestion: () => false,
    anyRoomRun: () => false,
    agentRunWorkspace: () => undefined,
    agentRunBySecret: () => null,
    connectedAgent: async () => null,
    onWrite: vi.fn(),
  });
  handles.push(server);
  return { stateDir, rootPath };
}

describe("inbox CLI & MCP doors", () => {
  it("attributes MCP inbox writes to agent and refuses read-only workspaces and received shares", async () => {
    const owner = await startInboxServer();
    const sharedDir = join(owner.rootPath, "shared-with-me", "team-share");
    await mkdir(sharedDir, { recursive: true });
    const client = { stateDir: owner.stateDir };

    const refused = await executeCli({ argv: ["incoming", "list"], cwd: sharedDir, client });
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toMatch(/own workspace/i);

    // MCP owner tool records Source: agent.
    const ctx: ToolContext = { root: owner.rootPath, home: owner.stateDir };
    const mcpAdded = await requestDeclaredWriteTool(ctx, "dohc_incoming_add", {
      title: "Agent triage item",
      body: "Captured by connected agent",
    });
    expect(mcpAdded).toMatchObject({ ok: true, title: "Agent triage item" });
    const mcpListed = (await requestDeclaredTool(ctx, "dohc_incoming_list", {})) as {
      exists: boolean;
      items: Array<{ title: string; source: string }>;
    };
    expect(mcpListed.exists).toBe(true);
    expect(mcpListed.items[0]).toMatchObject({ title: "Agent triage item", source: "agent" });

    // Colon in item/targetFolder is refused at the socket boundary.
    const colonRefused = await requestDeclaredWriteTool(ctx, "dohc_incoming_archive", {
      item: "Incoming/bad:name.md",
    });
    expect(colonRefused).toMatchObject({ ok: false });

    const readOnly = await startInboxServer({ readOnly: true });
    const roList = await executeCli({
      argv: ["incoming", "list"],
      cwd: readOnly.rootPath,
      client: { stateDir: readOnly.stateDir },
    });
    expect(roList.exitCode).not.toBe(0);
    expect(roList.stderr).toMatch(/owning writable workspace|read-only|own workspace/i);
  });
});
