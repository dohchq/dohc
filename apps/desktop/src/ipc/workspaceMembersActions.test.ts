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

const calls = (relay: ReturnType<typeof harness>["relay"]) =>
  relay.mock.calls.map(
    ([, path, init]) => `${init.method} ${path}${init.body ? ` ${String(init.body)}` : ""}`,
  );

describe("workspace members actions", () => {
  it("lists through the window's workspace and signed-in account, allowing a paused remote", async () => {
    const h = harness();
    await expect(
      h.bridge.workspaceMembers({ workspaceId: "ws-1", request: { action: "list" } }),
    ).resolves.toEqual({ status: "ready", view: view() });
    expect(calls(h.relay)).toEqual(["GET /sync/ws-1/members"]);
    expect(h.relay.mock.calls[0]![0]).toEqual({ userId: "owner", token: "secret" });
    expect(h.remote.mock.calls[0]![1]).toEqual({ allowPaused: true });
  });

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

  // A joined workspace reaches the owner's Members with the person's own
  // account. The relay decides what that account sees and may change.
  describe("in a joined workspace", () => {
    const joined = (
      place: Record<string, unknown> = { membersWorkspaceId: "owner-ws", role: "member" },
    ) =>
      harness({
        shareView: {
          shareId: "s",
          granterEmail: null,
          genericChatWritable: false,
          subjectName: "Community",
          recipientUserId: "ana",
          relayUrl: "https://relay.test",
          grantedSelector: { paths: [], versionId: null, access: "comment", wholeWorkspace: true },
          ...place,
        },
      });
    const memberView = view({
      workspaceId: "owner-ws",
      viewer: { memberId: "m-ana", role: "member" },
      inviteLink: null,
      groupRules: null,
      folderRules: null,
      people: view().people.map((person) => ({ ...person, email: null })),
    });

    it("lists the owner's Members with the account that joined", async () => {
      const h = joined();
      h.relay.mockResolvedValueOnce(json(memberView));
      await expect(
        h.bridge.workspaceMembers({ workspaceId: "ws-1", request: { action: "list" } }),
      ).resolves.toEqual({ status: "ready", view: memberView });
      expect(calls(h.relay)).toEqual(["GET /sync/owner-ws/members"]);
      expect(h.relay.mock.calls[0]![0]).toEqual({ userId: "ana", token: "ana-secret" });
      expect(h.remote).not.toHaveBeenCalled();
    });

    it("passes on the relay's refusal of a member's invite, saying who can invite", async () => {
      const h = joined();
      h.relay.mockResolvedValueOnce(json({ error: "members_forbidden" }, 403));
      await expect(
        h.bridge.workspaceMembers({
          workspaceId: "ws-1",
          request: { action: "invite", email: "new@test" },
        }),
      ).rejects.toThrow("dohc could not send the invite. Only the owner and admins can invite.");
      expect(calls(h.relay)).toEqual([
        `POST /sync/owner-ws/members/invites ${JSON.stringify({ email: "new@test", workspaceName: "Community" })}`,
      ]);
    });
  });

  it("rejects a view for another workspace or one the contract refuses, instead of showing it", async () => {
    const h = harness();
    h.relay.mockResolvedValueOnce(json(view({ workspaceId: "ws-2" })));
    await expect(
      h.bridge.workspaceMembers({ workspaceId: "ws-1", request: { action: "list" } }),
    ).rejects.toThrow("could not read Members");
    // A member's view must carry no emails.
    h.relay.mockResolvedValueOnce(
      json(
        view({
          viewer: { memberId: "m-ana", role: "member" },
          inviteLink: null,
          folderRules: null,
        }),
      ),
    );
    await expect(
      h.bridge.workspaceMembers({ workspaceId: "ws-1", request: { action: "list" } }),
    ).rejects.toThrow("could not read Members");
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

  it("sends each change to its route and answers the view the relay returns", async () => {
    const h = harness();
    const requests = [
      { action: "level", level: "view" },
      { action: "role", person: "m-ana", role: "admin" },
      { action: "remove", person: "m-ana" },
      { action: "letBackIn", person: "m-ana" },
      { action: "link", change: "turn-off" },
      { action: "link", change: "reset" },
      { action: "group", group: "wire-team", level: "none" },
      { action: "group", group: "wire-team", level: null },
    ] as const;
    for (const request of requests)
      await h.bridge.workspaceMembers({ workspaceId: "ws-1", request });
    expect(calls(h.relay)).toEqual([
      'POST /sync/ws-1/members/level {"level":"view","workspaceName":"Community"}',
      'POST /sync/ws-1/members/m-ana/role {"role":"admin"}',
      "POST /sync/ws-1/members/m-ana/remove {}",
      "POST /sync/ws-1/members/m-ana/let-back-in {}",
      'POST /sync/ws-1/members/invite-link {"action":"turn-off"}',
      'POST /sync/ws-1/members/invite-link {"action":"reset","workspaceName":"Community"}',
      'PUT /sync/ws-1/members/groups/wire-team/rule {"level":"none"}',
      'PUT /sync/ws-1/members/groups/wire-team/rule {"level":null}',
    ]);
  });

  it("refreshes this computer's grants after each change the relay accepts, and not after a list or a refusal", async () => {
    const h = harness();
    await h.bridge.workspaceMembers({ workspaceId: "ws-1", request: { action: "list" } });
    h.relay.mockResolvedValueOnce(json({ error: "forbidden" }, 403));
    await expect(
      h.bridge.workspaceMembers({
        workspaceId: "ws-1",
        request: { action: "remove", person: "m-ana" },
      }),
    ).rejects.toThrow();
    expect(h.sharesChanged).not.toHaveBeenCalled();

    await h.bridge.workspaceMembers({
      workspaceId: "ws-1",
      request: { action: "level", level: "view" },
    });
    await h.bridge.workspaceMembers({
      workspaceId: "ws-1",
      request: { action: "remove", person: "m-ana" },
    });
    await h.bridge.workspaceMembers({
      workspaceId: "ws-1",
      request: { action: "invite", email: "bo@test" },
    });
    await h.bridge.workspaceMembers({ workspaceId: "ws-1", request: { action: "end" } });
    expect(h.sharesChanged.mock.calls).toEqual([["ws-1"], ["ws-1"], ["ws-1"], ["ws-1"]]);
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
