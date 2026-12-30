import { renderCliResult } from "./render";
import { renderThreadMarkdown } from "./threadMarkdown";
import { describe, expect, it } from "vitest";
import { CLI_PROTOCOL_VERSION, cliRequestSchema, parseCliResult } from "./protocol";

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
  expect(renderThreadMarkdown(shown)).not.toContain("only its owner");
  const mine = { ...shown, thread: { ...shown.thread, ownerOnly: true as const } };
  expect(renderThreadMarkdown(parseCliResult("show", mine) as typeof mine)).toContain(
    " · only its owner can read it",
  );
});

it("counts only visible direct replies to the original answer in a rendered thread", () => {
  const message = (id: string, parentMessageId?: string) => ({
    id,
    parentMessageId,
    author: { kind: "human" as const, displayName: "Sam" },
    body: "B",
    createdAtMs: 0,
    attachments: [],
  });
  const messages = [
    { ...message("msg_q"), resolvedByMessageId: "msg_a" },
    message("msg_a"),
    message("msg_other", "msg_q"),
  ];
  const render = () =>
    renderThreadMarkdown({
      thread: {
        id: "th_1",
        title: "Plans",
        group: { id: "ch_1", name: "General", slug: "general", kind: "group" },
        commentCount: messages.length - 1,
        openDecisionCount: 0,
      },
      messages,
    });
  expect(render()).not.toContain("direct repl");
  messages.push(message("msg_first", "msg_a"), message("msg_nested", "msg_first"));
  expect(render()).toContain("answer in msg_a · 1 direct reply to answer shown");
  messages.push(message("msg_second", "msg_a"));
  expect(render()).toContain("answer in msg_a · 2 direct replies to answer shown");
});

function request(verb: string, args: Record<string, unknown>) {
  return {
    token,
    protocolVersion: CLI_PROTOCOL_VERSION,
    verb,
    args: { ...argsBase, ...args },
  };
}

describe("collection request schemas", () => {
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

describe("document request schemas", () => {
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
