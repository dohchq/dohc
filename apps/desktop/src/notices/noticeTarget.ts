import { canvasFolder } from "@dohc/workspace-contracts/canvas";
import {
  INCOMING_WEBHOOK_PAUSED_NOTICE_PREFIX,
  isAutomationControlsTarget,
  SERVER_UPDATE_REFUSED_NOTICE_PREFIX,
} from "@dohc/workspace-contracts/relay";
import type { NoticeRow, WorkspaceActivatedMessage } from "../ipc/bridgeContract";
import type { SentNoticePlace } from "./sentNoticePlace";
// Where a Notices row opens, as plain data. The shell's openNoticeTarget is
// the one place that turns it into navigation, so it alone holds the
// workspace guard, and an agent-readable list can carry the same value.
export type NoticeTarget =
  | { to: "file"; path: string }
  // A folder in Files, such as a share mounted in shared-with-me.
  | { to: "folder"; path: string }
  // A conversation, at a message or at a run's last message when one is named.
  // `channel` is the Group or DM that holds the thread, when the opener knows it,
  // or null for a file's conversation, as a work link names it.
  | { to: "chat"; thread: string; channel?: string | null; message?: string; run?: string }
  // A Group, DM, or agent chat as a whole.
  | { to: "chat-channel"; channel: string }
  // A thread widget on a canvas of this computer's person, settled or not.
  | { to: "thread-widget"; canvas: string; link: string }
  // A Collection's views, by its folder.
  | { to: "collection"; path: string }
  // An automation's runs in the ⚡ panel, at a run this computer ran.
  | { to: "automation"; automation: string; run?: string; collectionPath?: string }
  // An automation's switch. Through a share, `sharedFile` is its automations.yaml.
  | { to: "automation-controls"; automation: string; sharedFile?: string }
  | { to: "share-changes"; proposalId: string }
  | { to: "sharing-declined"; versionId: string; objectId: string }
  | { to: "history" }
  // The timeline with one change's file open beside it.
  | { to: "history-change"; moment: string; path: string }
  | { to: "conflicts" }
  | { to: "sync-settings" }
  // Sign-in when signed out, else the server's settings.
  | { to: "server-connection" }
  | { to: "privacy-settings" }
  // Settings › Agents, with the account's personal agents. `agent` is the id
  // of the personal agent whose page opens, when the notice names one.
  | { to: "agents-settings"; agent?: string }
  // Settings › Automations, where a paused incoming webhook is resumed.
  | { to: "automations-settings" };

// A Group invitation or message request is joined on the web or the phone.
export const CHATS_INVITATION_NOTE =
  "Open this invitation in your browser or on your phone to join.";
export const CHAT_NOT_FOUND_NOTE = "dohc could not find this chat.";
export const FILE_NOT_FOUND_NOTE = "dohc could not find this file.";
export const AUTOMATION_NOT_HERE_NOTE =
  "dohc cannot find this automation's Collection on this computer.";
// Said through the shell's errors, with Try again, when a lookup fails.
export const AUTOMATION_LOOKUP_FAILED_NOTE = "dohc could not open this automation.";
export const RUN_THREAD_LOOKUP_FAILED_NOTE = "dohc could not open this run's thread.";

// A work link's message, which main found with the chat that holds it.
export function workLinkTarget(
  message: WorkspaceActivatedMessage,
): Extract<NoticeTarget, { to: "chat" }> {
  return {
    to: "chat",
    thread: message.threadId,
    channel: message.channelId,
    message: message.messageId,
  };
}

export const CHAT_LOOKUP_FAILED_NOTE = "dohc could not open this chat.";
export const WORK_LINK_LOOKUP_FAILED_NOTE = "dohc could not open this link.";

// Only a chat or an automation is looked up, so only they can fail this way.
export function targetLookupFailedNote(target: NoticeTarget): string {
  if (target.to === "chat")
    return target.run === undefined ? CHAT_LOOKUP_FAILED_NOTE : RUN_THREAD_LOOKUP_FAILED_NOTE;
  return target.to === "chat-channel" ? CHAT_LOOKUP_FAILED_NOTE : AUTOMATION_LOOKUP_FAILED_NOTE;
}

export const ACCESS_ENDED_NOTE =
  "Your access to this ended. Ask the person who shared it to share it again.";

// Notices about one automation, whose Open goes to the automation.
export const AUTOMATION_NOTICE_KINDS: ReadonlySet<string> = new Set([
  "schedule-skipped",
  "automation-failed",
  "automation-switched-off",
]);

// A switched-off automation's notice opens its switch rather than its runs.
export const opensControls = (notice: NoticeRow) =>
  notice.target !== null && isAutomationControlsTarget(notice.target);

// Main posts these when a thread linked to a canvas waits on the person. They
// stay on this computer, as the link does. The path names the canvas and the
// record its widget.
export const THREAD_WIDGET_NOTICE_PREFIX = "thread-widget-waiting:";
export const isThreadWidgetNotice = (notice: Pick<NoticeRow, "store" | "noticeId">) =>
  notice.store === "local" && notice.noticeId.startsWith(THREAD_WIDGET_NOTICE_PREFIX);

// Main posts these when the thread behind a Room's agent waits on the person.
export const AGENT_WAITING_NOTICE_PREFIX = "agent-waiting:";
// A question the home's Needs you list holds too, beside the canvas tabs.
export const isWaitingNotice = (notice: Pick<NoticeRow, "store" | "noticeId">) =>
  isThreadWidgetNotice(notice) ||
  (notice.store === "local" && notice.noticeId.startsWith(AGENT_WAITING_NOTICE_PREFIX));

// The places a sent notice can open. An agent's list carries all but a
// settings page and a thread widget.
export type SentNoticeTarget = Extract<
  NoticeTarget,
  {
    to:
      | "file"
      | "folder"
      | "chat"
      | "automation"
      | "automation-controls"
      | "automations-settings"
      | "thread-widget";
  }
>;

/**
 * What a sent notice opens in the workspace that holds it, or null when it
 * names nothing there. `controls` opens an automation's switch rather than
 * its runs. Through a share view or shared-with-me folder, the shared panel
 * finds the automation by its automations.yaml there.
 */
export function sentNoticeTarget(
  notice: NoticeRow,
  place: Extract<SentNoticePlace, { kind: "workspace" }>,
  controls: boolean,
): SentNoticeTarget | null {
  if (isThreadWidgetNotice(notice)) {
    const canvas = place.path?.split("/")[0]?.slice(canvasFolder("").length);
    const link = notice.target?.record;
    return canvas && link ? { to: "thread-widget", canvas, link } : null;
  }
  const { thread, message, run } = notice.target ?? {};
  if (
    thread !== undefined &&
    (notice.kind === "agent-run" || (place.path === null && place.mount === null))
  ) {
    return {
      to: "chat",
      thread,
      ...(message !== undefined ? { message } : run !== undefined ? { run } : {}),
    };
  }
  const automation = AUTOMATION_NOTICE_KINDS.has(notice.kind)
    ? notice.target?.automation
    : undefined;
  const shared = place.mount !== null || place.workspace.shareView !== undefined;
  const sharedFile = shared ? (place.path ?? undefined) : undefined;
  // The server paused one of this workspace's incoming webhooks. Its List may
  // be gone, and only Settings › Automations resumes it.
  if (
    !shared &&
    notice.store === "account" &&
    notice.kind === "automation-failed" &&
    notice.noticeId.startsWith(INCOMING_WEBHOOK_PAUSED_NOTICE_PREFIX)
  )
    return { to: "automations-settings" };
  if (controls && automation !== undefined && (!shared || sharedFile !== undefined)) {
    return {
      to: "automation-controls",
      automation,
      ...(sharedFile === undefined ? {} : { sharedFile }),
    };
  }
  const holdsRun =
    notice.postedHere ||
    (notice.store === "account" && notice.noticeId.startsWith(SERVER_UPDATE_REFUSED_NOTICE_PREFIX));
  if (automation !== undefined && place.mount === null && !controls) {
    return {
      to: "automation",
      automation,
      ...(holdsRun && run !== undefined ? { run } : {}),
    };
  }
  if (place.path !== null) return { to: "file", path: place.path };
  return place.mount !== null ? { to: "folder", path: `shared-with-me/${place.mount}` } : null;
}
