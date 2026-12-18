import { describe, expect, it } from "vitest";
import { isSafeRelativePath } from "@dohc/workspace-contracts/workspace-paths";

import {
  QueryCollectionRecordsPayload,
  CollectionRecordSchema,
  COLLECTION_VALUE_MAX_DEPTH,
  CreateWorkspaceFilePayload,
  OpenWorkspaceRequestPayload,
  ReloadRendererRequestPayload,
  PresencePublishPayload,
  SetUserSettingsPayload,
  SearchResultsEvent,
  WriteWorkspaceTextPayload,
  CreateRelayShareLinkPayload,
  ListRelayShareLinksPayload,
  ListRelayShareLinksResult,
  SubmitShareChangesPayload,
  WithdrawShareChangesPayload,
} from "./bridgeContract";
import { DEFAULT_USER_SETTINGS } from "../settings/userSettings";
import { WORKSPACE_TEXT_EDITOR_MAX_BYTES } from "../workspaces/workspaceTextLimits";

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

  it("counts a search's length in characters, as the engine does", () => {
    const search = (text: string) =>
      QueryCollectionRecordsPayload.safeParse({
        workspaceId: "workspace-1",
        collectionPath: "tasks",
        search: text,
      });
    expect(search("😀".repeat(200)).success).toBe(true);
    const refused = search("😀".repeat(201));
    expect(refused.success).toBe(false);
    expect(refused.error?.issues[0]?.message).toBe(
      "Search is 201 characters; the limit is 200 characters.",
    );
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

  it("rejects an oversized JSON state before main would serialize it", () => {
    expect(publishPayload({ blob: "x".repeat(64 * 1024) }).success).toBe(false);
  });
});

describe("share changes IPC contract", () => {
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
});
