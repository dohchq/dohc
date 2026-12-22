import { describe, expect, it, vi } from "vitest";
import type { WorkspaceMembersView } from "@dohc/security-contract/workspace-members";
import {
  createJoinedWorkspaceGroupAction,
  createWorkspaceMembersActions,
} from "./workspaceMembersActions";
import { memberOperations, MEMBERS_INACTIVE_MESSAGE } from "./memberOperations";
import { operationBridge, registerOperations } from "./operationTable";
import { deferred } from "../testing/deferred";

type Credentials = { userId: string; token: string };
const view = (overrides: Partial<WorkspaceMembersView> = {}): WorkspaceMembersView => ({
  workspaceId: "ws-1",
  workspaceName: "Community",
  viewer: { memberId: "owner", role: "owner" },
  memberLevel: "comment",
  inviteLink: { enabled: true, url: "https://share.test/join#token" },
  groupRules: [],
  folderRules: [],
  people: [
    {
      memberId: "owner",
      role: "owner",
      state: "active",
      name: "Ice",
      paletteSlot: 0,
      email: "ice@test",
      invitedAtMs: null,
      joinedAtMs: 1,
      removedAtMs: null,
    },
    {
      memberId: "m-ana",
      role: "member",
      state: "active",
      name: "Ana",
      paletteSlot: 0,
      email: "ana@test",
      invitedAtMs: 1,
      joinedAtMs: 2,
      removedAtMs: null,
    },
  ],
  ...overrides,
});
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function harness(options: { shareView?: unknown } = {}) {
  let generation = 1,
    open = true;
  const workspace = {
    workspaceId: "ws-1",
    rootPath: "C:\\Users\\me\\Community",
    shareView: options.shareView,
  };
  const relay = vi.fn(
    async (_credentials: Credentials, _path: string, _init: RequestInit): Promise<Response> =>
      json(view()),
  );
  const remote = vi.fn(
    async (_workspace: typeof workspace, _options?: { allowPaused: boolean }) => ({
      credentials: { userId: "owner", token: "secret" },
      credentialGeneration: generation,
    }),
  );
  const joinedRemote = vi.fn(async (_workspace: typeof workspace) => ({
    credentials: { userId: "ana", token: "ana-secret" },
    credentialGeneration: generation,
  }));
  const sharesChanged = vi.fn<(workspaceId: string) => void>();
  const serverAnswered = vi.fn<() => void>();
  const members = createWorkspaceMembersActions<typeof workspace, Credentials>({
    remoteForWorkspace: remote,
    remoteForJoinedWorkspace: joinedRemote,
    currentCredentialGeneration: () => generation,
    relayResponse: relay,
    sharesChanged,
    serverAnswered,
  });
  const listeners = new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>();
  registerOperations(
    {
      handle: (channel, listener) => listeners.set(channel, listener),
      assertTrustedSender: () => undefined,
      withActiveWorkspace: async (_event, workspaceId, message, work) => {
        const assertCurrent = () => {
          if (!open || workspaceId !== workspace.workspaceId) throw new Error(message);
        };
        assertCurrent();
        const result = await work({ workspace, assertCurrent });
        assertCurrent();
        return result;
      },
    },
    memberOperations,
    {
      workspaceMembers: ({ request }, { operation }) =>
        members(operation as Parameters<typeof members>[0], request),
    },
  );
  const bridge = operationBridge(memberOperations, (channel, payload) =>
    listeners.get(channel)!({}, payload),
  );
  return {
    bridge,
    members,
    workspace,
    relay,
    remote,
    joinedRemote,
    sharesChanged,
    serverAnswered,
    rotate: () => {
      generation++;
    },
    close: () => {
      open = false;
    },
  };
}

describe("workspace members actions", () => {
  it("refuses a received share view before asking the relay", async () => {
    const h = harness({
      shareView: {
        shareId: "s",
        granterEmail: null,
        genericChatWritable: false,
        grantedSelector: { paths: ["a"], versionId: null, access: "view" },
      },
    });
    await expect(
      h.bridge.workspaceMembers({ workspaceId: "ws-1", request: { action: "list" } }),
    ).rejects.toThrow("Open the original workspace to manage its members.");
    expect(h.relay).not.toHaveBeenCalled();
  });

  it("drops an answer that arrives after the account changed", async () => {
    const h = harness();
    const answer = deferred<Response>();
    h.relay.mockReturnValueOnce(answer.promise);
    const pending = h.bridge.workspaceMembers({
      workspaceId: "ws-1",
      request: { action: "level", level: "edit" },
    });
    await vi.waitFor(() => expect(h.relay).toHaveBeenCalled());
    h.rotate();
    answer.resolve(json(view({ memberLevel: "edit" })));
    await expect(pending).rejects.toThrow("Your server session changed. Try again.");
  });

  it("drops an answer that arrives after the window changed workspaces", async () => {
    const h = harness();
    const answer = deferred<Response>();
    h.relay.mockReturnValueOnce(answer.promise);
    const pending = h.bridge.workspaceMembers({ workspaceId: "ws-1", request: { action: "list" } });
    await vi.waitFor(() => expect(h.relay).toHaveBeenCalled());
    h.close();
    answer.resolve(json(view()));
    await expect(pending).rejects.toThrow(MEMBERS_INACTIVE_MESSAGE);
  });

  it("checks a message's delete again once the server session is ready, before asking the relay", async () => {
    const h = harness();
    const ready = deferred<Awaited<ReturnType<typeof h.remote>>>();
    h.remote.mockReturnValueOnce(ready.promise);
    let allowed = true;
    const beforeSend = vi.fn(() => {
      if (!allowed) throw new Error("Not now.");
    });
    const pending = h.members(
      { workspace: h.workspace, assertCurrent: () => {} },
      { action: "deleteMessage", threadId: "t-1", messageId: "m-1" },
      { beforeSend },
    );
    await vi.waitFor(() => expect(h.remote).toHaveBeenCalled());
    allowed = false;
    ready.resolve({ credentials: { userId: "owner", token: "secret" }, credentialGeneration: 1 });
    await expect(pending).rejects.toThrow("Not now.");
    expect(beforeSend).toHaveBeenCalledOnce();
    expect(h.relay).not.toHaveBeenCalled();
  });

  it("refuses a malformed request before main runs it", async () => {
    const h = harness();
    await expect(
      h.bridge.workspaceMembers({
        workspaceId: "ws-1",
        request: { action: "invite", email: "not an email" } as never,
      }),
    ).rejects.toThrow();
    await expect(
      h.bridge.workspaceMembers({
        workspaceId: "ws-1",
        request: { action: "level", level: "owner" } as never,
      }),
    ).rejects.toThrow();
    expect(h.relay).not.toHaveBeenCalled();
  });
});

describe("an admin's New group in a joined workspace", () => {
  type Joined = { userId: string; token: string; relayUrl?: string };
  const membership = {
    shareId: "share-1",
    relayUrl: "https://relay.test",
    recipientUserId: "u-ana",
  };
  function group(
    credentials: Joined | null = {
      userId: "u-ana",
      token: "secret",
      relayUrl: "https://relay.test/",
    },
  ) {
    const relay = vi.fn(
      async (_credentials: Joined, _path: string, _init: RequestInit): Promise<Response> =>
        json({ ok: true, channelWireId: "channel_wire_new", name: "Team" }),
    );
    const create = createJoinedWorkspaceGroupAction<Joined>({
      credentials: async () => credentials,
      relayResponse: relay,
    });
    return { create, relay };
  }

  it.each([
    [null, "signed out"],
    [{ userId: "u-sam", token: "secret", relayUrl: "https://relay.test" }, "another account"],
    [{ userId: "u-ana", token: "secret", relayUrl: "https://other.test" }, "another server"],
  ] as const)("refuses before the relay when %s (%s)", async (credentials, _why) => {
    const g = group(credentials);
    await expect(g.create(membership, { name: "Team" })).rejects.toThrow(
      "This computer is signed in to a different account than the one the owner invited.",
    );
    expect(g.relay).not.toHaveBeenCalled();
  });
});
