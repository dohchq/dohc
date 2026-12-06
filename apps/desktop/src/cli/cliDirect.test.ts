import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLI_PROTOCOL_VERSION, cliTransportResponseSchema } from "@dohc/cli/protocol";
import { DirectMessageError } from "../workspaces/directMessages";
import {
  handleCliRequestLine,
  type CliDirectPort,
  type CliRegistryWorkspace,
  type CliServerOptions,
} from "./cliServer";

const token = "a".repeat(64);
const runSecret = "b".repeat(64);
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dohc-cli-direct-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const conversation = {
  conversationId: "conv_1",
  person: { personId: "bob", name: "Bob", blocked: false },
  last: {
    seq: 2,
    messageId: "m2",
    authorId: "bob",
    authorName: "Bob",
    body: "Hello",
    createdAtMs: 2000,
  },
  unread: 1,
};

function makeHarness(
  overrides: {
    allowed?: boolean;
    anyAgentRun?: boolean;
    signedIn?: boolean;
    workspaces?: CliRegistryWorkspace[];
  } = {},
) {
  let allowed = overrides.allowed ?? true;
  let running = overrides.anyAgentRun ?? false;
  let signedIn = overrides.signedIn ?? true;

  const direct: CliDirectPort = {
    allowed: vi.fn(() => allowed),
    activeViewer: vi.fn(async () => {
      if (!signedIn)
        throw new DirectMessageError(
          "signed-out",
          "Sign in to your server to send direct messages.",
        );
      return { viewerId: "ann", scope: "c".repeat(64) };
    }),
    list: vi.fn(async () => {
      if (!signedIn)
        throw new DirectMessageError(
          "signed-out",
          "Sign in to your server to send direct messages.",
        );
      return { viewerId: "ann", conversations: [conversation] };
    }),
    history: vi.fn(async (_viewer, conversationId) => ({
      conversationId,
      messages: [conversation.last],
      more: false,
    })),
    send: vi.fn(async ({ conversationId }) => ({ conversationId, seq: 3 })),
    read: vi.fn(async () => undefined),
    block: vi.fn(async () => undefined),
  };

  const options: CliServerOptions = {
    stateDir: "unused",
    listWorkspaces: vi.fn(() => overrides.workspaces ?? []),
    openWorkspace: vi.fn(async () => {
      throw new Error("direct verbs must not open a workspace");
    }),
    chatWrites: {} as CliServerOptions["chatWrites"],
    localUserDisplayName: () => "Ann",
    localPersonId: () => "ann",
    agentRunDepth: () => 0,
    dispatchedAgent: () => null,
    dispatchedRunId: () => null,
    dispatchedRunSecret: () => null,
    agentWriteRunId: () => null,
    agentRunWorkspace: () => undefined,
    connectedAgent: async () => null,
    updates: {
      anyAgentRun: vi.fn(() => running),
      check: vi.fn(async () => {
        throw new Error("unused");
      }),
      download: vi.fn(async () => {
        throw new Error("unused");
      }),
      install: vi.fn(async () => {
        throw new Error("unused");
      }),
    },
    direct,
  };

  const send = async (
    verb: string,
    args: Record<string, unknown>,
    envelope: Record<string, unknown> = {},
  ) => {
    const line = await handleCliRequestLine(
      JSON.stringify({ token, protocolVersion: CLI_PROTOCOL_VERSION, verb, args, ...envelope }),
      token,
      options,
    );
    return cliTransportResponseSchema.parse(JSON.parse(line) as unknown);
  };

  return {
    direct,
    options,
    send,
    setAllowed: (next: boolean) => {
      allowed = next;
    },
    setRunning: (next: boolean) => {
      running = next;
    },
    setSignedIn: (next: boolean) => {
      signedIn = next;
    },
  };
}

describe("CLI direct message verbs", () => {
  it("executes all five verbs outside any workspace when opted in, idle, and signed in", async () => {
    const h = makeHarness();
    const base = { cwd: "/outside/any/workspace", actor: "human" };

    expect(await h.send("directList", base)).toMatchObject({
      ok: true,
      result: { ok: true, viewerId: "ann", conversations: [conversation] },
    });
    expect(
      await h.send("directRead", { ...base, conversationId: "conv_1", before: 5, limit: 20 }),
    ).toMatchObject({
      ok: true,
      result: { ok: true, conversationId: "conv_1", messages: [conversation.last], more: false },
    });
    expect(
      await h.send("directSend", {
        ...base,
        conversationId: "conv_1",
        body: "Hi Bob",
        messageId: "msg_retry_1",
      }),
    ).toMatchObject({
      ok: true,
      result: { ok: true, conversationId: "conv_1", seq: 3 },
    });
    expect(
      await h.send("directMarkRead", { ...base, conversationId: "conv_1", seq: 2 }),
    ).toMatchObject({
      ok: true,
      result: { ok: true, conversationId: "conv_1", seq: 2 },
    });
    expect(
      await h.send("directBlock", { ...base, conversationId: "conv_1", blocked: true }),
    ).toMatchObject({
      ok: true,
      result: { ok: true, conversationId: "conv_1", blocked: true },
    });
    expect(h.options.openWorkspace).not.toHaveBeenCalled();
  });

  it("refuses every direct verb when Settings opt-in is off", async () => {
    const h = makeHarness({ allowed: false });
    const base = { cwd: "/outside", actor: "human" };
    for (const [verb, extra] of [
      ["directList", {}],
      ["directRead", { conversationId: "conv_1" }],
      ["directSend", { conversationId: "conv_1", body: "Hi" }],
      ["directMarkRead", { conversationId: "conv_1", seq: 1 }],
      ["directBlock", { conversationId: "conv_1", blocked: true }],
    ] as const) {
      const response = await h.send(verb, { ...base, ...extra });
      expect(response).toMatchObject({
        ok: true,
        result: { ok: false, reason: expect.stringMatching(/Settings › Agents/) },
      });
    }
    expect(h.direct.list).not.toHaveBeenCalled();
    expect(h.direct.send).not.toHaveBeenCalled();
  });

  it("refuses whenever any workspace agent run is active or request carries runSecret/runId", async () => {
    const h = makeHarness({ allowed: true });
    const base = { cwd: "/outside", actor: "agent" };

    h.setRunning(true);
    expect(await h.send("directList", base)).toMatchObject({
      ok: true,
      result: { ok: false, reason: expect.stringMatching(/agent run/i) },
    });

    h.setRunning(false);
    expect(await h.send("directList", base, { runSecret })).toMatchObject({
      ok: true,
      result: { ok: false, reason: expect.stringMatching(/agent run/i) },
    });
    expect(await h.send("directList", { ...base, runId: "run_1" })).toMatchObject({
      ok: true,
      result: { ok: false, reason: expect.stringMatching(/agent run/i) },
    });
    expect(h.direct.list).not.toHaveBeenCalled();
  });

  it("refuses from a received share folder or read-only shared workspace", async () => {
    const ownedRoot = await makeTempDir();
    const sharedDir = join(ownedRoot, "shared-with-me", "team");
    await mkdir(sharedDir, { recursive: true });
    const receivedRoot = await makeTempDir();

    const h = makeHarness({
      allowed: true,
      workspaces: [
        { workspaceId: "ws-owned", rootPath: ownedRoot, readOnly: false },
        { workspaceId: "ws-share", rootPath: receivedRoot, readOnly: true },
      ],
    });

    expect(await h.send("directList", { cwd: sharedDir, actor: "human" })).toMatchObject({
      ok: true,
      result: { ok: false, reason: expect.stringMatching(/shared|received share/i) },
    });
    expect(await h.send("directList", { cwd: receivedRoot, actor: "human" })).toMatchObject({
      ok: true,
      result: { ok: false, reason: expect.stringMatching(/shared|received share/i) },
    });
    // B2: --workspace pointing to an owned workspace must NOT bypass caller cwd inside shared-with-me.
    expect(
      await h.send("directList", { cwd: sharedDir, actor: "human" }, { workspaceId: "ws-owned" }),
    ).toMatchObject({
      ok: true,
      result: { ok: false, reason: expect.stringMatching(/shared|received share/i) },
    });
    expect(h.direct.list).not.toHaveBeenCalled();
  });

  it("rechecks anyAgentRun after awaiting settings opt-in and activeViewer lookup (B1/B5 TOCTOU)", async () => {
    const h = makeHarness({ allowed: true });
    let releaseAllowed!: (value: boolean) => void;
    h.direct.allowed = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          releaseAllowed = resolve;
        }),
    );
    const pendingList = h.send("directList", { cwd: "/outside", actor: "human" });
    await vi.waitFor(() => expect(releaseAllowed).toBeDefined());
    h.setRunning(true);
    releaseAllowed(true);
    expect(await pendingList).toMatchObject({
      ok: true,
      result: { ok: false, reason: expect.stringMatching(/agent run/i) },
    });
    expect(h.direct.list).not.toHaveBeenCalled();

    // Sol B5: also recheck after activeViewer() awaits disk I/O before executing read/write.
    h.setRunning(false);
    h.direct.allowed = vi.fn(() => true);
    let releaseViewer!: (viewer: { viewerId: string; scope: string }) => void;
    h.direct.activeViewer = vi.fn(
      () =>
        new Promise<{ viewerId: string; scope: string }>((resolve) => {
          releaseViewer = resolve;
        }),
    );
    const pendingRead = h.send("directRead", {
      cwd: "/outside",
      actor: "human",
      conversationId: "conv_1",
    });
    await vi.waitFor(() => expect(releaseViewer).toBeDefined());
    h.setRunning(true);
    releaseViewer({ viewerId: "ann", scope: "c".repeat(64) });
    expect(await pendingRead).toMatchObject({
      ok: true,
      result: { ok: false, reason: expect.stringMatching(/agent run/i) },
    });
    expect(h.direct.history).not.toHaveBeenCalled();
  });

  it("refuses when signed out", async () => {
    const h = makeHarness({ allowed: true, signedIn: false });
    expect(await h.send("directList", { cwd: "/outside", actor: "human" })).toMatchObject({
      ok: true,
      result: { ok: false, reason: expect.stringMatching(/Sign in/) },
    });
  });
});
