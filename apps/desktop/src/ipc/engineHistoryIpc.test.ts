import { historyPageFields } from "../testing/historyPageFixture";
import { describe, expect, it, vi } from "vitest";
import {
  engineMomentDetailForIpc,
  listEngineMomentsForIpc,
  versionConflictForIpc,
  type EngineMomentAuthorNames,
} from "./engineHistoryIpc";
import {
  EngineMomentDetailRecord,
  EngineMomentRecord,
  ENGINE_TEXT_MAX_CHARS,
  ReadEngineMomentResult,
  WorkspaceVersionConflict,
} from "./bridgeContract";
import type { VersionedTextMoment } from "@dohc/workspace-contracts/engine";
import type { WorkspaceEngineMomentDetail } from "../workspaces/workspaceEngineCapture";
import { DaemonRefusalError } from "@dohc/workspace-engine-client";
import { LIVE_UPDATE_IDENTIFIER_MAX_BYTES } from "@dohc/live-session-contract/live-update-admission";

const names: EngineMomentAuthorNames = {
  agent: (author) => (author.onBehalfOf === "local" ? "You" : author.onBehalfOf),
  person: (author) => (author.humanId === "local" ? "Ice" : undefined),
  automation: (automationId) =>
    automationId.startsWith("collection:")
      ? { name: `Named ${automationId}`, collection: "Tasks" }
      : null,
  named: (author) => `${author.userId}@example.com (Edit)`,
  presentations: (authors) =>
    authors.map((author, index) => ({ group: `${author.kind}-${index}`, hue: null, self: false })),
};

const TEXT_SHA = "a".repeat(64);
const BINARY_SHA = "b".repeat(64);

describe("listEngineMomentsForIpc", () => {
  it.each(["list", "detail"])(
    "preserves relay confirmation through History %s validation",
    async (surface) => {
      const detail = detailWith({ before: null, after: textSide("new") });
      if (detail.protected) throw new Error("Expected a plaintext moment");
      const authors = [
        {
          kind: "human" as const,
          humanId: "recipient",
          humanName: "Recipient",
          relayConfirmed: true as const,
        },
      ];
      detail.moment.authors = authors;
      if (surface === "detail") {
        const result = ReadEngineMomentResult.parse({
          moment: engineMomentDetailForIpc(detail, names),
        });
        expect(result.moment?.authors).toEqual(authors);
        return;
      }
      const response = await listEngineMomentsForIpc(
        async () => ({
          moments: [{ ...detail.moment, momentOrder: 1, protected: false }],
          nextCursor: null,
          latestMomentOrder: 1,
          activeVersionId: "main",
          ...historyPageFields,
        }),
        names,
      );
      if (!("moments" in response)) throw new Error("Expected ready history");
      expect(response.moments[0]?.authors).toEqual(authors);
    },
  );
  it.each(["History is still updating. Try again.", "Workspace is still updating. Try again."])(
    "preserves the %s refusal as a structured IPC result",
    async (message) => {
      const updating = new DaemonRefusalError(
        {
          code: "OVERLOADED",
          message,
          retry: "afterBackoff",
        },
        null,
      );
      const read = vi.fn(() => Promise.reject(updating));

      await expect(listEngineMomentsForIpc(read, names)).resolves.toEqual({
        status: "updating",
      });
    },
  );

  it("gives list and detail records one presentation per author, and requires it", async () => {
    const detail = detailWith({ before: null, after: textSide("new") });
    if (detail.protected) throw new Error("Expected a plaintext moment");
    detail.moment.authors = [
      { kind: "named", userId: "ana", grantId: "grant", grantGeneration: 1 },
      { kind: "agent", agentId: "agent" },
    ];
    const record = engineMomentDetailForIpc(detail, names);
    expect(record.authorPresentations).toEqual([
      { group: "named-0", hue: null, self: false },
      { group: "agent-1", hue: null, self: false },
    ]);
    expect(EngineMomentDetailRecord.parse(record)).toEqual(record);
    const { authorPresentations: _omitted, ...missing } = record;
    for (const shape of [
      missing,
      { ...record, authorPresentations: record.authorPresentations!.slice(1) },
    ]) {
      expect(EngineMomentDetailRecord.safeParse(shape).success).toBe(false);
      expect(EngineMomentRecord.safeParse({ ...shape, momentOrder: 1 }).success).toBe(false);
    }
    expect(
      EngineMomentRecord.safeParse({
        ...record,
        momentOrder: 1,
        authors: undefined,
        authorPresentations: undefined,
      }).success,
    ).toBe(true);
    expect(
      EngineMomentRecord.parse({
        ...record,
        momentOrder: 1,
        authorPresentations: record.authorPresentations!.map((token) => ({
          ...token,
          userId: "ana",
        })),
      }).authorPresentations,
    ).toEqual(record.authorPresentations);
  });

  it("does not reclassify an unknown daemon failure", async () => {
    const unknown = new DaemonRefusalError(
      {
        code: "OVERLOADED",
        message: "The engine is overloaded.",
        retry: "afterBackoff",
      },
      null,
    );

    await expect(listEngineMomentsForIpc(() => Promise.reject(unknown), names)).rejects.toBe(
      unknown,
    );
  });
});

function textSide(text: string) {
  return {
    path: "data.md",
    contentKind: "text" as const,
    sha256: TEXT_SHA,
    byteLength: Buffer.byteLength(text, "utf8"),
    text,
  };
}

function binarySide(byteLength = 4) {
  return {
    path: "data.md",
    contentKind: "binary" as const,
    sha256: BINARY_SHA,
    byteLength,
    // Binary payload sides never carry text — the store serves "".
    text: "",
  };
}

function detailWith(
  payload: VersionedTextMoment["payload"],
  operation: "write" | "rename" | "delete" = "write",
): WorkspaceEngineMomentDetail {
  return {
    protected: false,
    moment: {
      id: "moment_1",
      workspaceId: "ws-engine",
      versionId: "main",
      objectId: "object_1",
      path: "data.md",
      recordedAtMs: 100,
      operation,
      payload,
      metadata: { origin: "local-file" },
    },
  };
}

describe("engineMomentDetailForIpc per-side content kinds", () => {
  it("names an automation author as main reads it, and nothing else", () => {
    const detail = detailWith({ before: null, after: textSide("new") });
    if (detail.protected) throw new Error("Expected a plaintext moment");
    detail.moment.authors = [
      { kind: "automation", automationId: "collection:Tasks#stamp", depth: 1 },
    ];
    const record = engineMomentDetailForIpc(detail, names);
    expect(record.automationAuthor).toEqual({
      name: "Named collection:Tasks#stamp",
      collection: "Tasks",
    });
    expect(record.agentAuthorName).toBeUndefined();
    expect(EngineMomentDetailRecord.parse(record)).toEqual(record);
    detail.moment.authors = [
      { kind: "automation", automationId: "other:tools/stamp", onBehalfOf: "local", depth: 1 },
    ];
    expect(engineMomentDetailForIpc(detail, names)).not.toHaveProperty("automationAuthor");
  });

  it("carries an Edit link's grant and principal, and names no person for it", () => {
    const detail = detailWith({ before: textSide("old"), after: textSide("new") });
    if (detail.protected) throw new Error("Expected a plaintext moment");
    const author = {
      kind: "link",
      grantId: "grant-1",
      grantGeneration: 2,
      principalId: "holder-1",
    } as const;
    detail.moment.authors = [author];
    const record = engineMomentDetailForIpc(detail, names);
    expect(record.linkAuthor).toEqual(author);
    expect(record.namedAuthor).toBeUndefined();
    expect(record.publicAuthor).toBeUndefined();
    expect(record.agentAuthorName).toBeUndefined();
    expect(EngineMomentDetailRecord.parse(record)).toEqual(record);
    expect(() =>
      EngineMomentDetailRecord.parse({ ...record, linkAuthor: { ...author, userId: "ana" } }),
    ).toThrow();
  });
  it("names a sole snapshot author without making a link holder a direct writer", () => {
    const id = '"'.repeat(LIVE_UPDATE_IDENTIFIER_MAX_BYTES);
    for (const [author, field] of [
      [{ kind: "human", humanId: "owner", humanName: "Owner" }, { liveAuthorName: "Owner" }],
      [
        { kind: "link", publicPrincipalId: "public_1", label: "Anonymous" },
        { liveAuthorName: "Link holder Anonymous" },
      ],
      [{ kind: "human", humanId: id, humanName: id }, { liveAuthorName: id }],
      [{ kind: "link", publicPrincipalId: id, label: id }, { liveAuthorName: `Link holder ${id}` }],
      [{ kind: "agent", agentId: "writer", agentName: id }, { agentAuthorName: id }],
    ] as const) {
      const detail = detailWith({ before: null, after: textSide("new") });
      if (detail.protected) throw new Error("Expected a plaintext moment");
      detail.moment.authors = [author];
      const record = engineMomentDetailForIpc(
        { ...detail, moment: { ...detail.moment, metadata: { origin: "sync" } } },
        names,
      );
      expect(record).toMatchObject({ ...field, authors: [author] });
      expect(record).not.toHaveProperty("linkAuthor");
      expect(record).not.toHaveProperty("personAuthorName");
      expect(EngineMomentDetailRecord.parse(record)).toEqual(record);
    }
    const over = `${"é".repeat(LIVE_UPDATE_IDENTIFIER_MAX_BYTES / 2)}x`;
    const record = engineMomentDetailForIpc(
      detailWith({ before: null, after: textSide("new") }),
      names,
    );
    const authorPresentations = names.presentations([{ kind: "unattributed" }]);
    expect(
      EngineMomentDetailRecord.safeParse({
        ...record,
        authors: [{ kind: "human", humanId: "owner", humanName: "Owner" }],
        authorPresentations,
      }).success,
    ).toBe(true);
    for (const author of [
      { kind: "human", humanId: "owner", humanName: over },
      { kind: "human", humanId: over, humanName: "Owner" },
      { kind: "human", humanId: "owner", humanName: "" },
      { kind: "human", humanId: "owner", humanName: "Owner", onBehalfOf: "owner" },
      { kind: "link", publicPrincipalId: "public_1", label: over },
      { kind: "link", publicPrincipalId: "public_1", label: "Anonymous", grantId: "grant" },
      { kind: "agent", agentId: "writer", agentName: over },
    ]) {
      expect(
        EngineMomentDetailRecord.safeParse({ ...record, authors: [author], authorPresentations })
          .success,
        JSON.stringify(author),
      ).toBe(false);
    }
  });
  it("shows no name an agent gave with a character that hides or reorders text", () => {
    for (const agentName of ["‮avon", "No​va", "Nova⁦", "ㅤ", "Nova­"]) {
      const detail = detailWith({ before: null, after: textSide("new") });
      if (detail.protected) throw new Error("Expected a plaintext moment");
      const agent = { kind: "agent", agentId: "writer", agentName, onBehalfOf: "owner" } as const;
      detail.moment.authors = [agent];
      expect(engineMomentDetailForIpc(detail, names)).toMatchObject({ agentAuthorName: "owner" });
      detail.moment.authors = [agent, { kind: "agent", agentId: "other", onBehalfOf: "local" }];
      expect(engineMomentDetailForIpc(detail, names)).toMatchObject({
        authorLabels: ["owner", "You"],
      });
    }
  });

  it("presents a binary->text transition honestly per side", () => {
    const record = engineMomentDetailForIpc(
      detailWith({ before: binarySide(4), after: textSide("text again\n") }),
      names,
    );
    expect(record.beforeText).toBeNull();
    expect(record.beforeBinary).toEqual({ byteLength: 4, sha256: BINARY_SHA });
    expect(record.afterText).toBe("text again\n");
    expect(record.afterBinary).toBeUndefined();
    // The record-level kind mirrors the timeline row: keyed on the after
    // side, so this moment is a text moment with a binary preimage.
    expect(record.contentKind).toBeUndefined();
    expect(EngineMomentDetailRecord.parse(record)).toEqual(record);
  });
});

describe("moment bodies the engine accepted cross the bridge", () => {
  it("names the constraint, limit, unit, and observed size when a body is over", () => {
    // Over the engine's own contract, so no stored body reaches here — but a
    // reader who hits it gets the limit, not a bare Zod string complaint.
    const record = engineMomentDetailForIpc(
      detailWith({ before: null, after: textSide("x".repeat(ENGINE_TEXT_MAX_CHARS + 1)) }),
      names,
    );
    const parsed = EngineMomentDetailRecord.safeParse(record);
    expect(parsed.success).toBe(false);
    const message = parsed.success ? "" : parsed.error.issues[0]!.message;
    expect(message).toContain(String(ENGINE_TEXT_MAX_CHARS + 1));
    expect(message).toContain(String(ENGINE_TEXT_MAX_CHARS));
    expect(message).toContain("characters");
    expect(message).toContain("moment body");
  });
});

describe("versionConflictForIpc waiting version", () => {
  const sides = {
    id: "conflict_1",
    path: "notes.md",
    sourceVersionId: "main",
    targetVersionId: "main",
    metadata: { origin: "sync" },
    current: { exists: true, text: "here" },
    incoming: { exists: true, text: "there" },
    base: { exists: true, text: "before" },
  };
  const waitingVersion = {
    code: "resolve-existing-conflict" as const,
    objectId: "object_1",
    originId: "computer-d",
    originSeq: 3,
  };

  it("refuses a malformed waiting version", () => {
    const conflict = versionConflictForIpc(sides);
    for (const malformed of [
      { ...waitingVersion, code: "conflict-wait-limit" },
      { ...waitingVersion, originSeq: -1 },
      { ...waitingVersion, originId: "" },
      { ...waitingVersion, path: "notes.md" },
    ]) {
      expect(
        WorkspaceVersionConflict.safeParse({ ...conflict, waitingVersion: malformed }).success,
      ).toBe(false);
    }
  });
});

describe("version texts the engine accepted cross the bridge", () => {
  const base = {
    id: "conflict_big",
    path: "notes.md",
    sourceVersionId: "version_feature",
    targetVersionId: "main",
  };

  it("names the constraint, limit, unit, and observed size when a side is over", () => {
    // Over the engine's own contract, so no stored side reaches here — but a
    // reader who hits it gets the limit, not a bare Zod string complaint.
    const conflict = versionConflictForIpc({
      ...base,
      current: { exists: true, text: "x".repeat(ENGINE_TEXT_MAX_CHARS + 1) },
      incoming: { exists: false },
      base: { exists: false },
    });
    const parsed = WorkspaceVersionConflict.safeParse(conflict);
    expect(parsed.success).toBe(false);
    const message = parsed.success ? "" : parsed.error.issues[0]!.message;
    expect(message).toContain(String(ENGINE_TEXT_MAX_CHARS + 1));
    expect(message).toContain(String(ENGINE_TEXT_MAX_CHARS));
    expect(message).toContain("characters");
    expect(message).toContain("version text");
  });
});
