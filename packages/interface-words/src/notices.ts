// Words both apps show for Notices, toasts and sync status. Change them here, never in a copy.
// Strings with names or counts are functions, so no app builds a sentence from pieces.

export const noticesWords = {
  heading: "Notices",
  markAllRead: "Mark all read",
  allClear: "All clear",
  noOtherNotices: "No other notices.",
  unread: "Unread",
  tryAgain: "Try again",
  open: "Open",
  openNote: "Open note",
  dismissNotice: "Dismiss notice",
  copyErrorDetails: "Copy error details",
  copyNoticeDetails: "Copy notice details",
  dismissWorkspaceError: "Dismiss workspace error",
  dismissWorkspaceNotice: "Dismiss workspace notice",
  fromSender: { person: "From a person", agent: "From an agent", automation: "From an automation" },

  // The phone's.
  markRead: "Mark read",
  markUnread: "Mark unread",
  /** Marks a Notice from the server done: it leaves the list, everywhere the account reads it. */
  done: "Done",
  /** The toast after Done, which holds its only Undo. */
  markedDone: "Marked done",
  /** A Notice whose target the phone can't open. */
  openOnComputer: "Open on your computer",
  readFailed: "dohc could not read your notices.",
  marksFailed: "dohc could not save your changes to notices.",
  /** In a mention's row when the read that would offer Reply failed. The row keeps Open, with Try again. */
  targetReadFailed: "dohc could not read this message.",
  /** The open questions the account's agents asked, answered one after another. */
  needsYou: "Needs you",
  linkedWork: "Linked work",
  numberedLink: (number: number) => `Link ${number}`,
  /** `more`: the server has, or may have, more than it lists. */
  questionsNeedYou: (count: number, more: boolean) =>
    more
      ? `${count} or more questions need you`
      : count === 1
        ? "1 question needs you"
        : `${count} questions need you`,
  /** Keeps the question, and any answer begun, for later. */
  skip: "Skip",
  skippedQuestions: (count: number) =>
    count === 1 ? "You skipped 1 question." : `You skipped ${count} questions.`,
  showSkipped: "Show skipped",
  answerDrafts: (count: number) =>
    count === 1 ? "1 answer draft on this phone" : `${count} answer drafts on this phone`,
  draftsUnavailable: "dohc could not read your answer drafts.",
  draftNotSaved: "dohc could not save your draft changes. Keep dohc open while it tries again.",
  draftRecovery: "You can’t send these drafts here. You can copy your text or discard a draft.",
  draftDamaged: "dohc could not read this draft. It’s still on this phone.",
  draftChoice: "You selected a poll option.",
  draftEmpty: "You started a custom answer.",
  discardDraft: "Discard draft",
  discardDraftTitle: "Discard this answer draft?",
  discardDraftMessage: "This permanently deletes the draft from this phone. Nothing will be sent.",
  questionReadFailed: "dohc could not read this question.",
  answerNotSent: "Your answer wasn’t sent:",
  /** Sending it failed, and the question ended all the same. */
  answerMaybeNotSent: "Your answer may not have been sent:",
  questionsReadFailed: "dohc could not check for open questions.",
  moreQuestions: "There may be more questions than dohc can list. Check your chats.",
} as const;

/**
 * The phone's reports when its own storage fails for Notices, each with Try again unless it says otherwise. `unkept`:
 * a Done or Read isn't saved, so it neither shows nor sends yet, and a close loses it. `unrecorded`: the server
 * answered a change, taking or refusing it, but the phone couldn't record that, so a close may send it again. Its words
 * hold for both answers. `unsaved`: only the phone's copy of the
 * list. `unread`: the phone couldn't read the changes it kept, so none sends yet. `held`: a Sign out that hasn't
 * finished holds this phone's storage, so Done and Read do nothing; it has no Try again.
 */
export const noticeStorageWords = {
  unkept: {
    title: "dohc could not save your changes to notices on this phone.",
    body: "They show and send once saved. Keep dohc open while it tries again.",
  },
  unrecorded: {
    title: "dohc could not finish saving your notices on this phone.",
    body: "The server answered your last changes. If dohc closes before this saves, it may send them again.",
  },
  unsaved: {
    title: "dohc could not save your notices on this phone.",
    body: "The server still has them, and dohc reads them again when it opens.",
  },
  unread: {
    title: "dohc could not read the changes to notices saved on this phone.",
    body: "None of your changes send until it can. Keep dohc open while it tries again.",
  },
  held: {
    title: "dohc could not change this notice.",
    body: "Sign out hasn't finished on this phone. Sign out again in Settings.",
  },
} as const;

/** A live note the server keeps but has not yet added to its History. History catches up on its own. */
export const historyHeldWords = {
  title: "History is behind on a note in this workspace",
  body: "Your edits are kept. History catches up on its own.",
  row: "History behind",
} as const;

export const syncStatusWords = {
  serverUnreachable: "Server unreachable",
  syncFailed: "Sync failed",
  updateToSync: "Update dohc to sync",
  serverNeedsUpdate: "Server needs an update",
} as const;

// The first sentence of each body is the desktop's; the phone adds what still works on a phone.
export const syncProblemSentence = {
  serverUnreachable: "dohc could not reach the server.",
  syncFailed: "dohc could not sync this workspace.",
  updateToSync: "This server needs a newer version of dohc. Update dohc to sync again.",
  serverNeedsUpdate:
    "This server runs an older version of dohc. Ask the person who runs it to update it.",
} as const;

/** The phone's band body for a workspace that can't sync. */
export const phoneSyncBody: Record<keyof typeof syncProblemSentence, string> = {
  serverUnreachable: `${syncProblemSentence.serverUnreachable} Messages wait on this phone and send when it answers. Pages are read-only until then.`,
  syncFailed: `${syncProblemSentence.syncFailed} Messages wait on this phone and send when sync works again. Pages are read-only until then.`,
  updateToSync: `${syncProblemSentence.updateToSync} Messages wait on this phone until then.`,
  serverNeedsUpdate: `${syncProblemSentence.serverNeedsUpdate} Messages wait on this phone until then.`,
};

/**
 * The phone's: what a chat's row and a canvas's Room card say of the agents in it. Working is said only of an agent the
 * server says runs now.
 */
export const agentStateWords = {
  /** After the agent's name, which is cut short before this is. */
  isWorking: "is working",
  /** For a moment, after its name, as a job the person watched finishes with the agent's reply. */
  isDone: "is done",
  /** The same on the agent's own chat. */
  doneHere: "Done",
  manyWorking: (count: number) => `${count} agents working`,
  /** On an agent's own chat, whose name is already there. */
  workingHere: "Working",
  needsYou: "Needs you",
} as const;

/** A wake's agent: its current name, or "An agent" when no computer declares it now. Never an older name. */
const wakeAgent = (name: string | null) => name ?? "An agent";

// A client's claims always carry this mark because dohc can't verify them.
export const AS_REPORTED = "(as reported)";

/** What the agent's client reported about itself. */
export interface ReportedAgent {
  readonly product?: string;
  readonly version?: string;
  readonly model?: string;
}

export const agentCardWords = {
  unnamed: "Agent",
  connected: "Connected agent",
  ownerUnavailable: "Owner name unavailable",
  ownedBy: (owner: string) => `Owned by ${owner}`,
} as const;

// The product and its version as the client named them: `Claude Code 2.1`.
export function reportedProduct(reported: ReportedAgent | undefined): string | undefined {
  if (!reported?.product) return undefined;
  return reported.version ? `${reported.product} ${reported.version}` : reported.product;
}

/** The reported details before the app adds the mark. */
export function reportedClaim(reported: ReportedAgent | undefined): string | undefined {
  return [reportedProduct(reported), reported?.model].filter(Boolean).join(" · ") || undefined;
}

/** The common reactions offered on both platforms. */
export const DEFAULT_REACTION_EMOJIS = ["👍", "❤️", "🎉", "🙌", "😄", "👀", "✅", "🚀"] as const;

/** The option remains the poll result. Keep the person's qualification in the same reply. */
export function choiceReplyBody(option: string, note?: string): string {
  const text = note?.trim();
  return text ? `${option}\n\n${text}` : option;
}

const storageFull =
  "There isn’t enough server storage. Ask whoever runs your server to raise the limit. This phone keeps your messages and tries again automatically.";

export const chatWords = {
  /** A message written while the server can't be reached, queued on this device. */
  waitingToSend: "Waiting to send",
  /** The button over the composer while the reader is scrolled up from the newest message. */
  jumpToLatest: "Jump to latest",
  /** That button's own word on the desktop. */
  latest: "Latest",
  /** The line above the first message the reader hadn't read when the conversation opened. */
  newMessages: "New",
  /** The pill over a chat while its New line sits above the screen. */
  unreadPill: (count: number) => `${count} new`,
  /** That pill's accessible name. */
  jumpToUnread: (count: number) => `Jump to ${count} new ${count === 1 ? "message" : "messages"}`,

  // The phone's composer and the messages waiting on the phone.
  send: "Send",
  /** The send button's accessible name. */
  sendMessage: "Send message",
  newPost: "New post",
  post: "Post",
  postsLane: "Posts",
  chatLane: "Chat",
  title: "Title",
  /** The composer's placeholder, and the name of its field. */
  messageTo: (name: string) => `Message ${name}`,
  room: "Room",
  roomTitle: (group: string) => `Room · ${group}`,
  roomPrompt: "Type @ to ask an agent in this Group.",
  roomAudience: "Everyone in this Group can read your message.",
  roomNoAgents: "No computer agents listed. Type @ to check again.",
  roomComputerAgent: "Computer agent",
  roomPersonalAgent: "Personal agent",
  /** The @name menu above the composer when nobody the chat knows matches what follows the @. */
  noMentionMatch: "No matching people or agents",
  /** A row of that menu, for VoiceOver: the name, then what they are. */
  mentionPerson: (name: string) => `${name}, person`,
  mentionAgent: (name: string) => `${name}, agent`,
  /** A message's author while only this phone has it. */
  you: "You",
  /** A message on its way: a request may have reached the server. */
  sending: "Sending",
  answersSending: (count: number) =>
    count === 1 ? "1 answer is still sending." : `${count} answers are still sending.`,
  /** The server has answered "pending" for a long time. It may still be saved. */
  stillSending: "Still sending",
  /**
   * Why the phone's messages to a workspace wait, above its composer and in Messages on this phone. The phone keeps
   * asking, except after `not-found`, until Try again or a read of the workspace answers.
   */
  waitingReason: (
    pause: "offline" | "busy" | "not-found" | "failing" | "quota",
    server: string,
  ): string =>
    ({
      quota: storageFull,
      offline: `dohc could not reach ${server}. Messages wait on this phone and send when it answers.`,
      busy: `${server} is busy. Messages wait on this phone and send when it answers.`,
      "not-found": `${server} could not find this workspace for your account. Messages wait on this phone.`,
      failing: `dohc could not send to ${server}. Messages wait on this phone, and dohc keeps trying.`,
    })[pause],
  unsentInChat: "message not sent",
  storageFull,
  /** Kept on the phone, withheld: nothing sends it until Send, unless `notSentMaySendOnReopen` says otherwise. */
  notSent: "This message has not been sent.",
  /** The title of the alert about a reply typed in an alert that wasn't sent. A tap shows the reply. */
  replyNotSent: "Not sent",
  /** Over the reply's words, once a tap on that alert shows them and the phone can't save them as a draft. */
  replyNotKept: "dohc could not save your unsent reply on this phone.",
  /** As above, when the phone can't tell: it was being kept for sending as the app ended. */
  replyMaybeSent: "May not have been sent",
  /** As above, for a reply the phone keeps and the server may already have. dohc asks again when it opens. */
  replyWaiting: "Still sending. Open dohc to finish.",
  /** The alert, without the reply, when the server ended the session while one was being sent. */
  replyEnded: "dohc was signed out",
  replyEndedBody: "Your last reply may not have been sent. Sign in and check the chat.",
  /** Withheld, but the phone's storage may still hold it ready to send, as after a failed commit or Discard. */
  notSentMaySendOnReopen:
    "This message has not been sent. It may send if you close dohc and open it again.",
  /** Enqueue failed and nothing was kept: the text stays in the composer. */
  notKept: "dohc could not keep this message on your phone.",
  unlockToSend: "Unlock this phone to send messages",
  /** The read of which messages a chat takes failed, so the composer can't show. */
  lanesFailed: "dohc could not read what you can send in this chat.",
  outboxUnreadable: "dohc could not read messages waiting on this phone.",
  /** kept.db is damaged. Nothing replaces it until the person deletes it, in Messages on this phone. */
  outboxDamaged: "The file that keeps messages waiting on this phone is damaged.",
  /** Above the composer, which can't delete it, so it names where the person can. */
  outboxDamagedHere:
    "The file that keeps messages waiting on this phone is damaged. Delete it in Settings, under Messages on this phone.",
  /** Above the composer after a Sign out whose delete failed; Settings has its Try again. */
  signOutDeleteFailedHere:
    "dohc could not delete the messages waiting on this phone. Try again in Settings.",
  deleteDamagedTitle: "Delete messages waiting on this phone?",
  deleteDamagedBody:
    "Messages, notes and photos for Incoming that haven't been sent will be lost for every account on this phone, and so will unsaved changes to sketches and pages and unconfirmed changes to Collections. Messages the server has stay in their chats.",
  /** After that, on an iPhone that keeps shares from other apps. */
  deleteDamagedShares:
    "Items shared to dohc that haven't been added will be lost too, for every account on this phone.",
  deleteDamagedConfirm: "Delete messages",
  /** The damaged file's delete failed: it stays, still damaged, with Try again. */
  deleteDamagedFailed: "dohc could not delete the damaged file.",
  /** A record in the outbox that can't be read: nothing of its text, chat or workspace is known. */
  unreadableMessage: "dohc could not read this message.",
  copyMessage: "Copy message",
  copyText: "Copy text",
  /** Copies a fenced code block's source in chat. */
  copyCode: "Copy code",
  discard: "Discard",
  discardTitle: "Discard this message?",
  /** Discard deletes the phone's copy only. The server may already have it. */
  maySend: "It may already have been sent.",
  mayStillSend: "It may still send.",
  stoppedMaySend: "dohc stopped sending this message. It may already have been sent.",
  stoppedMaySendOnReopen:
    "dohc stopped sending this message. It may already have been sent, or send if you close dohc and open it again.",
  discardFailed: "dohc could not discard this message.",
  discardRepliesFirst: "Discard the replies to this message first.",
  /** Discard made neither the withheld record nor its delete durable. */
  discardNotKept:
    "dohc could not discard this message. It may send if you close dohc and open it again.",
  /** Settings' link to every message waiting on this phone, and that screen's title. */
  messagesOnPhone: "Messages on this phone",
  noMessagesOnPhone: "No messages are waiting on this phone.",
  /** A refused write's reason, as the relay names it, in plain words. */
  refused: (reason: string): string => {
    switch (reason) {
      case "The message it replies to wasn't sent":
        return "This message wasn't sent, because the message it replies to wasn't sent.";
      case "This workspace changed on your server":
        return "This message wasn't sent, because this workspace changed on your server.";
      case "This file changed or was replaced":
        return "This comment wasn't sent, because the file changed or was replaced.";
      case "too old":
        return "This message wasn't sent, because it waited too long.";
      // The reply may still have published: only the question's answer was lost.
      case "already answered":
        return "Another answer was chosen.";
      default:
        return "dohc could not send this message.";
    }
  },
  /** The chat a message was for is gone, or this account can't reach it. */
  missing: "This message wasn't sent, because dohc could not find its chat.",

  /** What a deleted message shows in place of its body, under its author and time. */
  messageDeleted: "Message deleted",
  /** A work link in a message, while the server says what it names. */
  workLink: "Link",
  /** A work link to something this account can't open: missing, deleted, or not shared with them. */
  workLinkUnavailable: "Unavailable",
  currentPage: "Current server copy",
  emptyPage: "This page is empty.",
  workLinkThread: "Thread",
  workLinkChat: "Chat",
  workLinkCollection: "Collection",

  // Replies and reactions.
  /** A message's reply control, and a thread composer's placeholder. */
  reply: "Reply",
  /** The message a reply answers, above the composer, and the field's name while it's chosen. */
  replyTo: (name: string) => `Reply to ${name}`,
  cancelReply: "Cancel reply",
  /** Enqueue refused a reply because the outbox message it answers was refused or is gone. */
  replyParentGone: "dohc could not send this reply, because the message it replies to wasn't sent.",
  addReaction: "Add reaction",
  /** Opens the list of who reacted to a message, and labels its VoiceOver action on a reaction chip. */
  whoReacted: "Who reacted",
  /** A reaction's button: a tap on one that's yours removes it. */
  reaction: (emoji: string, count: number, mine: boolean) =>
    `${mine ? `Remove ${emoji} reaction` : emoji}, ${count} ${count === 1 ? "reaction" : "reactions"}`,
  /** A reaction kept on the phone, withheld: nothing sends it until Send, unless the next word says otherwise. */
  reactionNotSent: (emoji: string) => `Your ${emoji} reaction has not been sent.`,
  /** Withheld, but the commit that would have made it sendable failed and may still stand. */
  reactionNotSentMaySendOnReopen: (emoji: string) =>
    `Your ${emoji} reaction has not been sent. It may send if you close dohc and open it again.`,
  /** A reaction whose request failed, or that waits behind one that did. It's asked again. */
  reactionWaitingToSend: (emoji: string) => `Your ${emoji} reaction is waiting to send.`,
  /** The server has answered "pending" for a reaction for a long time. It may still be saved. */
  reactionStillSending: (emoji: string) => `Your ${emoji} reaction is still sending.`,
  /** The server refused a reaction, or can't find its message. */
  reactionRefused: (emoji: string) => `dohc could not change your ${emoji} reaction.`,
  /** The server saved a reaction, but a read since shows otherwise, as when another device changed it. */
  reactionUnconfirmed: (emoji: string, state: "added" | "removed") =>
    state === "added"
      ? `Your ${emoji} reaction was saved, but your server no longer shows it.`
      : `Your ${emoji} reaction was removed, but your server shows it again.`,
  /** Enqueue failed and nothing was kept. */
  reactionNotKept: "dohc could not keep this reaction on your phone.",
  discardReactionTitle: "Discard this reaction?",

  // A message's question or poll (apps/desktop/src/renderer/workbench/ChatPosts.tsx DecisionStatus).
  unanswered: "Unanswered",
  answered: "Answered",
  /** Starts a reply that answers a question without choices. */
  answer: "Answer",
  /** A poll's extra choice for typing a custom answer. */
  yourOwnAnswer: "Your own answer",
  addAnswerNote: "Add a note",
  answerNote: "Note for this choice",
  comparePictures: "Compare pictures",
  swipeToCompare: "Swipe to compare",
  fullScreen: "Full screen",
  previousPicture: "Previous picture",
  nextPicture: "Next picture",
  previewPicture: (name: string) => `Preview ${name}`,
  closePicturePreview: (name: string) => `Close preview of ${name}`,
  /** Placeholder for the free-form poll answer field. */
  writeYourOwnAnswer: "Write your own answer",
  /** Submits a picked poll choice or typed poll answer. */
  sendAnswer: "Send answer",
  /** Inline error when Send answer is pressed on an empty custom poll answer. */
  writeAnswerFirst: "Write an answer before sending.",
  /** Declines an open poll without choosing an option. */
  decline: "Decline",
  /** Status of a poll resolved by declining it. */
  declined: "Declined",
  /** Reply body recorded when a poll is declined. */
  declineBody: "Declined.",
  /** Clears a staged poll choice or closes the custom answer field. */
  cancel: "Cancel",
  /** The field's name while its reply answers a question (AgentThreadAnswerDialog.tsx's title). */
  answerTo: (name: string) => `Answer ${name}`,
  /** The phone's: this phone's answer is on its way, and the server hasn't saved it yet. */
  answering: "Answering",
  /** The phone's: the server took another answer before this phone's, and the winning one is shown. */
  alreadyAnswered: "Already answered",
  /** The phone's: a read shows this phone's reply, and the server took another answer. */
  answerLost: "Sent your reply. Another answer was chosen.",
  /**
   * The phone's: a read since Answer shows the question answered or no longer shows it. The text stays, and Cancel reply
   * keeps it as an ordinary reply.
   */
  answerClosed: "dohc can't send this answer, because the question was answered or removed.",

  // The phone's: where each agent a message wakes stands, one line per wake (packages/workspace-contracts/src/chatWakes.ts).
  // `name` is the agent's, or null; `computer` is the computer that took the wake, or null.
  wakeWaiting: (name: string | null) => `${wakeAgent(name)} is waiting for a computer`,
  wakeStarting: (name: string | null, computer: string | null) =>
    `${wakeAgent(name)} is starting on ${computer ?? "a computer"}`,
  wakeNotStarted: (name: string | null) => `${wakeAgent(name)} didn't start`,
  /** The computer took the wake but never said the agent started. */
  wakeUnconfirmed: (name: string | null, computer: string | null) =>
    `${wakeAgent(name)} isn't confirmed on ${computer ?? "a computer"}. It may have started.`,
  /** Under a wake that didn't start or wasn't confirmed, when no other computer's lease of the agent holds. */
  wakeNoOtherComputer: "No other computer can run this agent.",
  /** A read of a conversation's wakes failed: the last lines stay, with Try again. */
  wakeReadFailed: "dohc could not read this agent's state.",
  /** Tries a wake that wasn't confirmed on another computer: the line's pill, and its alert's title and action. */
  wakeTryElsewhere: "Try on another computer",
  /** That alert's body. The agent is "an agent" mid-sentence when it has no name, as the lines' "An agent". */
  wakeRunTwice: (name: string | null, computer: string | null) =>
    `If ${computer ?? "that computer"} already started ${name ?? "an agent"}, it may run twice.`,
  /** A Try again on a wake failed or was refused: the line keeps its state, with Try again. */
  wakeRetryFailed: "dohc could not retry this agent.",
  /** The browser's: the relay refused a post whose mentions and replies would start too many agents on the account's computers. */
  wakeTooMany:
    "dohc could not send this message. It would start too many agents on your computers. Mention fewer agents.",
} as const;

// Coarse time for notices, automation runs and other activity lists.
export function relativeTime(thenMs: number, nowMs: number = Date.now()): string {
  const minutes = Math.floor(Math.max(0, nowMs - thenMs) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return new Date(thenMs).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** The same time for a screen reader, which reads "2m" as "2 meters": "2 minutes ago", or the full date. */
export function spokenRelativeTime(thenMs: number, nowMs: number = Date.now()): string {
  const minutes = Math.floor(Math.max(0, nowMs - thenMs) / 60_000);
  if (minutes < 1) return "just now";
  const hours = Math.floor(minutes / 60);
  if (hours >= 24)
    return new Date(thenMs).toLocaleDateString(undefined, { month: "long", day: "numeric" });
  const [count, unit] = minutes < 60 ? [minutes, "minute" as const] : [hours, "hour" as const];
  return typeof Intl.RelativeTimeFormat === "function"
    ? new Intl.RelativeTimeFormat(undefined, { numeric: "always", style: "long" }).format(
        -count,
        unit,
      )
    : `${count} ${unit}${count === 1 ? "" : "s"} ago`;
}
