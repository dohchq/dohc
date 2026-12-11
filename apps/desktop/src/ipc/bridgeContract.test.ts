import { describe, expect, it } from "vitest";
import { isSafeRelativePath } from "@dohc/workspace-contracts/workspace-paths";

import {
  ChatDispatchStateForThreadPayload,
  ChatDispatchStateForThreadResult,
  QueryCollectionRecordsPayload,
  CollectionRecordSchema,
  COLLECTION_VALUE_MAX_DEPTH,
  CreateWorkspaceFilePayload,
  CreateFileChatPayload,
  CreateWorkspaceVersionPayload,
  ApplyEngineYDocUpdateResult,
  OpenWorkspaceRequestPayload,
  ReloadRendererRequestPayload,
  ExportDocumentFilePayload,
  ListEngineMomentsPayload,
  ListFileChatsPayload,
  PresencePublishPayload,
  PresencePublishRequestPayload,
  presenceStateWithinCap,
  StopAgentRunPayload,
  ResumeThreadDispatchPayload,
  SendChatMessagePayload,
  SendChatMessageResult,
  SetChatReactionPayload,
  ResolveWorkspaceVersionConflictPayload,
  SwitchWorkspaceVersionPayload,
  ListSitesResult,
  StartSitePreviewPayload,
  StartSitePreviewResult,
  SetUserSettingsPayload,
  SetWorkspaceSettingsPayload,
  EngineYDocRemoteUpdateEvent,
  ExplorerMenuCommand,
  MenuCommand,
  SearchResultsEvent,
  WorkbenchMenuCommand,
  WriteWorkspaceTextPayload,
  WriteWorkspaceTextResult,
  CreateRelayShareLinkPayload,
  ListRelayShareLinksPayload,
  ListRelayShareLinksResult,
  PromoteRelayShareGrantPayload,
  PromoteRelayShareGrantResult,
  RelayShareGrantPromotionResponse,
  RelayShareGrantRevokeResponse,
  RevokeRelayShareGrantPayload,
  RevokeRelayShareGrantResult,
  ListShareProposalsPayload,
  ListShareProposalsResult,
  ListMyShareChangesPayload,
  ListMyShareChangesResult,
  GetRelayReceivedSharePayload,
  GetRelayReceivedShareResult,
  ListRelaySharesResult,
  RelayShareGrantedRow,
  RelayShareReceivedRow,
  RelayShareSelector,
  SettleShareProposalPayload,
  SubmitShareChangesPayload,
  WithdrawShareChangesPayload,
} from "./bridgeContract";
import { DEFAULT_USER_SETTINGS } from "../settings/userSettings";
import {
  WORKSPACE_NEW_FILE_TEXT_MAX_BYTES,
  WORKSPACE_TEXT_EDITOR_MAX_BYTES,
} from "../workspaces/workspaceTextLimits";

const shareUndoReceipt = { undoId: "undo-1", expiresAtMs: 600_020 };
const malformedShareUndoReceipts = [
  null,
  {},
  { expiresAtMs: 600_020 },
  { undoId: "undo-1" },
  { ...shareUndoReceipt, undoId: "" },
  { ...shareUndoReceipt, undoId: "x".repeat(257) },
  { ...shareUndoReceipt, expiresAtMs: -1 },
  { ...shareUndoReceipt, expiresAtMs: 1.5 },
  { ...shareUndoReceipt, expiresAtMs: "600020" },
  { ...shareUndoReceipt, credential: "must-not-cross" },
];

describe("owner relay share link IPC contract", () => {
  const readable = {
    shareId: "share-1",
    grantId: "grant-1",
    selector: { paths: ["docs"], versionId: null },
    access: "view" as const,
    generation: 2,
    status: "active" as const,
    createdAtMs: 10,
    revokedAtMs: null,
    lastUsedAtMs: 20,
    url: "https://share.example.test/s/#owner-secret",
    urlIssuedAtMs: 15,
    dependents: [
      {
        grantId: "dependent-1",
        recipientUserId: "user-1",
        recipientEmail: "reader@example.test",
        access: "view" as const,
        generation: 1,
        createdAtMs: 12,
      },
    ],
  };
  const damaged = {
    ...readable,
    shareId: "share-2",
    grantId: "grant-2",
    selector: null,
    access: "damaged-access",
    damaged: true as const,
    status: "revoked" as const,
    revokedAtMs: 30,
    lastUsedAtMs: null,
    url: null,
    urlIssuedAtMs: null,
    dependents: [],
  };

  it("preserves owner URLs while stripping credential fields", () => {
    const parsed = ListRelayShareLinksResult.parse({
      ok: true,
      nextCursor: "next-page",
      nextIndependentGrantCursor: "next-grant-page",
      links: [
        {
          ...readable,
          url: readable.url,
          secret: "must-not-cross",
          credential: { token: "must-not-cross" },
        },
        {
          ...damaged,
          selectorKind: "chat",
          url: damaged.url,
          secret: "must-not-cross",
          credentialId: "must-not-cross",
        },
      ],
      supportedLinkAccess: ["view", "comment"],
      independentGrants: [
        {
          shareId: "share-1",
          grantId: "independent-1",
          recipientUserId: "user-1",
          recipientEmail: "reader@example.test",
          access: "comment",
        },
      ],
    });

    expect(parsed).toEqual({
      links: [readable, damaged],
      supportedLinkAccess: ["view", "comment"],
      independentGrants: [
        {
          shareId: "share-1",
          grantId: "independent-1",
          recipientUserId: "user-1",
          recipientEmail: "reader@example.test",
          access: "comment",
        },
      ],
      nextCursor: "next-page",
      nextIndependentGrantCursor: "next-grant-page",
    });
    for (const row of parsed.links) {
      expect(row).toHaveProperty("url");
      expect(row).not.toHaveProperty("secret");
      expect(row).not.toHaveProperty("credential");
      expect(row).not.toHaveProperty("credentialId");
    }
    expect(
      ListRelayShareLinksPayload.parse({
        workspaceId: "workspace-1",
        cursor: "next-page",
        independentGrantCursor: "next-grant-page",
      }),
    ).toEqual({
      workspaceId: "workspace-1",
      cursor: "next-page",
      independentGrantCursor: "next-grant-page",
    });
    expect(
      ListRelayShareLinksPayload.safeParse({
        workspaceId: "workspace-1",
        cursor: "x".repeat(1_025),
      }).success,
    ).toBe(false);
    expect(
      ListRelayShareLinksResult.safeParse({
        links: Array.from({ length: 1_001 }, () => readable),
        supportedLinkAccess: ["view", "comment"],
        independentGrants: [],
      }).success,
    ).toBe(false);
    expect(
      ListRelayShareLinksResult.safeParse({
        links: [],
        supportedLinkAccess: ["view", "comment"],
        independentGrants: [],
        nextCursor: "x".repeat(1_025),
      }).success,
    ).toBe(false);
    expect(
      ListRelayShareLinksResult.safeParse({
        links: [],
        supportedLinkAccess: ["view", "comment"],
        independentGrants: [],
        nextIndependentGrantCursor: "x".repeat(1_025),
      }).success,
    ).toBe(false);
    expect(
      ListRelayShareLinksResult.parse({
        links: [],
        supportedLinkAccess: ["view", "comment"],
        independentGrants: [
          {
            shareId: "share-1",
            grantId: "independent-1",
            recipientUserId: "user-1",
            recipientEmail: "reader@example.test",
            access: "view",
            secret: "must-not-cross",
          },
        ],
      }).independentGrants[0],
    ).not.toHaveProperty("secret");
  });

  it("requires an explicit access level and excludes Edit on pinned versions", () => {
    expect(
      CreateRelayShareLinkPayload.safeParse({
        workspaceId: "workspace-1",
        paths: ["docs"],
        access: "view",
      }).success,
    ).toBe(true);
    expect(
      CreateRelayShareLinkPayload.safeParse({
        workspaceId: "workspace-1",
        versionId: "version-1",
        access: "comment",
      }).success,
    ).toBe(true);
    for (const payload of [
      { workspaceId: "workspace-1" },
      { workspaceId: "workspace-1", paths: ["docs"] },
      {
        workspaceId: "workspace-1",
        paths: ["docs"],
        versionId: "version-1",
        access: "view",
      },
      { workspaceId: "workspace-1", versionId: "version-1", access: "edit" },
      {
        workspaceId: "workspace-1",
        paths: ["docs"],
        access: "view",
        ownerUserId: "must-not-cross",
      },
    ]) {
      expect(CreateRelayShareLinkPayload.safeParse(payload).success).toBe(false);
    }
  });
});

describe("owner relay share discussion IPC contract", () => {
  it("pins promotion and reversible direct named revoke to closed transitions", () => {
    const promotion = {
      workspaceId: "workspace-1",
      shareId: "share-1",
      grantId: "named-grant-1",
      expectedParentGrantId: "link-grant-1",
      expectedParentGeneration: 2,
    };
    expect(PromoteRelayShareGrantPayload.parse(promotion)).toEqual(promotion);
    const revoke = {
      workspaceId: "workspace-1",
      shareId: "share-1",
      grantId: "named-grant-1",
    };
    expect(RevokeRelayShareGrantPayload.parse(revoke)).toEqual(revoke);
    for (const malformed of [
      { ...promotion, expectedParentGeneration: 0 },
      { ...promotion, expectedDependentGrantIds: [] },
      { ...promotion, recipientUserId: "must-not-cross" },
      { ...revoke, workspaceBody: "must-not-cross" },
      { ...revoke, dependentGrantIds: [] },
      { ...revoke, actor: { id: "must-not-cross" } },
    ]) {
      const schema =
        "expectedParentGrantId" in malformed
          ? PromoteRelayShareGrantPayload
          : RevokeRelayShareGrantPayload;
      expect(schema.safeParse(malformed).success).toBe(false);
    }

    const promoted = {
      grantId: "named-grant-1",
      access: "comment" as const,
      generation: 2,
      status: "active" as const,
      revokedAtMs: null,
      parentGrantId: null,
    };
    const revoked = {
      ...promoted,
      generation: 3,
      status: "revoked" as const,
      revokedAtMs: 20,
      undo: shareUndoReceipt,
    };
    expect(PromoteRelayShareGrantResult.parse(promoted)).toEqual(promoted);
    expect(RevokeRelayShareGrantResult.parse(revoked)).toEqual(revoked);
    expect(RelayShareGrantPromotionResponse.parse({ ok: true, ...promoted })).toEqual({
      ok: true,
      ...promoted,
    });
    expect(RelayShareGrantRevokeResponse.parse({ ok: true, ...revoked })).toEqual({
      ok: true,
      ...revoked,
    });
    const joinedThroughLink = { ...revoked, parentGrantId: "link-grant-1" };
    expect(RevokeRelayShareGrantResult.parse(joinedThroughLink)).toEqual(joinedThroughLink);
    expect(RelayShareGrantRevokeResponse.parse({ ok: true, ...joinedThroughLink })).toEqual({
      ok: true,
      ...joinedThroughLink,
    });
    const { undo: _undo, ...withoutUndo } = revoked;
    for (const [schema, base] of [
      [RevokeRelayShareGrantResult, withoutUndo],
      [RelayShareGrantRevokeResponse, { ok: true, ...withoutUndo }],
    ] as const) {
      expect(schema.safeParse(base).success).toBe(false);
      for (const undo of malformedShareUndoReceipts) {
        expect(schema.safeParse({ ...base, undo }).success).toBe(false);
      }
    }
    expect(
      RelayShareGrantPromotionResponse.safeParse({
        ok: true,
        ...promoted,
        recipientUserId: "must-not-cross",
      }).success,
    ).toBe(false);
    expect(
      RelayShareGrantRevokeResponse.safeParse({
        ok: true,
        ...revoked,
        credential: "must-not-cross",
      }).success,
    ).toBe(false);
    for (const [schema, malformed] of [
      [PromoteRelayShareGrantResult, { ...promoted, ok: true }],
      [PromoteRelayShareGrantResult, { ...promoted, undo: shareUndoReceipt }],
      [PromoteRelayShareGrantResult, { ...promoted, status: "revoked" }],
      [PromoteRelayShareGrantResult, { ...promoted, access: "owner" }],
      [PromoteRelayShareGrantResult, { ...promoted, parentGrantId: "link-grant-1" }],
      [RevokeRelayShareGrantResult, { ...revoked, revokedAtMs: null }],
      [RevokeRelayShareGrantResult, { ...revoked, url: "https://must-not-cross.test" }],
      [RevokeRelayShareGrantResult, { ...revoked, principalUserId: "must-not-cross" }],
    ] as const) {
      expect(schema.safeParse(malformed).success).toBe(false);
    }
  });
});

describe("relay share listing IPC contract", () => {
  const selector = { paths: ["docs"], versionId: null };
  const grant = { access: "edit" as const, grantId: "grant-1", generation: 2 };

  it("keeps stored selector scope separate from grant fields", () => {
    expect(RelayShareSelector.parse(selector)).toEqual(selector);
    expect(
      ListRelaySharesResult.parse({
        granted: [
          {
            shareId: "share-1",
            workspaceId: "remote-1",
            recipientUserId: "recipient-1",
            recipientEmail: "recipient@example.test",
            selector,
            ...grant,
            createdAtMs: 1,
            revokedAtMs: null,
            shareCode: "dohc-share:share-1:https://relay.test",
          },
        ],
        received: [
          {
            shareId: "share-2",
            granterEmail: "owner@example.test",
            genericChatWritable: true,
            selector,
            ...grant,
            createdAtMs: 1,
            shareCode: "dohc-share:share-2:https://relay.test",
          },
        ],
      }),
    ).toMatchObject({
      granted: [{ selector, ...grant }],
      received: [{ selector, ...grant }],
    });
  });

  it("refuses chat access on readable path rows and bounds damaged raw access", () => {
    const granted = {
      shareId: "share-1",
      workspaceId: "remote-1",
      recipientUserId: "recipient-1",
      recipientEmail: "recipient@example.test",
      selector,
      access: "read-write",
      grantId: "grant-1",
      generation: 1,
      createdAtMs: 1,
      revokedAtMs: null,
      shareCode: "dohc-share:share-1:https://relay.test",
    };
    const received = {
      shareId: "share-2",
      granterEmail: "owner@example.test",
      genericChatWritable: false,
      selector,
      access: "read-write",
      grantId: "grant-2",
      generation: 1,
      createdAtMs: 1,
      shareCode: "dohc-share:share-2:https://relay.test",
    };

    expect(RelayShareGrantedRow.safeParse(granted).success).toBe(false);
    expect(RelayShareReceivedRow.safeParse(received).success).toBe(false);
    expect(
      RelayShareGrantedRow.safeParse({
        ...granted,
        selector: null,
        damaged: true,
        access: "x".repeat(65),
      }).success,
    ).toBe(false);
    expect(
      RelayShareReceivedRow.safeParse({
        ...received,
        selector: null,
        damaged: true,
        access: "x".repeat(65),
      }).success,
    ).toBe(false);
  });
});

describe("exact received relay share IPC contract", () => {
  const received = {
    shareId: "share-exact",
    granterEmail: "owner@example.test",
    genericChatWritable: true,
    grantId: "grant-exact",
    generation: 1,
    createdAtMs: 1,
    shareCode: "dohc-share:share-exact:https://relay.test",
    selector: { paths: ["docs"], versionId: null },
    access: "view" as const,
  };

  it("accepts one strict share id and an explicit missing result", () => {
    expect(GetRelayReceivedSharePayload.parse({ shareId: "share-exact" })).toEqual({
      shareId: "share-exact",
    });
    expect(GetRelayReceivedShareResult.parse({ found: false })).toEqual({
      found: false,
    });

    for (const payload of [
      undefined,
      {},
      { shareId: "" },
      { shareId: "x".repeat(201) },
      { shareId: "share-exact", relayUrl: "https://attacker.test" },
    ]) {
      expect(GetRelayReceivedSharePayload.safeParse(payload).success).toBe(false);
    }
    expect(
      GetRelayReceivedShareResult.safeParse({
        found: false,
        share: received,
      }).success,
    ).toBe(false);
  });
});

describe("workspace text IPC contract", () => {
  const hash = "a".repeat(64);

  it("bounds new and existing file writes by exact UTF-8 bytes", () => {
    const exact = "\ud83d\udca1".repeat(WORKSPACE_TEXT_EDITOR_MAX_BYTES / 4);
    const over = `${exact}x`;
    const base = {
      workspaceId: "workspace-a",
      relativePath: "notes/a.md",
    };

    expect(
      CreateWorkspaceFilePayload.safeParse({
        ...base,
        initialText: exact,
      }).success,
    ).toBe(true);
    expect(
      WriteWorkspaceTextPayload.safeParse({
        ...base,
        text: exact,
        expectedContentHash: hash,
      }).success,
    ).toBe(true);

    for (const result of [
      CreateWorkspaceFilePayload.safeParse({ ...base, initialText: over }),
      WriteWorkspaceTextPayload.safeParse({
        ...base,
        text: over,
        expectedContentHash: hash,
      }),
    ]) {
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0]?.message).toBe(
          "Workspace text exceeds WORKSPACE_TEXT_EDITOR_MAX_BYTES: " +
            `limit ${WORKSPACE_TEXT_EDITOR_MAX_BYTES} bytes, observed ${WORKSPACE_TEXT_EDITOR_MAX_BYTES + 1} bytes`,
        );
      }
    }
  });

  it("creates a file no live document edits, such as a CSV export, beyond the editor's limit", () => {
    const base = { workspaceId: "workspace-a", relativePath: "exports/Trips.csv" };
    const export4MiB = "x".repeat(4 * 1024 * 1024);
    expect(CreateWorkspaceFilePayload.safeParse({ ...base, initialText: export4MiB }).success).toBe(
      true,
    );
    expect(
      CreateWorkspaceFilePayload.safeParse({
        ...base,
        relativePath: "notes/Trips.md",
        initialText: export4MiB,
      }).success,
    ).toBe(false);
    const over = CreateWorkspaceFilePayload.safeParse({
      ...base,
      initialText: "x".repeat(WORKSPACE_NEW_FILE_TEXT_MAX_BYTES + 1),
    });
    expect(over.success ? null : over.error.issues[0]?.message).toBe(
      "Workspace text exceeds WORKSPACE_NEW_FILE_TEXT_MAX_BYTES: " +
        `limit ${WORKSPACE_NEW_FILE_TEXT_MAX_BYTES} bytes, observed ${WORKSPACE_NEW_FILE_TEXT_MAX_BYTES + 1} bytes`,
    );
  });

  it("requires a lowercase SHA-256 precondition and validates both write outcomes", () => {
    expect(
      WriteWorkspaceTextPayload.parse({
        workspaceId: "workspace-a",
        relativePath: "notes/a.md",
        text: "next",
        expectedContentHash: hash,
      }).expectedContentHash,
    ).toBe(hash);
    expect(
      WriteWorkspaceTextPayload.safeParse({
        workspaceId: "workspace-a",
        relativePath: "notes/a.md",
        text: "next",
      }).success,
    ).toBe(false);
    expect(
      WriteWorkspaceTextPayload.safeParse({
        workspaceId: "workspace-a",
        relativePath: "notes/a.md",
        text: "next",
        expectedContentHash: hash.toUpperCase(),
      }).success,
    ).toBe(false);

    expect(WriteWorkspaceTextResult.parse({ status: "written", contentHash: hash })).toEqual({
      status: "written",
      contentHash: hash,
    });
    expect(
      WriteWorkspaceTextResult.parse({
        status: "conflict",
        currentContentHash: null,
      }),
    ).toEqual({ status: "conflict", currentContentHash: null });
    expect(
      WriteWorkspaceTextResult.parse({
        status: "conflict",
        currentContentHash: hash,
      }),
    ).toEqual({ status: "conflict", currentContentHash: hash });
  });
});

describe("collection IPC contracts", () => {
  it("rejects thousands-deep nested values with a validation error, not a stack overflow", () => {
    const base = { workspaceId: "workspace-1", collectionPath: "tasks" };
    const nested = (depth: number): unknown => {
      let value: unknown = "leaf";
      for (let level = 0; level < depth; level += 1) value = [value];
      return value;
    };
    const query = (value: unknown) => ({
      ...base,
      filter: { field: "status", operator: "equals", value },
    });
    const record = (value: unknown) => ({
      id: "rec-1",
      path: "tasks/one.md",
      conflicted: false,
      values: [
        {
          field: "status",
          value,
          validation: { status: "valid" },
          resolvedRelations: [],
        },
      ],
    });

    for (const deep of [nested(COLLECTION_VALUE_MAX_DEPTH + 1), nested(5_000)]) {
      expect(QueryCollectionRecordsPayload.safeParse(query(deep)).success).toBe(false);
      expect(CollectionRecordSchema.safeParse(record(deep)).success).toBe(false);
    }

    const atCap = nested(COLLECTION_VALUE_MAX_DEPTH);
    expect(QueryCollectionRecordsPayload.safeParse(query(atCap)).success).toBe(true);
    expect(CollectionRecordSchema.safeParse(record(atCap)).success).toBe(true);
  });
});

describe("settings IPC contract", () => {
  it("rejects unknown settings keys, invalid values, bounds, and oversized strings", () => {
    expect(
      SetUserSettingsPayload.safeParse({
        base: DEFAULT_USER_SETTINGS,
        settings: {
          ...DEFAULT_USER_SETTINGS,
          secretToken: "nope",
        },
      }).success,
    ).toBe(false);
    expect(
      SetUserSettingsPayload.safeParse({
        base: DEFAULT_USER_SETTINGS,
        settings: {
          ...DEFAULT_USER_SETTINGS,
          appearance: {
            ...DEFAULT_USER_SETTINGS.appearance,
            themeMode: "sepia",
          },
        },
      }).success,
    ).toBe(false);
    expect(
      SetUserSettingsPayload.safeParse({
        base: DEFAULT_USER_SETTINGS,
        settings: {
          ...DEFAULT_USER_SETTINGS,
          editor: {
            ...DEFAULT_USER_SETTINGS.editor,
            fontSize: 25,
          },
        },
      }).success,
    ).toBe(false);
    expect(
      SetWorkspaceSettingsPayload.safeParse({
        workspaceId: "WS-settings",
        patch: {},
      }).success,
    ).toBe(false);
    expect(
      SetWorkspaceSettingsPayload.safeParse({
        workspaceId: "",
        patch: {},
      }).success,
    ).toBe(false);
    expect(
      SetWorkspaceSettingsPayload.safeParse({
        workspaceId: "ws-settings",
        patch: { privacy: { confirmExternalLinks: "yes" } },
      }).success,
    ).toBe(false);
    expect(
      SetWorkspaceSettingsPayload.safeParse({
        workspaceId: "ws-settings",
        patch: { agents: { mcpAutoStart: false } },
      }).success,
    ).toBe(false);
  });

  it("keeps chat-run stop and resume controls workspace scoped", () => {
    expect(
      StopAgentRunPayload.parse({
        workspaceId: "ws-settings",
        runId: "run-1",
      }),
    ).toEqual({ workspaceId: "ws-settings", runId: "run-1" });
    expect(
      StopAgentRunPayload.safeParse({
        workspaceId: "ws-settings",
        pid: 42,
      }).success,
    ).toBe(false);
    expect(
      ResumeThreadDispatchPayload.parse({
        workspaceId: "ws-settings",
        threadId: "thread-1",
      }),
    ).toEqual({ workspaceId: "ws-settings", threadId: "thread-1" });
    expect(
      ResumeThreadDispatchPayload.safeParse({
        workspaceId: "ws-settings",
        threadId: "thread-1",
        paused: false,
      }).success,
    ).toBe(false);
    expect(
      ChatDispatchStateForThreadPayload.parse({
        workspaceId: "ws-settings",
        threadId: "thread-1",
      }),
    ).toEqual({ workspaceId: "ws-settings", threadId: "thread-1" });
    expect(
      ChatDispatchStateForThreadResult.parse({
        liveRunId: "run-1",
        liveTriggerMessageId: null,
        pendingCount: 2,
        paused: false,
      }),
    ).toEqual({ liveRunId: "run-1", liveTriggerMessageId: null, pendingCount: 2, paused: false });
    expect(
      ChatDispatchStateForThreadResult.safeParse({
        liveRunId: null,
        liveTriggerMessageId: null,
        pendingCount: -1,
        paused: true,
      }).success,
    ).toBe(false);
    const live = { liveRunId: "run-1", liveTriggerMessageId: null, pendingCount: 0, paused: false };
    expect(
      ChatDispatchStateForThreadResult.parse({ ...live, liveStartedAtMs: 1_700 }).liveStartedAtMs,
    ).toBe(1_700);
    expect(
      ChatDispatchStateForThreadResult.safeParse({ ...live, liveStartedAtMs: -1 }).success,
    ).toBe(false);
  });
});

describe("menu command boundaries", () => {
  it("reject case variants, unknown ids, and non-primitive impostors", () => {
    for (const value of [
      "NEW-FILE",
      "New-File",
      "new-file ",
      "delete-everything",
      "",
      new String("new-file"),
      { toString: () => "new-file" },
      Object.assign(Object.create(null), { valueOf: () => "new-file" }),
      ["new-file"],
      null,
      undefined,
      0,
      Symbol("new-file"),
    ]) {
      expect(MenuCommand.safeParse(value).success).toBe(false);
    }
    for (const value of ["RENAME", "rename ", "rm -rf", "", new String("rename"), ["rename"]]) {
      expect(ExplorerMenuCommand.safeParse(value).success).toBe(false);
    }
    for (const value of ["CLOSE-TAB", "close-tab ", "open-terminal", new String("close-tab")]) {
      expect(WorkbenchMenuCommand.safeParse(value).success).toBe(false);
    }
  });
});

describe("search results event boundary", () => {
  const entry = {
    path: "notes/a.md",
    line: 3,
    column: 5,
    preview: "one needle two",
    matchStart: 4,
    matchEnd: 10,
  };
  const batch = { searchId: "s1", entries: [entry], done: false, limitHit: false };

  it("rejects unsafe paths: absolute, traversal, backslash, null byte, drive letter", () => {
    for (const path of [
      "/etc/passwd",
      "../escape.md",
      "a/../b.md",
      "a\\b.md",
      "a\0b.md",
      "C:evil.md",
      "",
      "x".repeat(5000),
    ]) {
      expect(
        SearchResultsEvent.safeParse({ ...batch, entries: [{ ...entry, path }] }).success,
        JSON.stringify(path),
      ).toBe(false);
    }
  });
});

describe("isSafeRelativePath", () => {
  it("rejects traversal, absolute, and separators in disguise", () => {
    for (const path of ["..", "a//b", "a/./b", "/a", "D:stuff", "a\\b", "a\0b"]) {
      expect(isSafeRelativePath(path), path).toBe(false);
    }
  });
});

describe("engine Y.Doc event boundaries", () => {
  it("reject a missing field, a bad sessionId, and a non-Uint8Array update", () => {
    const update = new Uint8Array([1]);
    for (const bad of [
      { update, lineageGeneration: 1 },
      { sessionId: "s", update: [1, 2, 3], lineageGeneration: 1 },
      { sessionId: "s", update: update.buffer, lineageGeneration: 1 },
      { sessionId: "", update, lineageGeneration: 1 },
      { sessionId: "s", update, lineageGeneration: 0 },
      null,
      [{ sessionId: "s", update }],
    ]) {
      expect(EngineYDocRemoteUpdateEvent.safeParse(bad).success).toBe(false);
    }
  });
});

describe("site IPC contract", () => {
  it("requires a mount root for shared-site authority", () => {
    const sharedSite = {
      root: "shared-with-me/alex/report",
      title: "Report",
      kind: "static",
      confidence: "high",
      entryPath: "shared-with-me/alex/report/index.html",
      configPath: null,
      packagePath: null,
      packageManager: null,
      scripts: {},
      configuredScripts: {},
      configuredPreviewMode: null,
      configuredBuildOutput: null,
      buildOutputs: [],
      sourceFiles: ["shared-with-me/alex/report/index.html"],
      shareManifest: {
        ok: true,
        manifest: {
          entryPath: "shared-with-me/alex/report/index.html",
          assets: [],
        },
      },
      diagnostics: [],
    };
    expect(
      ListSitesResult.safeParse({
        sites: [
          {
            ...sharedSite,
            authority: { kind: "share", mountRoot: "shared-with-me/alex" },
          },
        ],
      }).success,
    ).toBe(true);
    expect(
      ListSitesResult.safeParse({
        sites: [{ ...sharedSite, authority: { kind: "share" } }],
      }).success,
    ).toBe(false);
    expect(
      ListSitesResult.safeParse({
        sites: [{ ...sharedSite, authority: { kind: "share", mountRoot: "." } }],
      }).success,
    ).toBe(false);
    expect(
      ListSitesResult.safeParse({
        sites: [
          {
            ...sharedSite,
            authority: { kind: "share", mountRoot: "shared-with-me/someone-else" },
          },
        ],
      }).success,
    ).toBe(false);

    const workspaceSite = {
      ...sharedSite,
      root: "money",
      entryPath: "money/index.html",
      sourceFiles: ["money/index.html"],
      shareManifest: { ok: false, reason: "no-runnable-artifact" },
      authority: { kind: "workspace" },
    };
    expect(
      ListSitesResult.safeParse({
        sites: [
          {
            ...workspaceSite,
            declaredCollections: {
              datasetPaths: ["a/dataset.json", "b/dataset.json"],
              collectionPaths: ["responses"],
            },
          },
        ],
      }).success,
    ).toBe(true);
    expect(
      ListSitesResult.safeParse({
        sites: [
          {
            ...workspaceSite,
            declaredCollections: {
              datasetPaths: Array.from({ length: 17 }, (_, i) => `d${i}/dataset.json`),
              collectionPaths: [],
            },
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      ListSitesResult.safeParse({
        sites: [
          {
            ...workspaceSite,
            declaredCollections: {
              datasetPaths: [],
              collectionPaths: ["a", "b"],
            },
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("rejects unknown preview modes and non-local preview URLs", () => {
    expect(
      StartSitePreviewPayload.safeParse({
        workspaceId: "ws-sites",
        siteRoot: "site",
        mode: "native",
      }).success,
    ).toBe(false);
    expect(
      StartSitePreviewResult.safeParse({
        siteRoot: "site",
        mode: "static",
        url: "http://127.0.0.1:43210",
        logs: [],
        exited: false,
        generation: 1,
      }).success,
    ).toBe(true);
    expect(
      StartSitePreviewResult.safeParse({
        siteRoot: "site",
        mode: "static",
        url: "http://[::1]:43210/",
        logs: [],
        exited: false,
        generation: 1,
      }).success,
    ).toBe(true);
    expect(
      StartSitePreviewResult.safeParse({
        siteRoot: "site",
        mode: "static",
        url: "http://[::ffff:127.0.0.1]:43210/",
        logs: [],
        exited: false,
        generation: 1,
      }).success,
    ).toBe(true);
    expect(
      StartSitePreviewResult.safeParse({
        siteRoot: "site",
        mode: "static",
        url: "http://127.0.0.1/",
        logs: [],
        exited: false,
        generation: 1,
      }).success,
    ).toBe(true);
    expect(
      StartSitePreviewResult.safeParse({
        siteRoot: "site",
        mode: "static",
        url: "http://127.42.0.7:43210/",
        logs: [],
        exited: false,
        generation: 1,
      }).success,
    ).toBe(true);
    for (const url of [
      "https://example.com/",
      "file:///tmp/site/index.html",
      "javascript:alert(1)",
      "data:text/html,<h1>x</h1>",
      "http://0.0.0.0:43210/",
      "http://user:pass@127.0.0.1:43210/",
      "http://127.0.0.1:abc/",
      "http://127.0.0.1:0/",
      "http://127.0.0.1:70000/",
    ]) {
      expect(
        StartSitePreviewResult.safeParse({
          siteRoot: "site",
          mode: "static",
          url,
          logs: [],
          exited: false,
          generation: 1,
        }).success,
      ).toBe(false);
    }
  });
});

describe("workspace versions IPC contract", () => {
  it("rejects padded names, oversized inputs, and unknown resolution kinds", () => {
    expect(
      CreateWorkspaceVersionPayload.safeParse({
        workspaceId: "ws-versions",
        name: "  padded  ",
      }).success,
    ).toBe(false);
    expect(
      CreateWorkspaceVersionPayload.safeParse({
        workspaceId: "ws-versions",
        name: "x".repeat(81),
      }).success,
    ).toBe(false);
    expect(
      CreateWorkspaceVersionPayload.safeParse({
        workspaceId: "ws-versions",
        name: "",
      }).success,
    ).toBe(false);
    expect(
      SwitchWorkspaceVersionPayload.safeParse({
        workspaceId: "ws-versions",
        versionId: "",
      }).success,
    ).toBe(false);
    expect(
      ResolveWorkspaceVersionConflictPayload.safeParse({
        workspaceId: "ws-versions",
        conflictId: "conflict-1",
        resolution: { kind: "overwrite-everything" },
      }).success,
    ).toBe(false);
    // keep-combined requires the combined text.
    expect(
      ResolveWorkspaceVersionConflictPayload.safeParse({
        workspaceId: "ws-versions",
        conflictId: "conflict-1",
        resolution: { kind: "keep-combined" },
      }).success,
    ).toBe(false);
  });
});

describe("engine history and linked Chats IPC contract", () => {
  it("rejects empty paths, bad limits, and empty chat bodies", () => {
    // Path CONTAINMENT is enforced main-side (validateUserWritePath and the
    // engine's own path normalization); the wire schema only bounds shape.
    expect(
      ListFileChatsPayload.safeParse({
        workspaceId: "ws-engine",
        path: "",
      }).success,
    ).toBe(false);
    expect(
      ListEngineMomentsPayload.safeParse({
        workspaceId: "ws-engine",
        limit: 0,
      }).success,
    ).toBe(false);
    expect(
      ListEngineMomentsPayload.safeParse({
        workspaceId: "ws-engine",
        limit: 501,
      }).success,
    ).toBe(false);
    expect(
      CreateFileChatPayload.safeParse({
        workspaceId: "ws-engine",
        path: "",
      }).success,
    ).toBe(false);
    expect(
      SendChatMessagePayload.safeParse({
        workspaceId: "ws-engine",
        threadId: "thread-1",
        body: "",
      }).success,
    ).toBe(false);
    expect(
      SendChatMessagePayload.safeParse({
        workspaceId: "ws-engine",
        threadId: "thread-1",
        body: "x".repeat(65_536) + "\r\n\uFEFF ",
      }).success,
    ).toBe(true);
  });

  it("round-trips a sent chat message with main-derived authorship", () => {
    const result = SendChatMessageResult.parse({
      message: {
        presentation: { group: "fixture", hue: null, self: false },
        id: "message-1",
        threadId: "thread-1",
        authorKind: "human",
        authorDisplayName: "You",
        body: "First message",
        createdAtMs: 100,
      },
    });
    expect(result).toMatchObject({ message: { authorKind: "human" } });
    expect(
      SendChatMessageResult.parse({
        message: {
          presentation: { group: "fixture", hue: null, self: false },
          id: "message-2",
          threadId: "thread-1",
          authorKind: "agent",
          authorDisplayName: "agent-owner@example.com",
          body: "Agent reply",
          createdAtMs: 101,
        },
      }),
    ).toMatchObject({ message: { authorKind: "agent" } });
  });
});

describe("chat reaction emoji trust boundary (WS-MU-C2)", () => {
  function setPayload(emoji: string) {
    return SetChatReactionPayload.safeParse({
      workspaceId: "ws-engine",
      threadId: "thread-1",
      messageId: "message-1",
      emoji,
      state: "added",
    });
  }

  it("rejects non-emoji strings the length bound alone would let through", () => {
    for (const bad of [
      "hello",
      "http://evil.com",
      "a",
      "123",
      "👍 nice",
      " 👍",
      "1",
      "🏴\u{E0067}\u{E0062}",
      "x".repeat(40),
    ]) {
      expect(setPayload(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe("renderer document request identity", () => {
  const rendererDocumentId = "123e4567-e89b-42d3-a456-426614174000";

  it("requires preload's document id on workspace open and reload requests", () => {
    expect(
      OpenWorkspaceRequestPayload.parse({
        workspaceId: "ws-1",
        rendererDocumentId,
      }),
    ).toEqual({ workspaceId: "ws-1", rendererDocumentId });
    expect(ReloadRendererRequestPayload.parse({ rendererDocumentId })).toEqual({
      rendererDocumentId,
    });
    expect(OpenWorkspaceRequestPayload.safeParse({ workspaceId: "ws-1" }).success).toBe(false);
    expect(ReloadRendererRequestPayload.safeParse({}).success).toBe(false);
  });
});

describe("presence state size cap (MU-C5 DoS boundary)", () => {
  const incarnationId = "123e4567-e89b-42d3-a456-426614174001";

  function publishPayload(state: unknown) {
    return PresencePublishPayload.safeParse({
      scope: { kind: "workspace", workspaceId: "ws-1" },
      topic: "chat:thread-1",
      clientId: "client-1",
      incarnationId,
      state,
    });
  }

  it("binds a share presence scope to its origin workspace", () => {
    const base = {
      topic: "chat:thread-1",
      clientId: "client-1",
      incarnationId,
      state: null,
    };
    expect(
      PresencePublishPayload.safeParse({
        ...base,
        scope: {
          kind: "share",
          workspaceId: "ws-1",
          shareId: "share-1",
        },
      }).success,
    ).toBe(true);
    expect(
      PresencePublishPayload.safeParse({
        ...base,
        scope: { kind: "share", shareId: "share-1" },
      }).success,
    ).toBe(false);
  });

  it("requires preload's document identity only at the main request boundary", () => {
    const payload = PresencePublishPayload.parse({
      scope: { kind: "workspace", workspaceId: "ws-1" },
      topic: "chat:thread-1",
      clientId: "client-1",
      incarnationId,
      state: null,
    });
    expect(
      PresencePublishRequestPayload.safeParse({
        ...payload,
        rendererDocumentId: "123e4567-e89b-42d3-a456-426614174002",
      }).success,
    ).toBe(true);
    expect(PresencePublishRequestPayload.safeParse(payload).success).toBe(false);
  });

  it("rejects an oversized JSON state before main would serialize it", () => {
    expect(publishPayload({ blob: "x".repeat(64 * 1024) }).success).toBe(false);
  });

  it("presenceStateWithinCap short-circuits huge, cyclic, and non-JSON state", () => {
    expect(presenceStateWithinCap({ displayName: "Ada" })).toBe(true);
    expect(presenceStateWithinCap(null)).toBe(true);
    expect(presenceStateWithinCap("x".repeat(64 * 1024))).toBe(false);

    // A cycle would make JSON.stringify throw; the guard rejects it as over-cap.
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    expect(presenceStateWithinCap(cyclic)).toBe(false);

    // bigint isn't JSON-serializable.
    expect(presenceStateWithinCap({ n: 1n })).toBe(false);

    let deep: unknown = 0;
    for (let i = 0; i < 200; i += 1) deep = { deep };
    expect(presenceStateWithinCap(deep)).toBe(false);
  });
});

describe("document export IPC contract", () => {
  const validPayload = {
    workspaceId: "ws-1",
    suggestedName: "Project Plan",
    content: "<!doctype html><html><body>hi</body></html>",
    kind: "html" as const,
  };

  it("rejects a suggested name containing a path separator", () => {
    expect(
      ExportDocumentFilePayload.safeParse({
        ...validPayload,
        suggestedName: "../escape",
      }).success,
    ).toBe(false);
    expect(
      ExportDocumentFilePayload.safeParse({
        ...validPayload,
        suggestedName: "sub\\dir",
      }).success,
    ).toBe(false);
  });
});

describe("engine Y.Doc update IPC contract", () => {
  it("distinguishes accepted updates from explicit main-process refusals", () => {
    expect(ApplyEngineYDocUpdateResult.parse({ accepted: true })).toEqual({
      accepted: true,
    });
    expect(
      ApplyEngineYDocUpdateResult.parse({
        accepted: false,
        reason: "lineage-transition",
      }),
    ).toEqual({ accepted: false, reason: "lineage-transition" });
    expect(
      ApplyEngineYDocUpdateResult.safeParse({
        accepted: false,
        reason: "silently-dropped",
      }).success,
    ).toBe(false);
  });
});

describe("share changes IPC contract", () => {
  const proposal = () => ({
    proposalId: "proposal-1",
    shareId: "share-1",
    proposedByEmail: "recipient@example.com",
    createdAtMs: 1,
    ops: 2,
  });

  it("refuses an operation, a state, or a decision outside its closed set", () => {
    expect(
      () =>
        ListShareProposalsResult.parse({
          proposals: [{ ...proposal(), ops: -1 }],
        }),
      "a negative count renders a review nobody can have",
    ).toThrow();
    expect(() =>
      ListMyShareChangesResult.parse({
        proposals: [{ proposalId: "p", state: "sent", createdAtMs: 1, files: 1 }],
      }),
    ).toThrow();
    expect(() =>
      SettleShareProposalPayload.parse({
        workspaceId: "ws-1",
        proposalId: "p",
        decision: "maybe",
      }),
    ).toThrow();
  });

  // The recipient names a workspace and nothing else. A share id on the wire
  // would be a client claiming which grant it is writing through.
  it("takes no share id from the renderer on either recipient channel", () => {
    expect(
      Object.keys(SubmitShareChangesPayload.parse({ workspaceId: "ws-1", shareId: "share-9" })),
    ).toEqual(["workspaceId"]);
    expect(
      Object.keys(
        WithdrawShareChangesPayload.parse({
          workspaceId: "ws-1",
          proposalId: "p",
          shareId: "share-9",
        }),
      ).sort(),
    ).toEqual(["proposalId", "workspaceId"]);
  });

  it("refuses a malformed payload rather than coercing it", () => {
    for (const payload of [
      { workspaceId: "" },
      { workspaceId: "Not A Workspace" },
      { workspaceId: 1 },
      {},
      null,
    ]) {
      expect(() => ListShareProposalsPayload.parse(payload), JSON.stringify(payload)).toThrow();
      expect(() => ListMyShareChangesPayload.parse(payload), JSON.stringify(payload)).toThrow();
      expect(() => SubmitShareChangesPayload.parse(payload), JSON.stringify(payload)).toThrow();
    }
    expect(() =>
      WithdrawShareChangesPayload.parse({ workspaceId: "ws-1", proposalId: "" }),
    ).toThrow();
    expect(() =>
      WithdrawShareChangesPayload.parse({ workspaceId: "ws-1", proposalId: "p".repeat(129) }),
    ).toThrow();
  });
});
