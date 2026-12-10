import { renderCliResult } from "./render";
import { renderThreadMarkdown } from "./threadMarkdown";
import { describe, expect, it } from "vitest";
import {
  CLI_PROTOCOL_VERSION,
  MAX_FILE_WRITE_FILES,
  cliRequestSchema,
  parseCliResult,
} from "./protocol";

const token = "a".repeat(64);
const argsBase = { cwd: "C:/ws", actor: "agent" as const };

it("parses Access answers through the field allowlist and refuses caller workspace selectors", () => {
  const request = {
    token,
    protocolVersion: CLI_PROTOCOL_VERSION,
    verb: "accessSharing",
    args: { ...argsBase, lane: "received" },
  };
  expect(cliRequestSchema.safeParse(request).success).toBe(true);
  expect(
    cliRequestSchema.safeParse({ ...request, args: { ...request.args, workspaceId: "other" } })
      .success,
  ).toBe(false);
  expect(
    cliRequestSchema.safeParse({ ...request, args: { ...request.args, accountId: "other" } })
      .success,
  ).toBe(false);
  const answer = parseCliResult("accessSharing", {
    ref: null,
    rows: [
      {
        kind: "share",
        shareId: "share",
        grantId: "grant",
        via: "received",
        status: "removed",
        granterUserId: null,
        granterEmail: null,
        recipientUserId: "recipient",
        recipientEmail: null,
        subjectName: null,
        sharerName: null,
        selector: null,
        access: null,
        generation: null,
        removalMessage: "The owner removed your access.",
      },
    ],
    visibility: "visible",
    freshness: "stale",
    checkedAtMs: 7,
    unknownReason: null,
    nextCursor: null,
    coverage: { kind: "received-account", complete: true, observation: "interval" },
    bearerUrl: "secret",
  });
  expect(answer).not.toHaveProperty("bearerUrl");
  expect(JSON.parse(renderCliResult("accessSharing", answer)).rows[0].removalMessage).toBe(
    "The owner removed your access.",
  );
});

it("refuses a link author on every chat write, for the CLI and MCP doors alike, and reads one back", () => {
  const writes = [
    {
      verb: "post",
      args: { ...argsBase, group: "general", attachments: [], needsDecision: false, body: "Hi" },
    },
    {
      verb: "reply",
      args: { ...argsBase, thread: "th_1", attachments: [], needsDecision: false, body: "Hi" },
    },
  ];
  for (const door of ["cli", "mcp"] as const) {
    for (const write of writes) {
      const request = { token, protocolVersion: CLI_PROTOCOL_VERSION, door, ...write };
      expect(cliRequestSchema.safeParse(request).success).toBe(true);
      expect(
        cliRequestSchema.safeParse({ ...request, args: { ...write.args, actor: "link" } }).success,
      ).toBe(false);
      expect(
        cliRequestSchema.safeParse({ ...request, args: { ...write.args, authorKind: "link" } })
          .success,
      ).toBe(false);
    }
  }
  const shown = parseCliResult("show", {
    thread: {
      id: "th_1",
      title: "Plan",
      group: { id: "ch_1", name: "General", slug: "general", kind: "group" },
      commentCount: 0,
      openDecisionCount: 0,
    },
    messages: [
      {
        id: "msg_1",
        author: { kind: "link", displayName: "Guest" },
        body: "Hi",
        createdAtMs: 0,
        attachments: [],
      },
    ],
    dispatch: { paused: null, lastRun: null },
  });
  if ("stream" in shown) throw new Error("expected a thread");
  expect(shown.messages[0]?.author.kind).toBe("link");
  expect(renderThreadMarkdown(shown)).toContain("**Guest** · link holder · ");
});

it("rejects unused agent attribution on automation switches", () => {
  const args = {
    ...argsBase,
    collectionPath: "tasks",
    automation: "stamp",
    enabled: false,
    expectedContentHash: token,
    reformat: true,
    submitId: "switch-1",
  };
  const request = { token, protocolVersion: CLI_PROTOCOL_VERSION, verb: "automationSwitch", args };
  expect(cliRequestSchema.safeParse(request).success).toBe(true);
  expect(
    cliRequestSchema.safeParse({ ...request, args: { ...args, agent: "Client" } }).success,
  ).toBe(false);
});

it("bounds fileWrite batches to 256 files", () => {
  const request = (count: number) => ({
    token,
    protocolVersion: CLI_PROTOCOL_VERSION,
    verb: "fileWrite",
    args: {
      ...argsBase,
      requestId: "batch",
      files: Array.from({ length: count }, (_, n) => ({ path: `${n}.txt`, contentBase64: "" })),
    },
  });
  expect(cliRequestSchema.safeParse(request(MAX_FILE_WRITE_FILES)).success).toBe(true);
  expect(cliRequestSchema.safeParse(request(MAX_FILE_WRITE_FILES + 1)).success).toBe(false);
});

describe("moment author results", () => {
  it("refuses a link author that claims a person", () => {
    expect(() =>
      parseCliResult(
        "moments",
        momentsResult([
          {
            kind: "link",
            grantId: "grant",
            grantGeneration: 2,
            principalId: "holder",
            userId: "user_ana",
          },
        ]),
      ),
    ).toThrow();
  });
});

function momentsResult(authors: unknown[]) {
  return {
    changes: [
      {
        id: "moment-1",
        recordedAtMs: 1,
        source: "workspace-engine",
        operation: "write",
        path: "tasks/a.md",
        versionId: "main",
        fileCount: 1,
        authors,
      },
    ],
    count: 1,
    totalAvailable: 1,
    hasMore: false,
    cursorMs: 1,
  };
}

function request(verb: string, args: Record<string, unknown>) {
  return {
    token,
    protocolVersion: CLI_PROTOCOL_VERSION,
    verb,
    args: { ...argsBase, ...args },
  };
}

describe("collection request schemas", () => {
  it("refuses out-of-bound collection args", () => {
    const cases = [
      request("collectionQuery", { collectionPath: "" }),
      request("collectionQuery", { collectionPath: "tasks", limit: 501 }),
      request("collectionQuery", {
        collectionPath: "tasks",
        sort: Array.from({ length: 9 }, (_ignored, index) => ({
          field: `f${index}`,
          direction: "asc" as const,
        })),
      }),
      request("collectionRecord", {
        collectionPath: "tasks",
        recordId: "rec_abcdefghijklmnopqrstuvwxyz",
        historyLimit: 501,
      }),
      request("collectionSetFields", { recordPath: "tasks/a.md", fields: {} }),
      request("collectionSetFields", {
        recordPath: "tasks/a.md",
        fields: Object.fromEntries(
          Array.from({ length: 65 }, (_ignored, index) => [`f${index}`, index]),
        ),
      }),
      // The engine owns the "id" key.
      request("collectionSetFields", {
        recordPath: "tasks/a.md",
        fields: { id: "rec_impostor" },
      }),
      request("collectionCreateRecord", {
        collectionPath: "tasks",
        name: "task",
        fields: { id: "rec_impostor" },
      }),
      request("collectionCreateRecord", {
        collectionPath: "tasks",
        name: "nested/name",
        fields: {},
      }),
      request("collectionCreateRecord", {
        collectionPath: "tasks",
        name: "back\\slash",
        fields: {},
      }),
    ];
    for (const candidate of cases) {
      expect(cliRequestSchema.safeParse(candidate).success, JSON.stringify(candidate.args)).toBe(
        false,
      );
    }
  });

  it("refuses caller-supplied identity on a collection write", () => {
    // Identity is derived desktop-side; the strict schema rejects any
    // author-shaped claim in the args.
    for (const claim of [
      { author: { kind: "agent", agentId: "impostor" } },
      { onBehalfOf: "someone-else" },
      { authorUserId: "user_1" },
    ]) {
      const parsed = cliRequestSchema.safeParse(
        request("collectionSetFields", {
          recordPath: "tasks/a.md",
          fields: { status: "done" },
          ...claim,
        }),
      );
      expect(parsed.success, JSON.stringify(claim)).toBe(false);
    }
  });
});

describe("collection result schemas", () => {
  it("refuses a result that does not match the verb", () => {
    expect(() => parseCliResult("collectionSetFields", { recordPath: "x" })).toThrow();
    expect(() =>
      parseCliResult("collectionCreateRecord", { ok: true, recordId: "rec_1" }),
    ).toThrow();
  });
});

describe("document request schemas", () => {
  it("refuses an agent name that could pass for an automation, and an empty find", () => {
    for (const agent of ["plugin/automation", "", " padded", "x".repeat(65)]) {
      expect(
        cliRequestSchema.safeParse(
          request("documentEdit", {
            agent,
            path: "notes/a.md",
            replacement: "x",
          }),
        ).success,
        agent,
      ).toBe(false);
    }
    expect(
      cliRequestSchema.safeParse(
        request("documentEdit", {
          path: "notes/a.md",
          find: "",
          replacement: "x",
        }),
      ).success,
    ).toBe(false);
  });

  it("bounds each side of an edit by its UTF-8 bytes, not its characters", () => {
    // Three bytes per character: 80,000 fit 256 KiB and 90,000 do not.
    const edit = (replacement: string) =>
      cliRequestSchema.safeParse(request("documentEdit", { path: "notes/a.md", replacement }))
        .success;
    expect(edit("日".repeat(80_000))).toBe(true);
    expect(edit("日".repeat(90_000))).toBe(false);
    expect(edit("a".repeat(256 * 1024))).toBe(true);
  });
});

it("validates file write authors and preserves partial batch results", () => {
  const input = {
    token: "a".repeat(64),
    protocolVersion: CLI_PROTOCOL_VERSION,
    verb: "fileWrite",
    args: {
      cwd: "/workspace",
      actor: "agent",
      agent: "Client",
      requestId: "batch",
      files: [{ path: "file.txt", contentBase64: "eA==", createOnly: true }],
    },
  };
  expect(cliRequestSchema.safeParse(input).success).toBe(true);
  expect(
    cliRequestSchema.safeParse({ ...input, args: { ...input.args, agent: "automation/spoof" } })
      .success,
  ).toBe(false);
  expect(cliRequestSchema.safeParse({ ...input, args: { ...input.args, files: [] } }).success).toBe(
    false,
  );
  const failed = {
    ok: false,
    written: ["1.txt", "2.txt"],
    path: "3.txt",
    reason: "Changed. Read again.",
    currentSha256: "a".repeat(64),
  };
  expect(parseCliResult("fileWrite", failed)).toEqual(failed);
});
