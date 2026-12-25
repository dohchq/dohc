import { type ShareAccess } from "@dohc/security-contract/share-selector";
import { CHAT_FILE_LINK_WITHHELD } from "@dohc/workspace-contracts/chat-mentions";
import { describe, expect, it } from "vitest";
import {
  filterCollectionWriteForShare,
  filterOpForShare,
  filterOpForShareAppend,
  isLiveEditShareSelector,
  presenceTopicAllowedForShare,
  validateShareSelector,
  type ChatChannelShareSelector,
  type ChatShareThreadResolver,
  type ShareFileChatResolver,
  type ShareSelector,
  type WorkspaceShareSelector,
} from "./shareFilter";
import type { WorkspaceReach } from "./workspaceReach";

// The whole workspace at `level`, as the owner or a personal agent reaches it.
function workspaceAt(level: ShareAccess): WorkspaceShareSelector {
  const reach: WorkspaceReach = {
    level,
    levelAt: () => level,
    folderLevel: () => level,
    groupLevel: () => level,
    pathExists: () => true,
    objectVisible: () => true,
    objectPath: () => null,
  };
  return { kind: "workspace", reach };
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

describe("share selector validation", () => {
  it("requires a nonempty main-version file selector, or the whole workspace, at exact Edit access", () => {
    expect(isLiveEditShareSelector({ ...pathShare, access: "edit" })).toBe(true);
    expect(isLiveEditShareSelector(workspaceAt("edit"))).toBe(true);
    for (const selector of [
      pathShare,
      { ...pathShare, access: "comment" as const },
      { ...pathShare, access: "edit" as const, versionId: "pinned-version" },
      { ...pathShare, access: "edit" as const, paths: [] },
      { kind: "chat" as const, channelWireId: "channel-1", access: "read-write" as const },
      workspaceAt("view"),
      workspaceAt("comment"),
    ]) {
      expect(isLiveEditShareSelector(selector), JSON.stringify(selector)).toBe(false);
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
});

describe("file-chat share filter", () => {
  // docs/in.md is inside the selector; notes/out.md is not.
  const fileChat: ShareFileChatResolver & Pick<ChatShareThreadResolver, "messageDeleted"> = {
    messageDeleted: () => false,
    threadFileBinding: (threadId) =>
      threadId === "thread-in"
        ? { kind: "object", objectId: "object-in" }
        : threadId === "thread-out"
          ? { kind: "object", objectId: "object-out" }
          : undefined,
    objectCurrentPath: (objectId) =>
      objectId === "object-in"
        ? "docs/in.md"
        : objectId === "object-out"
          ? "notes/out.md"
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
    threadShown: () => true,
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
});

describe("a new page through the whole workspace", () => {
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
  it("takes none: the owner's own reach writes on their computer, never through a share", () => {
    for (const path of ["docs/idea.md", "idea.md"])
      expect(filterCollectionWriteForShare(workspaceAt("edit"), [page(path)]), path).toEqual({
        allowed: false,
      });
  });
});
