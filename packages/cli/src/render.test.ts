import { describe, expect, it } from "vitest";
import {
  renderCliResult,
  renderGroups,
  renderGrep,
  renderInbox,
  renderNotices,
  renderShowMarkdown,
  renderThreads,
} from "./render";
import type { CliShowThreadResult as ShowResult } from "./protocol";
import { formatMessageHandle, renderThreadMarkdown } from "./threadMarkdown";

it("prints operation link progress and the committed History receipt", () => {
  const operation = {
    ok: true as const,
    operationId: "dohc-operation:11111111-1111-4111-8111-111111111111",
    members: [],
    nextCursor: null,
  };
  expect(renderCliResult("historyOperation", { ...operation, links: { state: "updating" } })).toBe(
    "Updating links…",
  );
  expect(
    renderCliResult("historyOperation", {
      ...operation,
      links: { state: "done", documents: 3, unchecked: ["source.md"], uncheckedCount: 2 },
    }),
  ).toBe(
    "Link updates committed in History: 3 documents. Disk writes follow.\n2 linking documents not checked.\nNot checked: source.md",
  );
});

const engineering = {
  id: "ch_123",
  name: "Engineering",
  slug: "engineering",
  kind: "group" as const,
};

const showResult: ShowResult = {
  dispatch: { paused: null, lastRun: null },
  thread: {
    id: "th_8f2k1c",
    title: "Conflict handling should feel like a doc editor",
    group: engineering,
    commentCount: 1,
    openDecisionCount: 1,
  },
  messages: [
    {
      id: "msg_root",
      author: { kind: "human", displayName: "Sam Rivera" },
      body: "Right now versioning pops a merge dialog...",
      createdAtMs: Date.parse("2026-07-03T04:05:06.000Z"),
      decisionState: "open",
      attachments: [{ objectId: "obj_q3", pathHint: "q3-plan.md" }],
    },
    {
      id: "msg_reply",
      author: { kind: "agent", displayName: "Sam" },
      body: "Risk: block forks need a stable blockId.",
      createdAtMs: Date.parse("2026-07-03T05:06:07.000Z"),
      parentMessageId: "msg_root",
      attachments: [],
      runId: "rn_77xy",
    },
  ],
};

describe("markdown renderers", () => {
  it("renders thread content without live dispatch metadata", () => {
    const { thread, messages } = showResult;
    const markdown = renderThreadMarkdown({ thread, messages });
    expect(markdown).not.toContain("dispatch:");
    expect(markdown).toContain(messages[0]!.body);
    expect(markdown).toContain("needs-decision(open)");
    expect(markdown).toContain("[attach: q3-plan.md]");
  });

  it("renders a no-reply failure in show", () => {
    const dispatch: ShowResult["dispatch"] = {
      paused: null,
      lastRun: { state: "failed", failureReason: "no-reply", exitCode: 0 },
    };
    expect(renderShowMarkdown({ ...showResult, dispatch })).toContain(
      'dispatch: {"paused":null,"lastRun":{"state":"failed","failureReason":"no-reply","exitCode":0}}',
    );
  });

  it("renders the canonical thread form with every message id", () => {
    expect(renderShowMarkdown(showResult)).toMatchInlineSnapshot(`
      "# Conflict handling should feel like a doc editor
      thread: th_8f2k1c · #engineering · 1 comments · open decisions: 1
      dispatch: {"paused":null,"lastRun":null}

      **Sam Rivera** · 2026-07-03T04:05:06.000Z · msg_root · needs-decision(open)
      Right now versioning pops a merge dialog...
      [attach: q3-plan.md]

      **Sam** · 2026-07-03T05:06:07.000Z · msg_reply · replying to msg_root · run rn_77xy
      Risk: block forks need a stable blockId.
      "
    `);
  });

  it("keeps engine-backed runner context byte-identical to CLI show output", () => {
    const runnerInput: ShowResult = {
      ...showResult,
      thread: { ...showResult.thread, id: "thread-8f2k1c" },
      messages: showResult.messages.map((message) => ({
        ...message,
        id: message.id.replace(/^msg_/u, "message-"),
        ...(message.parentMessageId
          ? { parentMessageId: message.parentMessageId.replace(/^msg_/u, "message-") }
          : {}),
      })),
    };

    expect(renderThreadMarkdown(runnerInput)).toBe(renderShowMarkdown(showResult));
    expect(formatMessageHandle("message-123")).toBe("msg_123");
    expect(formatMessageHandle("msg_123")).toBe("msg_123");
  });

  it("says a message came from an automation", () => {
    const fromAutomation: ShowResult = {
      ...showResult,
      messages: [
        {
          ...showResult.messages[0]!,
          author: { kind: "automation", displayName: "Stamp the finish date" },
        },
      ],
    };
    expect(renderThreadMarkdown(fromAutomation)).toContain(
      "**Stamp the finish date** · automation · 2026-07-03T04:05:06.000Z · msg_root",
    );
  });

  it("shows an agent's work report on its message, marked as reported", () => {
    const reply = showResult.messages[1]!;
    const worked: ShowResult = {
      ...showResult,
      messages: [
        { ...reply, work: { status: "waiting", url: "https://example.com/pull/7" } },
        { ...reply, id: "msg_done", work: { status: "done" } },
      ],
    };
    const markdown = renderThreadMarkdown(worked);
    const at = new Date(reply.createdAtMs).toISOString();
    expect(markdown).toContain(
      `**Sam** · work waiting https://example.com/pull/7 (as reported) · ${at} · msg_reply`,
    );
    expect(markdown).toContain(`**Sam** · work done (as reported) · ${at} · msg_done`);
  });

  it("shows what an agent reported beside its name, and nothing when it reported nothing", () => {
    const reply = showResult.messages[1]!;
    const reported: ShowResult = {
      ...showResult,
      messages: [
        {
          ...reply,
          authorReported: { product: "Claude Code", version: "2.1", model: "Claude Opus 5.5" },
        },
        { ...reply, id: "msg_product", authorReported: { product: "Claude Code" } },
        { ...reply, id: "msg_silent" },
      ],
    };
    const markdown = renderThreadMarkdown(reported);
    const at = new Date(reply.createdAtMs).toISOString();
    expect(markdown).toContain(
      `**Sam** · Claude Code 2.1, Claude Opus 5.5 (as reported) · ${at} · msg_reply`,
    );
    expect(markdown).toContain(`**Sam** · Claude Code (as reported) · ${at} · msg_product`);
    expect(markdown).toContain(`**Sam** · ${at} · msg_silent`);
  });

  it("renders a redacted attachment with an opaque label", () => {
    const redacted: ShowResult = {
      ...showResult,
      messages: [
        {
          ...showResult.messages[0]!,
          attachments: [{}],
        },
      ],
    };

    expect(renderThreadMarkdown(redacted)).toContain("[attach: attachment]");
  });

  it("preserves the canonical no-open-decisions label", () => {
    expect(
      renderShowMarkdown({
        ...showResult,
        thread: { ...showResult.thread, openDecisionCount: 0 },
      }),
    ).toContain("open decisions: none");
  });

  it("uses my-agent for the agent group and keeps every group id", () => {
    expect(
      renderGroups({
        groups: [
          { ...engineering, channelWireId: "wire" },
          {
            id: "ch_agent",
            name: "my-agent",
            slug: "my-agent",
            kind: "agent",
            channelWireId: null,
          },
        ],
      }),
    ).toMatchInlineSnapshot(`
      "Engineering · #engineering · group · ch_123
      my-agent · #my-agent · agent · ch_agent"
    `);
  });

  it("marks unread threads", () => {
    expect(
      renderThreads({
        group: engineering,
        threads: [
          {
            id: "th_unread",
            title: "Review this",
            commentCount: 2,
            openDecisionCount: 0,
            unread: true,
            updatedAtMs: 1,
          },
        ],
      }),
    ).toContain("[unread] · th_unread");
  });

  it("labels agent authors in inbox mentions without relabeling humans", () => {
    const common = {
      group: engineering,
      threadId: "th_8f2k1c",
      createdAtMs: Date.parse("2026-07-03T05:06:07.000Z"),
    };
    expect(
      renderInbox({
        threads: [],
        mentions: [
          {
            ...common,
            messageId: "msg_agent",
            author: { kind: "agent", displayName: "Sam" },
            text: "Agent update",
          },
          {
            ...common,
            messageId: "msg_human",
            author: { kind: "human", displayName: "Sam Rivera" },
            text: "Human update",
          },
        ],
      }),
    ).toBe(
      "@mention · #engineering · th_8f2k1c · msg_agent · Sam · 2026-07-03  Agent update\n" +
        "@mention · #engineering · th_8f2k1c · msg_human · Sam Rivera · 2026-07-03  Human update",
    );
  });

  it("renders ripgrep-shaped matches, context messages, and thread-only output", () => {
    const result = {
      matches: [
        {
          group: engineering,
          threadId: "th_8f2k1c",
          messageId: "msg_reply",
          author: { kind: "agent" as const, displayName: "Sam" },
          createdAtMs: Date.parse("2026-07-03T05:06:07.000Z"),
          text: "  stable\n blockId  ",
          contextBefore: [
            {
              messageId: "msg_root",
              author: { kind: "human" as const, displayName: "Sam Rivera" },
              createdAtMs: Date.parse("2026-07-03T04:05:06.000Z"),
              text: "Earlier context",
            },
          ],
          contextAfter: [],
        },
      ],
    };
    expect(renderGrep(result, { filesWithMatches: false, context: 1 })).toMatchInlineSnapshot(`
      "#engineering th_8f2k1c msg_root Sam Rivera 2026-07-03  - Earlier context
      #engineering th_8f2k1c msg_reply Sam 2026-07-03  stable blockId"
    `);
    expect(renderGrep(result, { filesWithMatches: true, context: 1 })).toBe("th_8f2k1c");
    expect(
      renderGrep(
        { threadIds: ["th_8f2k1c", "th_other"] },
        {
          filesWithMatches: true,
          context: 0,
        },
      ),
    ).toBe("th_8f2k1c\nth_other");
  });

  it("renders a group's stream with each post's replies, the read mark, and the older page", () => {
    const sam = { kind: "human" as const, displayName: "Sam" };
    const scout = { kind: "agent" as const, displayName: "Scout" };
    const markdown = renderShowMarkdown({
      stream: {
        group: engineering,
        items: [
          {
            position: { createdAtMs: 1_000, lane: "posts", id: "th_1" },
            threadId: "th_1",
            message: {
              id: "msg_1",
              author: sam,
              body: "Plan the trip",
              createdAtMs: 1_000,
              attachments: [],
              decisionState: "resolved",
              decisionOptions: ["Train", "Bus"],
              decisionOptionDetails: ["Arrives by noon", null],
              decisionChosenOption: "Train",
            },
            post: {
              replyCount: 2,
              repliers: [{ author: scout, lastReplyAtMs: 3_000 }],
              lastReplyAtMs: 3_000,
              latestAgentReply: {
                id: "msg_3",
                author: scout,
                createdAtMs: 3_000,
                bodyExcerpt: "Booked the train.",
              },
              openDecisionCount: 1,
            },
          },
          {
            position: { createdAtMs: 4_000, lane: "chat", id: "msg_4" },
            threadId: "th_chat",
            message: {
              id: "msg_4",
              author: sam,
              body: "Who is driving?",
              createdAtMs: 4_000,
              attachments: [],
              decisionState: "open",
              decisionOptions: ["Sam", "Ada"],
              agentRequests: [{ agentId: "default", state: "failed", failureReason: "no-reply" }],
            },
          },
        ],
        nextBefore: { createdAtMs: 1_000, lane: "posts", id: "th_1" },
        readPosition: { createdAtMs: 1_000, lane: "posts", id: "th_1" },
      },
    });
    expect(markdown).toBe(
      [
        "# #engineering",
        "older: --before 1000:posts:th_1",
        "",
        "**Sam** · 1970-01-01T00:00:01.000Z · th_1 · needs-decision(resolved) · 2 replies · from Scout · last reply 1970-01-01T00:00:03.000Z · open decisions: 1",
        "Plan the trip",
        "- [x] Train — Arrives by noon",
        "- [ ] Bus",
        "> **Scout** · 1970-01-01T00:00:03.000Z · msg_3: Booked the train.",
        "",
        "--- read up to here ---",
        "",
        "**Sam** · 1970-01-01T00:00:04.000Z · msg_4 · agent default failed (no-reply) · needs-decision(open)",
        "Who is driving?",
        "- [ ] Sam",
        "- [ ] Ada",
        "",
      ].join("\n"),
    );
  });
});

describe("renderNotices", () => {
  it("prints each row with its text and where it opens, or why it has nowhere to go", () => {
    expect(
      renderNotices({
        notices: [
          {
            id: "a",
            kind: "agent-run",
            title: "Nova replied",
            body: "Done",
            sender: { kind: "agent", label: "Nova" },
            createdAtMs: Date.UTC(2026, 10, 6),
            read: false,
            opens: { to: "chat", thread: "th_1", message: "msg_2" },
          },
          {
            id: "b",
            kind: "mention",
            title: "Bea mentioned you",
            body: "",
            sender: null,
            createdAtMs: Date.UTC(2026, 10, 5),
            read: true,
            opens: { to: "file", path: "plans/day-1.md" },
          },
          {
            id: "c",
            kind: "mention",
            title: "Shared plan",
            body: "",
            sender: null,
            createdAtMs: Date.UTC(2026, 10, 4),
            read: true,
            opens: null,
            note: "Your access to this ended.",
          },
        ],
      }),
    ).toBe(
      [
        "[unread] · 2026-11-06 · Nova · Nova replied",
        "  Done",
        "  opens: msg_2",
        "[read] · 2026-11-05 · Bea mentioned you",
        "  opens: plans/day-1.md",
        "[read] · 2026-11-04 · Shared plan",
        "  Your access to this ended.",
      ].join("\n"),
    );
  });
});

it("counts converted notes in the right number and says how to send what could not be sent", () => {
  const run = { ok: true as const, skipped: [], doesNotFit: [], failed: [] };
  expect(renderCliResult("notesConvert", { ...run, converted: 1, unchanged: 1, sent: false })).toBe(
    "Converted 1 note. 1 was already converted.\ndohc could not send them to the server yet. Run it again to send them.",
  );
  expect(renderCliResult("notesConvert", { ...run, converted: 2, unchanged: 0, sent: true })).toBe(
    "Converted 2 notes. 0 were already converted.",
  );
});

it("fails with what a run converted when it stopped partway", () => {
  const run = { ok: true as const, skipped: [], doesNotFit: [], failed: [], unchanged: 0 };
  expect(() =>
    renderCliResult("notesConvert", {
      ...run,
      converted: 10,
      sent: false,
      stopped: "dohc could not reach your server.",
    }),
  ).toThrow(
    "dohc could not reach your server. dohc converted 10 notes before it stopped. Run it again to finish.",
  );
});

it("renders workspace status for live synced, not-running, and shared views", () => {
  expect(
    renderCliResult("workspaceStatus", {
      ok: true,
      workspaceId: "ws-1",
      role: "owner",
      synced: true,
      scope: "cloud",
      serverUrl: "https://sync.example",
      sync: {
        state: "synced",
        pendingChangeCount: 0,
        lastSyncedAtMs: Date.UTC(2026, 10, 6, 12, 0, 0),
        conflictCount: 0,
        caughtUp: true,
      },
    }),
  ).toBe(
    [
      "ws-1 · owner · cloud · https://sync.example",
      "sync: synced · caught up · 0 pending changes · last synced 2026-11-06T12:00:00.000Z",
    ].join("\n"),
  );

  expect(
    renderCliResult("workspaceStatus", {
      ok: true,
      workspaceId: "ws-1",
      role: "owner",
      synced: true,
      scope: "cloud",
      sync: {
        state: "not-running",
        pendingChangeCount: 0,
        lastSyncedAtMs: null,
        conflictCount: 0,
        caughtUp: false,
      },
      collectionsWaiting: true,
    }),
  ).toBe(
    [
      "ws-1 · owner · cloud",
      "sync: not-running · not caught up · 0 pending changes · not yet synced in this session",
      "collections waiting for sync",
    ].join("\n"),
  );

  expect(
    renderCliResult("workspaceStatus", {
      ok: true,
      workspaceId: "ws-2",
      role: "shared-view",
      synced: false,
      scope: "local",
      heldFiles: {
        count: 1,
        files: [{ path: "notes.md", reason: "local-collision" }],
        message: "Move notes.md first.",
      },
    }),
  ).toBe(["ws-2 · shared-view · local", "held files (1): Move notes.md first."].join("\n"));
});
