import { describe, expect, it } from "vitest";
import { engineMomentDetailForIpc, type EngineMomentAuthorNames } from "./engineHistoryIpc";
import { EngineMomentDetailRecord, ENGINE_TEXT_MAX_CHARS } from "./bridgeContract";
import type { VersionedTextMoment } from "@dohc/workspace-contracts/engine";
import type { WorkspaceEngineMomentDetail } from "../workspaces/workspaceEngineCapture";

const names: EngineMomentAuthorNames = {
  agent: (author) => (author.onBehalfOf === "local" ? "You" : author.onBehalfOf),
  person: (author) => (author.humanId === "local" ? "Ice" : undefined),
  automation: (automationId) =>
    automationId.startsWith("collection:")
      ? { name: `Named ${automationId}`, collection: "Tasks" }
      : null,
  automationPerson: (userId) => (userId === "owner" ? null : `${userId}@example.com`),
  named: (author) => `${author.userId}@example.com (Edit)`,
  presentations: (authors) =>
    authors.map((author, index) => ({ group: `${author.kind}-${index}`, hue: null, self: false })),
};

const TEXT_SHA = "a".repeat(64);

function textSide(text: string) {
  return {
    path: "data.md",
    contentKind: "text" as const,
    sha256: TEXT_SHA,
    byteLength: Buffer.byteLength(text, "utf8"),
    text,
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
});

describe("automation authors", () => {
  const finish = { kind: "automation", automationId: "collection:tasks#finish", depth: 1 } as const;
  const record = (authors: VersionedTextMoment["authors"]) => {
    const detail = detailWith({ before: null, after: textSide("new") });
    if (detail.protected) throw new Error("Expected a plaintext moment");
    detail.moment.authors = authors;
    return EngineMomentDetailRecord.parse(engineMomentDetailForIpc(detail, names));
  };
  const named = { name: "Named collection:tasks#finish", collection: "Tasks" };

  it("names who pressed a Button, but not the owner or an automation that ran for nobody", () => {
    expect(record([{ ...finish, onBehalfOf: "maya" }]).automationAuthor).toEqual({
      ...named,
      person: "maya@example.com",
    });
    expect(record([{ ...finish, onBehalfOf: "owner" }]).automationAuthor).toEqual(named);
    expect(record([finish]).automationAuthor).toEqual(named);
  });

  it("names them when the change has several authors", () => {
    expect(
      record([
        { ...finish, onBehalfOf: "maya" },
        { kind: "human", humanId: "local" },
      ]).authorLabels,
    ).toEqual(["Named collection:tasks#finish in Tasks for maya@example.com", "Ice"]);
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
