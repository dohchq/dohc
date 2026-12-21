import { expect, it } from "vitest";
import type { NoticeRow, WorkspaceSummary } from "../ipc/bridgeContract";
import { agentNotices } from "./agentNotices";
import { sentNoticeTarget } from "./noticeTarget";

const HOME: WorkspaceSummary = {
  workspaceId: "home",
  rootPath: "/home/ana/home",
  kind: "personal",
  mode: "local-first",
};

// An older CLI or MCP server reads `opens` strictly, so a Notice that opens a
// settings page says where in its body and opens nothing there.
it("gives an agent no place to open for a paused incoming webhook", () => {
  const paused: NoticeRow = {
    store: "account",
    noticeId: "incoming-webhook-paused:delivery-1",
    kind: "automation-failed",
    workspaceId: HOME.workspaceId,
    recipientShareId: null,
    senderKind: "person",
    senderLabel: "dohc server",
    title: 'Incoming webhook "Leads form" paused',
    body: "Resume the webhook in Settings > Automations.",
    target: { path: "Leads" },
    createdAtMs: 1_000,
    readAtMs: null,
    postedHere: false,
  };
  expect(agentNotices([paused], [HOME], HOME.workspaceId)).toEqual([
    expect.objectContaining({ id: paused.noticeId, opens: null }),
  ]);
  expect(
    agentNotices(
      [{ ...paused, noticeId: "incoming-webhook-failed:delivery-2" }],
      [HOME],
      HOME.workspaceId,
    ),
  ).toEqual([expect.objectContaining({ opens: { to: "file", path: "Leads" } })]);
});

// Only the owner's own workspace resumes its webhooks, so through a share the
// Notice still opens its file there.
it("opens a paused incoming webhook's file through a shared-with-me folder", () => {
  const paused = {
    store: "account",
    noticeId: "incoming-webhook-paused:delivery-1",
    kind: "automation-failed",
    workspaceId: null,
    recipientShareId: "share-1",
    senderKind: null,
    senderLabel: null,
    title: "Paused",
    body: "",
    target: { path: "Leads" },
    createdAtMs: 1_000,
    readAtMs: null,
    postedHere: false,
  } satisfies NoticeRow;
  expect(
    sentNoticeTarget(
      paused,
      { kind: "workspace", workspace: HOME, path: "shared-with-me/Ana/Leads", mount: "Ana" },
      false,
    ),
  ).toEqual({ to: "file", path: "shared-with-me/Ana/Leads" });
});
