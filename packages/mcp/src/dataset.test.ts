import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { createDohcMcpServer } from "./server";
import { dataset, type ToolContext } from "./tools";
const request = {
  action: "invoke",
  workspaceId: "workspace",
  datasetPath: "equipment/dataset.json",
  operationId: "00000000-0000-4000-8000-000000000002",
  revision: 1,
  revisionSha256: "a".repeat(64),
  input: { name: "Camera" },
  idempotencyKey: "add-1",
};
describe("dataset MCP transport", () => {
  it("rejects opaque IDs and folder paths before transport", async () => {
    const send = vi.fn(),
      context: ToolContext = { root: "/workspace", home: "/home", request: send };
    for (const selection of [
      { datasetId: "00000000-0000-4000-8000-000000000001" },
      { datasetPath: "equipment" },
      { datasetPath: "../equipment/dataset.json" },
    ]) {
      expect(
        await dataset(context, { action: "describe", workspaceId: "workspace", ...selection }),
      ).toMatchObject({ ok: false });
    }
    expect(send).not.toHaveBeenCalled();
  });
  it("does not turn folder sharing or arbitrary SQL into dataset authority", async () => {
    const send = vi.fn(),
      context: ToolContext = { root: "/workspace", home: "/home", request: send };
    for (const shareAccess of ["view", "comment", "edit"] as const)
      expect(
        await dataset(
          { ...context, shareAccess },
          {
            action: "sql",
            workspaceId: "workspace",
            datasetPath: "equipment/dataset.json",
            sql: "SELECT * FROM private",
          },
        ),
      ).toMatchObject({ ok: false });
    expect(await dataset(context, { ...request, sql: "SELECT * FROM private" })).toMatchObject({
      ok: false,
    });
    expect(await dataset(context, { ...request, caller: { kind: "owner" } })).toMatchObject({
      ok: false,
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("calls an operation by name in the served workspace, without describe", async () => {
    const reply = {
      kind: "invoked",
      result: { id: "a", version: 1 },
      revision: 2,
      replayed: false,
    };
    const send = vi.fn(async () => reply);
    const connect = async (context: Partial<ToolContext>) => {
      const server = createDohcMcpServer({
        root: "/workspace",
        home: "/home",
        request: send,
        ...context,
      });
      const client = new Client({ name: "dataset-call-test", version: "1" });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      return client;
    };
    const client = await connect({});
    const call = {
      workspaceId: "workspace",
      datasetPath: "tasks/dataset.json",
      operation: "createTask",
      input: { values: { Title: "Ship" } },
      idempotencyKey: "ship-1",
    };
    const answer = await client.callTool({ name: "dohc_call", arguments: call });
    expect(answer.isError).toBeFalsy();
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        verb: "dataset",
        args: { cwd: "/workspace", actor: "agent", request: { action: "call", ...call } },
      }),
    );
    // The large tool keeps its own actions, and a received share gets no call by name.
    expect(
      (
        await client.callTool({
          name: "dohc_dataset",
          arguments: { request: { action: "call", ...call } },
        })
      ).isError,
    ).toBe(true);
    await client.close();
    const shared = await connect({ shareAccess: "edit" });
    expect((await shared.listTools()).tools.map(({ name }) => name)).not.toContain("dohc_call");
    await shared.close();
    expect(send).toHaveBeenCalledOnce();
  });
  it("delivers self-remedying validation messages through the MCP server", async () => {
    const server = createDohcMcpServer({
      root: "/workspace",
      home: "/home",
      request: async () => {
        throw new Error("should not reach desktop");
      },
    });
    const client = new Client({ name: "dataset-validation-test", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const badPrepare = await client.callTool({
        name: "dohc_dataset",
        arguments: {
          request: {
            action: "prepare",
            workspaceId: "workspace",
            datasetPath: "equipment/dataset.json",
          },
        },
      });
      const prepareText = (badPrepare.content as Array<{ text?: string }>)
        .map((c) => c.text ?? "")
        .join("\n");
      expect(badPrepare.isError).toBe(true);
      expect(prepareText).toContain("descriptorPath");

      const badApp = await client.callTool({
        name: "dohc_publish_app",
        arguments: {
          request: { action: "launch", workspaceId: "workspace" },
        },
      });
      const appText = (badApp.content as Array<{ text?: string }>)
        .map((c) => c.text ?? "")
        .join("\n");
      expect(badApp.isError).toBe(true);
      expect(appText).toContain("Valid actions:");
    } finally {
      await client.close();
      await server.close();
    }
  });
});
