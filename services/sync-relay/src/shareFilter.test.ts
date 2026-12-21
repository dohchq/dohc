import { type ShareAccess } from "@dohc/security-contract/share-selector";
import { CHAT_FILE_LINK_WITHHELD } from "@dohc/workspace-contracts/chat-mentions";
import { describe, expect, it } from "vitest";
import {
  filterCollectionWriteForShare,
  filterOpForShare,
  filterOpForShareAppend,
  filterProposedChangeForShare,
  isLiveEditShareSelector,
  presenceTopicAllowedForShare,
  validateShareSelector,
  type ChatChannelShareSelector,
  type ChatShareThreadResolver,
  type MemberFolders,
  type ShareFileChatResolver,
  type ShareSelector,
  type WorkspaceShareSelector,
} from "./shareFilter";
import type { MemberReach } from "./storage/memberReach";

// A member whose rules give `level` everywhere.
function memberAt(level: ShareAccess): WorkspaceShareSelector {
  const reach: MemberReach = {
    evaluated: { role: "member", level, rules: [], groups: [] },
    signature: () => "test",
    visibilitySignature: () => "test",
    keyedSignature: () => "test",
    listed: () => ({
      signature: "test",
      visibilitySignature: "test",
      rootLevel: level,
      folders: [],
      groupDefault: level,
      groups: [],
    }),
    levelAt: () => level,
    folderLevel: () => level,
    pathExists: () => true,
    hasLevel: (wanted) => wanted === level,
    groupLevel: () => level,
    hasGroupLevel: (wanted) => wanted === level,
    nearestRule: () => "",
    pathVisibleBeforeMoment: () => true,
    objectVisible: () => true,
    objectPath: () => null,
  };
  return { kind: "workspace", role: "member", reach };
}

// A resolver that knows no file-linked thread and no object. Channel-share
// cases carry it so their fixtures state the file half explicitly instead of
// inheriting whatever a default would be.
const NO_FILE_CHAT: ShareFileChatResolver & Pick<ChatShareThreadResolver, "messageDeleted"> = {
  threadFileBinding: () => undefined,
  objectCurrentPath: () => undefined,
  objectIdAtPath: () => undefined,
  messageDeleted: () => false,
};

function momentPayload(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    momentId: "moment-1",
    versionId: "main",
    objectId: "object-1",
    path: "docs/a.md",
    recordedAtMs: 1000,
    operation: "write",
    payloadBeforeBlobSha256: null,
    payloadBeforePath: null,
    payloadAfterBlobSha256: "a".repeat(64),
    payloadAfterPath: "docs/a.md",
    metadata: { origin: "user" },
    beforePresent: "null",
    ...overrides,
  });
}

const pathShare: ShareSelector = { paths: ["docs"], versionId: null, access: "view" };

it.each(["live.audit.base"])("keeps %s out of every file-share level", (kind) => {
  const payload = JSON.stringify({
    formatVersion: 1,
    record: {
      checkpoint: { binding: { currentPath: "docs/a.md" }, stateDigest: "a".repeat(64) },
    },
  });
  for (const access of ["view", "comment", "edit"] as const) {
    expect(filterOpForShare({ ...pathShare, access }, kind, payload).allowed).toBe(false);
  }
});

describe("share selector validation", () => {
  it("requires a nonempty main-version file selector, or the whole workspace, at exact Edit access", () => {
    expect(isLiveEditShareSelector({ ...pathShare, access: "edit" })).toBe(true);
    expect(isLiveEditShareSelector(memberAt("edit"))).toBe(true);
    for (const selector of [
      pathShare,
      { ...pathShare, access: "comment" as const },
      { ...pathShare, access: "edit" as const, versionId: "pinned-version" },
      { ...pathShare, access: "edit" as const, paths: [] },
      { kind: "chat" as const, channelWireId: "channel-1", access: "read-write" as const },
      memberAt("view"),
      memberAt("comment"),
    ]) {
      expect(isLiveEditShareSelector(selector), JSON.stringify(selector)).toBe(false);
    }
  });

  it("refuses secret-classified paths at grant time, including encoded disguises", () => {
    for (const path of [".env", "config/.env", "app.env", ".env.local", "secrets%2eenv"]) {
      const result = validateShareSelector({ paths: [path] });
      expect(result.ok, path).toBe(false);
      if (!result.ok) expect(result.code).toBe("secret_path");
    }
  });

  it("refuses traversal, absolute, and reserved paths", () => {
    for (const path of [
      "../outside.md",
      "/etc/passwd",
      "..%2f..%2fescape",
      ".dohc/engine/engine.db",
      "a/../../b",
    ]) {
      const result = validateShareSelector({ paths: [path] });
      expect(result.ok, path).toBe(false);
      if (!result.ok) expect(["invalid_path", "secret_path"]).toContain(result.code);
    }
  });

  it("refuses shared-with-me selector paths (no transitive sharing of mounted shares)", () => {
    for (const path of ["shared-with-me/alex/brief.md", "Shared-With-Me/alex", "shared-with-me"]) {
      const result = validateShareSelector({ paths: [path] });
      expect(result.ok, path).toBe(false);
      if (!result.ok) expect(result.code).toBe("invalid_path");
    }
  });
});

describe("share op filter", () => {
  it("denies moments outside the selector, on prefix look-alikes, and on other versions", () => {
    expect(
      filterOpForShare(
        pathShare,
        "moment.append",
        momentPayload({ path: "src/app.ts", payloadAfterPath: "src/app.ts" }),
      ).allowed,
    ).toBe(false);
    expect(
      filterOpForShare(
        pathShare,
        "moment.append",
        momentPayload({ path: "docs-private/x.md", payloadAfterPath: "docs-private/x.md" }),
      ).allowed,
    ).toBe(false);
    expect(
      filterOpForShare(pathShare, "moment.append", momentPayload({ versionId: "version-2" }))
        .allowed,
    ).toBe(false);
  });

  it("denies every secret, chat, and conflict op kind outright", () => {
    for (const opKind of [
      "secret.file.put",
      "secret.file.delete",
      "secret.version.fork",
      "chat.channel.create",
      "chat.thread.create",
      "chat.thread.update",
      "chat.message.append",
      "chat.decision.set",
      "chat.attachment.add",
      "chat.reaction.set",
      "conflict.open",
      "conflict.resolve",
      "version.rename",
      "made.up.kind",
    ]) {
      const decision = filterOpForShare(
        pathShare,
        opKind,
        JSON.stringify({ path: "docs/a.md", versionId: "main", ciphertextSha256: "b".repeat(64) }),
      );
      expect(decision.allowed, opKind).toBe(false);
    }
  });

  it("never exposes conflict.resolve nested effects or successor roots to path shares", () => {
    const privateSha = "e".repeat(64);
    const successorSha = "f".repeat(64);
    const payload = JSON.stringify({
      formatVersion: 1,
      workspaceId: "workspace-a",
      conflictId: "conflict-1",
      status: "resolved",
      chosenFrom: "incoming",
      resolution: "applied-incoming",
      updatedAtMs: 2,
      targetVersionId: "main",
      sourceVersionId: "main",
      path: "docs/a.md",
      current: {},
      incoming: {},
      result: {},
      effects: [
        {
          opKind: "moment.append",
          payload: {
            versionId: "main",
            path: "private/hidden.md",
            payloadAfterPath: "private/hidden.md",
            payloadAfterBlobSha256: privateSha,
          },
        },
      ],
      lineageTransition: {
        successor: {
          updateBlobSha256: successorSha,
          stateVectorBlobSha256: privateSha,
        },
      },
    });
    const versionShare: ShareSelector = { paths: [], versionId: "main", access: "view" };

    for (const selector of [pathShare, versionShare]) {
      const decision = filterOpForShare(selector, "conflict.resolve", payload);
      expect(decision).toEqual({ allowed: false });
      expect(JSON.stringify(decision)).not.toContain("private/hidden.md");
      expect(JSON.stringify(decision)).not.toContain(privateSha);
      expect(JSON.stringify(decision)).not.toContain(successorSha);
    }
  });

  it("redacts version.create fork snapshots to the selector and drops the rest", () => {
    const selector: ShareSelector = { paths: ["docs"], versionId: "version-1", access: "view" };
    const payload = JSON.stringify({
      versionId: "version-1",
      name: "review",
      kind: "named",
      createdAtMs: 1,
      forkSnapshots: [
        {
          path: "docs/a.md",
          blobSha256: "a".repeat(64),
          updatedAtMs: 1,
          latestMomentId: "m1",
          metadata: {},
          objectId: "o1",
        },
        {
          path: "private/leak.md",
          blobSha256: "c".repeat(64),
          updatedAtMs: 1,
          latestMomentId: "m2",
          metadata: {},
          objectId: "o2",
        },
        {
          path: ".env",
          blobSha256: "d".repeat(64),
          updatedAtMs: 1,
          latestMomentId: "m3",
          metadata: {},
          objectId: "o3",
        },
      ],
    });
    const decision = filterOpForShare(selector, "version.create", payload);
    expect(decision.allowed).toBe(true);
    if (!decision.allowed) return;
    const redacted = decision.payload as { forkSnapshots: Array<{ path: string }> };
    expect(redacted.forkSnapshots.map((snapshot) => snapshot.path)).toEqual(["docs/a.md"]);
    expect(decision.blobSha256s).toEqual(["a".repeat(64)]);
    expect(JSON.stringify(decision.payload)).not.toContain("private/leak.md");
    expect(JSON.stringify(decision.payload)).not.toContain("c".repeat(64));
  });
});

describe("presence topic gate (MU-C1 x MU-C4)", () => {
  const channelShare: ChatChannelShareSelector = {
    kind: "chat",
    channelWireId: "wire-1",
    access: "read-write",
  };
  const threadResolver: ChatShareThreadResolver = {
    channelKind: (wireId) => (wireId === "wire-1" || wireId === "wire-2" ? "channel" : undefined),
    ...NO_FILE_CHAT,
    threadChannelWireId: (threadId) =>
      threadId === "thread-in" ? "wire-1" : threadId === "thread-out" ? "wire-2" : undefined,
  };

  it("scopes a chat member's presence to exactly the granted wire id", () => {
    expect(presenceTopicAllowedForShare(channelShare, "wire-1", threadResolver)).toBe(true);
    for (const topic of ["wire-2", "docs/a.md", "docs", ""]) {
      expect(presenceTopicAllowedForShare(channelShare, topic, threadResolver), topic).toBe(false);
    }
    expect(presenceTopicAllowedForShare(channelShare, "wire-1")).toBe(false);
  });
});

describe("chat share op filter", () => {
  const channelShare: ChatChannelShareSelector = {
    kind: "chat",
    channelWireId: "wire-shared",
    access: "read-write",
  };
  const resolver: ChatShareThreadResolver = {
    channelKind: (wireId) =>
      wireId === "wire-shared" || wireId === "wire-private" ? "channel" : undefined,
    ...NO_FILE_CHAT,
    threadChannelWireId: (threadId) =>
      threadId === "thread-in"
        ? "wire-shared"
        : threadId === "thread-out"
          ? "wire-private"
          : undefined,
  };

  function decide(opKind: string, payload: Record<string, unknown>) {
    return filterOpForShare(channelShare, opKind, JSON.stringify(payload), resolver);
  }

  it("serves a personal agent's id, and never the id of an agent a desktop runs", () => {
    const post = {
      messageId: "personal-message:m",
      threadId: "thread-in",
      authorKind: "agent",
      authorDisplayName: "Helper",
      authorUserId: "u1",
      agentConnectionId: "connection-1",
      body: "Done",
      createdAtMs: 2,
    };
    const personal = decide("chat.message.append", {
      ...post,
      authorAgentId: `p-${"a".repeat(26)}`,
    });
    expect(personal.allowed).toBe(true);
    if (!personal.allowed) return;
    expect(personal.payload).toMatchObject({
      authorAgentId: `p-${"a".repeat(26)}`,
      agentConnectionId: "connection-1",
    });
    const local = decide("chat.message.append", {
      ...post,
      messageId: "m-local",
      authorAgentId: "PRIVATE-helper",
    });
    expect(local.allowed).toBe(true);
    if (!local.allowed) return;
    expect(local.payload).not.toHaveProperty("authorAgentId");
    const reaction = {
      reactionId: "reaction",
      messageId: "m-local",
      threadId: "thread-in",
      emoji: "👍",
      authorId: "u1",
      authorKind: "agent",
      authorDisplayName: "Helper",
      state: "added",
      atMs: 3,
    };
    const personalReaction = decide("chat.reaction.set", {
      ...reaction,
      authorAgentId: `p-${"a".repeat(26)}`,
    });
    expect(personalReaction.allowed && personalReaction.payload).toMatchObject({
      authorAgentId: `p-${"a".repeat(26)}`,
    });
    const localReaction = decide("chat.reaction.set", {
      ...reaction,
      authorAgentId: "PRIVATE-helper",
    });
    expect(localReaction.allowed).toBe(true);
    if (!localReaction.allowed) return;
    expect(localReaction.payload).not.toHaveProperty("authorAgentId");
  });

  it("keeps only the file links a share's files cover in what a recipient reads, and stores an append as written", () => {
    const group = {
      kind: "group" as const,
      channelWireId: "wire-shared",
      paths: ["team"],
      versionId: null,
      access: "read-write" as const,
    };
    const work = `@[work:${"a".repeat(43)}]`;
    const body =
      `See @[team/plan.md#Goals] and ${work}, not @[finance/budget.md#Q3], @[team/./plan.md], ` +
      "`@[finance/x.md]`, @[a @[b] or @[finance/open\nnext line";
    const withheld = CHAT_FILE_LINK_WITHHELD;
    const message = {
      messageId: "m1",
      threadId: "thread-in",
      authorKind: "human",
      body,
      createdAtMs: 1,
      work: { status: "Wrote @[finance/budget.md]", url: "https://example.test/x" },
    };
    const read = filterOpForShare(group, "chat.message.append", JSON.stringify(message), resolver);
    expect(read.allowed).toBe(true);
    if (!read.allowed) return;
    expect((read.payload as { body: string }).body).toBe(
      `See @[team/plan.md#Goals] and ${work}, not ${withheld}, ${withheld}, ` +
        `\`${withheld}\`, ${withheld} or ${withheld}\nnext line`,
    );
    expect((read.payload as { work: unknown }).work).toEqual({
      status: `Wrote ${withheld}`,
      url: "https://example.test/x",
    });
    const chatOnly = filterOpForShare(
      channelShare,
      "chat.message.append",
      JSON.stringify({ ...message, body: "@[team/plan.md]" }),
      resolver,
    );
    expect(chatOnly.allowed && (chatOnly.payload as { body: string }).body).toBe(withheld);
    const linked = "@[finance/budget.md]";
    const served = [
      filterOpForShare(
        group,
        "chat.thread.create",
        JSON.stringify({
          threadId: "thread-new",
          title: linked,
          createdAtMs: 1,
          channelSlug: linked,
          channelWireId: "wire-shared",
          lane: "chat",
        }),
        resolver,
      ),
      filterOpForShare(
        group,
        "chat.decision.set",
        JSON.stringify({
          threadId: "thread-in",
          messageId: "m1",
          state: "open",
          atMs: 1,
          options: [linked, "Keep"],
          optionDetails: [linked, null],
          chosenOption: linked,
        }),
        resolver,
      ),
      filterOpForShare(
        group,
        "chat.reaction.set",
        JSON.stringify({
          reactionId: "r1",
          messageId: "m1",
          threadId: "thread-in",
          emoji: linked,
          authorId: "u",
          authorKind: "human",
          authorDisplayName: linked,
          state: "on",
          atMs: 1,
        }),
        resolver,
      ),
      filterOpForShare(
        group,
        "chat.channel.create",
        JSON.stringify({
          channelId: "c1",
          name: linked,
          slug: "team",
          kind: "channel",
          createdAtMs: 1,
          wireId: "wire-shared",
          purpose: linked,
          folderPath: "team",
        }),
        resolver,
      ),
    ];
    for (const decision of served) {
      expect(decision.allowed).toBe(true);
      expect(JSON.stringify(decision.allowed && decision.payload)).not.toContain("finance");
    }
    const near = `${"x".repeat(300 - linked.length)}${linked}`;
    const longer = filterOpForShare(
      group,
      "chat.decision.set",
      JSON.stringify({
        threadId: "thread-in",
        messageId: "m1",
        state: "open",
        atMs: 1,
        options: ["Go", "Stay"],
        optionDetails: [near, "Short"],
      }),
      resolver,
    );
    expect(longer.allowed && (longer.payload as { optionDetails: unknown }).optionDetails).toEqual([
      null,
      "Short",
    ]);
    const append = filterOpForShareAppend(
      channelShare,
      "chat.message.append",
      JSON.stringify({ ...message, body: linked }),
      resolver,
    );
    expect(append.allowed && (append.payload as { body: string }).body).toBe(linked);
  });

  it("excludes another channel's ops with sentinel content (fail-closed leak test)", () => {
    expect(
      decide("chat.channel.create", {
        channelId: "c2",
        name: "SENTINEL-private-channel",
        slug: "private",
        kind: "channel",
        createdAtMs: 1,
        wireId: "wire-private",
      }).allowed,
    ).toBe(false);
    expect(
      decide("chat.thread.create", {
        threadId: "thread-out",
        title: "SENTINEL-private-title",
        createdAtMs: 1,
        channelSlug: "private",
        channelWireId: "wire-private",
      }).allowed,
    ).toBe(false);
    expect(
      decide("chat.message.append", {
        messageId: "m2",
        threadId: "thread-out",
        authorKind: "human",
        authorDisplayName: "A",
        body: "SENTINEL-private-message",
        createdAtMs: 1,
      }).allowed,
    ).toBe(false);
    expect(
      decide("chat.reaction.set", {
        reactionId: "r2",
        messageId: "m2",
        threadId: "thread-out",
        emoji: "👍",
        authorId: "u1",
        authorKind: "human",
        authorDisplayName: "A",
        state: "added",
        atMs: 1,
      }).allowed,
    ).toBe(false);
    expect(
      decide("chat.decision.set", {
        threadId: "thread-out",
        messageId: "m2",
        state: "open",
        atMs: 1,
      }).allowed,
    ).toBe(false);
    expect(
      decide("chat.attachment.add", {
        attachmentId: "a2",
        threadId: "thread-out",
        messageId: "m2",
        targetKind: "file",
        objectId: "private",
        createdAtMs: 1,
      }).allowed,
    ).toBe(false);
    expect(
      decide("chat.message.append", {
        messageId: "m3",
        threadId: "thread-unknown",
        authorKind: "human",
        authorDisplayName: "A",
        body: "SENTINEL-unknown",
        createdAtMs: 1,
      }).allowed,
    ).toBe(false);
  });

  it("excludes a forged thread.create that claims the granted channel for an existing foreign thread", () => {
    expect(
      decide("chat.thread.create", {
        threadId: "thread-out",
        title: "",
        createdAtMs: 1,
        channelSlug: "team",
        channelWireId: "wire-shared",
      }).allowed,
    ).toBe(false);
    expect(
      decide("chat.thread.create", {
        threadId: "thread-new",
        title: "",
        createdAtMs: 1,
        channelWireId: "wire-shared",
        linkedObjectId: "obj-1",
      }).allowed,
    ).toBe(false);
  });

  it("excludes every non-chat op kind from a chat share (sentinels never leak)", () => {
    for (const [opKind, payload] of [
      ["workspace.init", {}],
      [
        "moment.append",
        JSON.parse(momentPayload({ path: "docs/SENTINEL-file.md" })) as Record<string, unknown>,
      ],
      [
        "secret.file.put",
        { versionId: "main", path: "notes/.env", ciphertextSha256: "b".repeat(64) },
      ],
      ["version.create", { versionId: "main", forkSnapshots: [] }],
      ["ydoc.update", { path: "docs/a.md", updateBlobSha256: "c".repeat(64) }],
      ["live.audit.base", { record: { checkpoint: { stateDigest: "d".repeat(64) } } }],
      ["conflict.open", {}],
      ["chat.thread.update", { threadId: "thread-in" }],
      ["made.up.kind", { threadId: "thread-in" }],
    ] as const) {
      const decision = filterOpForShare(channelShare, opKind, JSON.stringify(payload), resolver);
      expect(decision.allowed, opKind).toBe(false);
    }
  });

  it("denies every chat op kind on an agent channel even with a matching grant", () => {
    const agentShare: ChatChannelShareSelector = {
      kind: "chat",
      channelWireId: "wire-agent",
      access: "read-write",
    };
    const agentResolver: ChatShareThreadResolver = {
      channelKind: (wireId) => (wireId === "wire-agent" ? "agent" : undefined),
      ...NO_FILE_CHAT,
      threadChannelWireId: (threadId) => (threadId === "thread-agent" ? "wire-agent" : undefined),
    };
    const ops: Array<readonly [string, Record<string, unknown>]> = [
      ["chat.channel.create", { wireId: "wire-agent", kind: "agent" }],
      ["chat.thread.create", { threadId: "thread-agent", channelWireId: "wire-agent" }],
      ["chat.message.append", { messageId: "m-agent", threadId: "thread-agent" }],
      [
        "chat.reaction.set",
        { reactionId: "r-agent", messageId: "m-agent", threadId: "thread-agent" },
      ],
      [
        "chat.decision.set",
        { messageId: "m-agent", threadId: "thread-agent", state: "open", atMs: 1 },
      ],
      [
        "chat.attachment.add",
        {
          attachmentId: "a-agent",
          messageId: "m-agent",
          threadId: "thread-agent",
          targetKind: "file",
          objectId: "private",
          createdAtMs: 1,
        },
      ],
    ];
    for (const [opKind, payload] of ops) {
      expect(
        filterOpForShare(agentShare, opKind, JSON.stringify(payload), agentResolver).allowed,
        opKind,
      ).toBe(false);
    }
  });
});

describe("file-chat share filter", () => {
  // docs/in.md is inside the selector; notes/out.md is not. `object-gone` was
  // deleted and `object-unknown` was never seen — the two halves of the
  // tri-state that must both deny.
  const fileChat: ShareFileChatResolver & Pick<ChatShareThreadResolver, "messageDeleted"> = {
    messageDeleted: () => false,
    threadFileBinding: (threadId) =>
      threadId === "thread-in"
        ? { kind: "object", objectId: "object-in" }
        : threadId === "thread-out"
          ? { kind: "object", objectId: "object-out" }
          : threadId === "thread-gone"
            ? { kind: "object", objectId: "object-gone" }
            : threadId === "thread-unknown"
              ? { kind: "object", objectId: "object-unknown" }
              : threadId === "thread-unbound"
                ? null
                : threadId === "thread-by-path"
                  ? { kind: "path", path: "docs/in.md" }
                  : threadId === "thread-by-outside-path"
                    ? { kind: "path", path: "notes/out.md" }
                    : undefined,
    objectCurrentPath: (objectId) =>
      objectId === "object-in"
        ? "docs/in.md"
        : objectId === "object-out"
          ? "notes/out.md"
          : objectId === "object-gone"
            ? null
            : undefined,
    objectIdAtPath: (path) =>
      path === "docs/in.md" ? "object-in" : path === "notes/out.md" ? "object-out" : undefined,
  };
  const resolver: ChatShareThreadResolver = {
    channelKind: () => undefined,
    threadChannelWireId: () => undefined,
    ...fileChat,
  };
  const share = (access: "view" | "comment" | "edit"): ShareSelector => ({
    paths: ["docs"],
    versionId: null,
    access,
  });
  const threadCreate = (overrides: Record<string, unknown> = {}) =>
    JSON.stringify({
      threadId: "thread-in",
      title: "About this file",
      createdAtMs: 10,
      linkedAtMs: 11,
      linkedObjectId: "object-in",
      linkedPathHint: "docs/stale-hint.md",
      internalAudit: "SENTINEL-THREAD-INTERNAL",
      ...overrides,
    });
  const message = (threadId: string) =>
    JSON.stringify({
      messageId: "m-1",
      threadId,
      authorKind: "human",
      authorDisplayName: "A",
      authorUserId: "user-a",
      body: "hi",
      createdAtMs: 12,
      deviceId: "SENTINEL-MSG-DEVICE",
    });

  it("serves a thread about an in-selector file as linkedPath, never as an object id or a hint", () => {
    const decision = filterOpForShare(
      share("view"),
      "chat.thread.create",
      threadCreate(),
      resolver,
    );
    expect(decision.allowed).toBe(true);
    if (!decision.allowed) return;
    expect(decision.payload).toEqual({
      threadId: "thread-in",
      title: "About this file",
      createdAtMs: 10,
      linkedAtMs: 11,
      linkedPath: "docs/in.md",
    });
    // The three fields that must never cross: the granter's object id (which
    // names nothing on the recipient's side), the display-only hint, and any
    // field the stored payload grows later.
    const served = JSON.stringify(decision.payload);
    for (const absent of ["linkedObjectId", "linkedPathHint", "SENTINEL-THREAD-INTERNAL"]) {
      expect(served, absent).not.toContain(absent);
    }
    // The share-blob route reads exactly this to decide reachability, so a
    // chat decision that exposed a hash would silently widen blob access.
    expect(decision.blobSha256s).toEqual([]);
  });

  it("serves a thread-scoped op only when its thread resolves inside the selector", () => {
    for (const opKind of [
      "chat.message.append",
      "chat.reaction.set",
      "chat.decision.set",
      "chat.attachment.add",
    ]) {
      expect(
        filterOpForShare(share("view"), opKind, message("thread-in"), resolver).allowed,
        opKind,
      ).toBe(true);
      expect(
        filterOpForShare(share("view"), opKind, message("thread-out"), resolver).allowed,
        opKind,
      ).toBe(false);
    }
  });

  it("refuses a re-create that would move an existing thread into the share", () => {
    // The log's earliest create binds thread-out to a file outside the
    // selector. A later create claiming an in-selector file is the forgery
    // earliest-wins exists to stop.
    expect(
      filterOpForShare(
        share("comment"),
        "chat.thread.create",
        threadCreate({ threadId: "thread-out", linkedObjectId: "object-in" }),
        resolver,
      ).allowed,
    ).toBe(false);
    expect(
      filterOpForShare(
        share("comment"),
        "chat.thread.create",
        threadCreate({ threadId: "thread-in", linkedObjectId: "object-out" }),
        resolver,
      ).allowed,
    ).toBe(false);
  });

  it("never serves or takes an account's thread read mark through a file or folder share, at any level", () => {
    const mark = JSON.stringify({
      accountUserId: "user-a",
      threadId: "thread-in",
      lastReadCreatedAtMs: 1,
      lastReadMessageId: "m-1",
      atMs: 1,
    });
    for (const access of ["view", "comment", "edit"] as const) {
      const file: ShareSelector = { paths: ["docs/in.md"], versionId: null, access };
      for (const [name, selector] of [
        ["folder", share(access)],
        ["file", file],
      ] as const) {
        expect(
          filterOpForShare(selector, "chat.thread.read.set", mark, resolver).allowed,
          `${name} read @ ${access}`,
        ).toBe(false);
        expect(
          filterOpForShareAppend(selector, "chat.thread.read.set", mark, resolver).allowed,
          `${name} append @ ${access}`,
        ).toBe(false);
      }
    }
  });

  it("takes a comment only through a share of main", () => {
    const writes = [
      ["chat.thread.create", JSON.stringify({ ...JSON.parse(threadCreate()), threadId: "new" })],
      ["chat.message.append", message("thread-in")],
      [
        "chat.reaction.set",
        JSON.stringify({
          reactionId: "r-1",
          messageId: "m-1",
          threadId: "thread-in",
          emoji: "✅",
          authorId: "user-a",
          authorKind: "human",
          authorDisplayName: "A",
          state: "added",
          atMs: 13,
        }),
      ],
    ] as const;
    for (const access of ["comment", "edit"] as const) {
      const pinned: ShareSelector = { ...share(access), versionId: "v1" };
      for (const [opKind, payload] of writes) {
        expect(
          filterOpForShareAppend(share(access), opKind, payload, resolver).allowed,
          `${opKind} @ ${access}`,
        ).toBe(true);
        expect(
          filterOpForShareAppend(pinned, opKind, payload, resolver).allowed,
          `${opKind} @ ${access}, pinned`,
        ).toBe(false);
      }
    }
  });
});

describe("proposed change share filter", () => {
  it("takes a proposed change only through a share of main", () => {
    const live: ShareSelector = { paths: ["docs"], versionId: null, access: "edit" };
    const pinned: ShareSelector = { ...live, versionId: "v1" };
    const write = {
      basedOnPath: "docs/plan.md",
      basedOnBlobSha256: "1".repeat(64),
      operation: "write",
      afterPath: "docs/plan.md",
      afterBlobSha256: "2".repeat(64),
      afterContentKind: "text",
      afterByteLength: 12,
      recordedAtMs: 1,
    };
    const remove = {
      ...write,
      operation: "delete",
      afterPath: null,
      afterBlobSha256: null,
      afterContentKind: null,
      afterByteLength: null,
    };
    const create = {
      ...write,
      basedOnPath: null,
      basedOnBlobSha256: null,
      afterPath: "docs/new.md",
    };
    for (const [name, change] of Object.entries({ write, remove, create })) {
      expect(filterProposedChangeForShare(live, change).allowed, name).toBe(true);
      expect(filterProposedChangeForShare(pinned, change).allowed, `${name}, pinned`).toBe(false);
    }
  });
});

describe("a new page under Edit", () => {
  const sha = (n: number) => String(n % 10).repeat(64);
  const page = (path: string, overrides: Record<string, unknown> = {}) => ({
    basedOnPath: null,
    basedOnBlobSha256: null,
    operation: "write",
    afterPath: path,
    afterBlobSha256: sha(1),
    afterContentKind: "text",
    afterByteLength: 12,
    recordedAtMs: 1,
    ...overrides,
  });
  const member = memberAt("edit");
  // The owner's main holds `docs/plan.md`, a Collection at `trip/packing`,
  // and a dataset at `trip/people`.
  const files = ["docs/plan.md", "trip/packing/collection.yaml", "trip/people/dataset.json"];
  const folders = (createsFolders: boolean): MemberFolders => ({
    holdsFile: (folder) => folder === "" || files.some((path) => path.startsWith(`${folder}/`)),
    holdsSchema: (folder) =>
      files.includes(`${folder}/collection.yaml`) || files.includes(`${folder}/dataset.json`),
    createsFolders,
  });
  const decide = (
    selector: Parameters<typeof filterCollectionWriteForShare>[0],
    changes: unknown[],
    createsFolders = false,
  ) => filterCollectionWriteForShare(selector, changes, undefined, folders(createsFolders));
  const REFUSED = { allowed: false };

  it("takes one Markdown create in a folder that holds a file, or at the top level", () => {
    for (const path of ["docs/idea.md", "idea.md", "docs/Idea.MD"]) {
      expect(decide(member, [page(path)]), path).toEqual({
        allowed: true,
        write: {
          kind: "new-page",
          folder: path.includes("/") ? "docs" : "",
          change: expect.objectContaining({ afterPath: path }),
        },
      });
    }
  });

  it("refuses a folder marker, however it is spelled, from a member or an admin by any lane", () => {
    const admin: WorkspaceShareSelector = { ...member, role: "admin" };
    const change = (afterPath: string) => ({
      basedOnPath: null,
      basedOnBlobSha256: null,
      operation: "write",
      afterPath,
      afterBlobSha256: sha(5),
      afterContentKind: "text",
      afterByteLength: 14,
      recordedAtMs: 5,
    });
    const markerWrite = (path: string) =>
      JSON.stringify({
        momentId: "m-marker",
        versionId: "main",
        objectId: "o-marker",
        path,
        recordedAtMs: 1,
        operation: "write",
        payloadBeforeBlobSha256: null,
        payloadBeforePath: null,
        payloadAfterBlobSha256: sha(6),
        payloadAfterPath: path,
        metadata: { origin: "user" },
        beforePresent: "null",
      });
    for (const selector of [member, admin]) {
      for (const path of ["docs/.dohc-access", "docs/.DOHC-Access", ".dohc-access"]) {
        expect(filterProposedChangeForShare(selector, change(path)).allowed, path).toBe(false);
        expect(filterOpForShare(selector, "moment.append", markerWrite(path)).allowed, path).toBe(
          false,
        );
        expect(decide(selector, [page(path, { afterContentKind: "text" })], true)).toEqual(REFUSED);
      }
    }
    // The same ordinary file is still an admin's to change.
    expect(
      filterProposedChangeForShare(
        admin,
        page("docs/plan.md", { basedOnPath: "docs/plan.md", basedOnBlobSha256: sha(3) }),
      ).allowed,
    ).toBe(true);
  });

  it("refuses every write when the relay found no role for the writer", () => {
    expect(filterCollectionWriteForShare(member, [page("docs/idea.md")], undefined, null)).toEqual(
      REFUSED,
    );
    expect(filterCollectionWriteForShare(member, [page("trip/packing/item.md")])).toEqual(REFUSED);
  });
});

describe("a rename capture recorded", () => {
  // Capture records a file moved outside dohc as a rename with its own
  // origin. Nothing in the relay reads a moment's origin, so it is served as
  // a rename made in dohc is: within a shared folder as a rename, and into
  // one not at all, so no recipient learns the path it came from.
  const rename = (origin: string, from: string, to: string) =>
    momentPayload({
      operation: "rename",
      path: to,
      payloadBeforePath: from,
      payloadBeforeBlobSha256: "a".repeat(64),
      payloadAfterPath: to,
      metadata: { origin, correlationId: "capture-pass-1" },
    });

  it("is served as the same rename made in dohc", () => {
    for (const selector of [pathShare, memberAt("view"), memberAt("edit")]) {
      for (const [from, to] of [
        ["docs/a.md", "docs/archive/a.md"],
        ["private/a.md", "docs/a.md"],
      ] as const) {
        expect(
          filterOpForShare(selector, "moment.append", rename("capture", from, to)),
          `${JSON.stringify(selector)} ${from}`,
        ).toEqual(filterOpForShare(selector, "moment.append", rename("user", from, to)));
      }
    }
  });

  it("reaches a link within the shared folder and never names a path outside it", () => {
    const within = filterOpForShare(
      pathShare,
      "moment.append",
      rename("capture", "docs/a.md", "docs/archive/a.md"),
    );
    expect(within.allowed).toBe(true);
    if (within.allowed) {
      expect(within.payload).toMatchObject({
        operation: "rename",
        payloadBeforePath: "docs/a.md",
        payloadAfterPath: "docs/archive/a.md",
        metadata: { origin: "sync" },
      });
      expect(JSON.stringify(within.payload)).not.toContain("capture-pass-1");
    }
    expect(
      filterOpForShare(pathShare, "moment.append", rename("capture", "private/a.md", "docs/a.md")),
    ).toEqual({ allowed: false });
  });
});
