import { describe, expect, it, vi } from "vitest";
import { CLI_PROTOCOL_VERSION, cliTransportResponseSchema } from "@dohc/cli/protocol";
import { handleCliRequestLine, type CliServerOptions } from "./cliServer";

const token = "a".repeat(64);
const server = "https://dohc.example.test";
const preview = {
  email: "ice@dohc.dev",
  server,
  workspaces: [],
  workspacesElsewhere: 0,
  storedBytes: 0,
  ownedShareCount: 0,
  heldGrantCount: 0,
  previewToken: "expiry.digest.signature",
};

function options(serverAccount?: CliServerOptions["serverAccount"]) {
  const listWorkspaces = vi.fn(() => []);
  const openWorkspace = vi.fn(async () => {
    throw new Error("no workspace");
  });
  const value: CliServerOptions = {
    stateDir: "unused",
    listWorkspaces,
    openWorkspace,
    // Account verbs never reach chat; the collaborator stays unused.
    chatWrites: {} as CliServerOptions["chatWrites"],
    localUserDisplayName: () => "Ice",
    localPersonId: () => "person",
    agentSecretHashes: async () => ({ hashes: [] }),
    agentRunSlot: () => null,
    anyAgentRun: () => false,
    anyRoomOrAutomationRun: () => false,
    anyPrivateQuestion: () => false,
    anyRoomRun: () => false,
    agentRunWorkspace: () => undefined,
    agentRunBySecret: () => null,
    connectedAgent: async () => null,
    ...(serverAccount ? { serverAccount } : {}),
  };
  return { value, listWorkspaces, openWorkspace };
}

async function send(verb: string, args: Record<string, unknown>, serverOptions: CliServerOptions) {
  const line = await handleCliRequestLine(
    JSON.stringify({ token, protocolVersion: CLI_PROTOCOL_VERSION, verb, args }),
    token,
    serverOptions,
  );
  return cliTransportResponseSchema.parse(JSON.parse(line) as unknown);
}

describe("CLI account verbs", () => {
  it("refuses a delete without a password before the account client runs", async () => {
    const account = {
      preview: vi.fn(async () => preview),
      delete: vi.fn(async () => ({
        ok: true as const,
        finished: true,
        email: "e",
        server,
        disconnectError: null,
      })),
    };
    const response = await send(
      "accountDelete",
      { cwd: "/", actor: "human", server, previewToken: "t", password: "" },
      options(account).value,
    );
    expect(response).toMatchObject({ ok: false, error: "dohc: invalid CLI request" });
    expect(account.delete).not.toHaveBeenCalled();
  });

  it("keeps the password out of a failure", async () => {
    const account = {
      preview: vi.fn(async () => preview),
      delete: vi.fn(async () => {
        throw new Error("dohc could not reach this server.");
      }),
    };
    const response = await send(
      "accountDelete",
      { cwd: "/", actor: "human", server, previewToken: "t", password: "secret" },
      options(account).value,
    );
    expect(response).toEqual({
      protocolVersion: CLI_PROTOCOL_VERSION,
      ok: false,
      error: "dohc could not reach this server.",
    });
  });
});
