// Words both apps show for Sharing, from the desktop's SharingView. Change them here, never in a copy.
// Strings with names or counts are functions, so no app builds a sentence from pieces.

export type ShareLevel = "view" | "comment" | "edit";
export type ShareLane = "granted" | "received";
/** A share that is no longer live, as its row's pill says it. */
export type ShareStatus = "ended" | "removed" | "damaged";

/** One live grant of a share: a named person, or anyone with a link. */
export interface ShareGrant {
  readonly via: "named" | "link";
  readonly level: ShareLevel;
  /** The person's email; unused for a link. */
  readonly who: string;
}

// What a level lets a person do, widest first.
const VERBS: readonly ShareLevel[] = ["edit", "comment", "view"];
const widest = (a: ShareGrant, b: ShareGrant) => VERBS.indexOf(a.level) - VERBS.indexOf(b.level);

// How many people have each level, widest first: "1 person can edit", "2 can view".
function countClauses(people: readonly ShareGrant[]): string[] {
  return VERBS.map((verb) => ({
    verb,
    count: people.filter((grant) => grant.level === verb).length,
  }))
    .filter(({ count }) => count > 0)
    .map(({ verb, count }, index) =>
      index > 0
        ? `${count} can ${verb}`
        : `${count} ${count === 1 ? "person" : "people"} can ${verb}`,
    );
}

/** Who can do what with a share, as its row's second line says it: the desktop's SharingView `grantedWho`.
 * Anyone with a link has the widest link's level, so only people above it are counted beside it. Without a
 * link, one person goes by name and several by count. */
export function grantedWho(grants: readonly ShareGrant[]): string | null {
  const links = grants.filter((grant) => grant.via === "link").sort(widest);
  const people = grants.filter((grant) => grant.via === "named");
  const [link] = links;
  if (link) {
    const anyone = `with ${links.length === 1 ? "the" : "a"} link can ${link.level}`;
    const clauses = countClauses(
      people.filter((grant) => VERBS.indexOf(grant.level) < VERBS.indexOf(link.level)),
    );
    return clauses.length === 0 ? `Anyone ${anyone}` : [...clauses, `anyone ${anyone}`].join(", ");
  }
  const [only] = people;
  if (!only) return null;
  return people.length === 1 ? `${only.who} can ${only.level}` : countClauses(people).join(", ");
}

/** A share sent to you: what it lets you do while it's live and the level is known, else its sender alone. */
export function receivedWho(
  sender: string,
  level: ShareLevel | null,
): { text: string; spoken: string } {
  return level
    ? { text: `${sender} lets you ${level}`, spoken: `${sender} lets you ${level}` }
    : { text: `From ${sender}`, spoken: `from ${sender}` };
}

/** "a", "a and b", "a, b and c", or "N people" past three. */
export function namesOf(names: readonly string[], none: string): string {
  if (names.length > 3) return `${names.length} people`;
  return names.length > 1
    ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`
    : (names[0] ?? none);
}

export const sharingWords = {
  heading: "Sharing",
  receivedCanvases: "Shared canvases",
  lists: "Lists",
  previousPage: "Previous page",
  nextPage: "Next page",
  noLists: "There are no lists to show here.",
  noListRead: (table: string) => `This invitation doesn’t include reading records in ${table}.`,
  listUnavailable: "This list or canvas is no longer available to you.",
  largeListChange: (bytes: number, limit: number) =>
    `This change uses ${bytes} bytes. Shorten it to ${limit} bytes or less.`,
  pendingListChange:
    "This change may have saved. Try again to check without making the same change twice.",
  discardListChange: "Stop checking this change?",
  checkingRecord: "Checking whether this saved…",
  recordAlreadySaved: "This record had already saved. Removing this copy doesn't delete it.",
  acknowledgeRecord: "OK",
  discardListBody: "It may have saved. Check the list before making the change again.",
  /** Under a change the server refused because someone else changed the record first. */
  valueNow: (value: string) => `It now says: ${value}`,
  olderMessages: "Older messages",
  longPost: (bytes: number) =>
    `A message can have up to 65,536 bytes. This one has ${bytes.toLocaleString("en-US")}.`,
  omittedMessage: "This message is too large to show.",
  roomReadFailed: "Could not load this Room. Refresh to check access.",
  postSent: "Message sent.",
  unsentPost:
    "Unsent draft. You can edit it when you can post again. Copy it before quitting or you’ll lose it.",
  pendingPost:
    "This message may already be posted. Retrying here won’t post it twice. Quitting clears the text and the retry option, so copy it first. Check older messages before retyping.",
  pendingPostNoAccess:
    "This message may already be posted. Quitting clears the text below, so copy it first. Check older messages before retyping.",
  retryPost: "Check access and retry send",
  roomReadOnly: "You can read this Room, but you can’t post in it from here.",
  roomAuthor: (
    name: string,
    kind: "human" | "agent" | "automation" | "link",
    owner: string | null,
    linkAgent: boolean,
  ) => {
    if (kind === "human") return name;
    if (kind === "link") return linkAgent ? `${name} · Agent via link` : `${name} · Via link`;
    return [name, kind === "agent" ? "Agent" : "Automation", owner].filter(Boolean).join(" · ");
  },
  noCanvases: "No one has shared a canvas with this account yet.",
  canvasUnavailable: "You no longer have access to this canvas.",
  receivedUnavailable: "This server can’t show shared canvases on a phone.",
  checkAccess: "Connect to the server to check your access and see shared work.",
  tooManyFiles: "This canvas has too many files to show on a phone.",
  canvasFileLimit: (atLeast: number, limit: number) =>
    `This canvas has at least ${atLeast.toLocaleString("en-US")} files. A phone can show up to ${limit.toLocaleString("en-US")} ${limit === 1 ? "file" : "files"}.`,
  previewSize: (actual: number, limit: number, unit: "bytes" | "pixels") =>
    `This file has ${actual.toLocaleString("en-US")} ${unit}. The preview limit is ${limit.toLocaleString("en-US")} ${unit}.`,
  noCanvasFiles: "No files in this canvas.",
  canvasFiles: "Files in this canvas",
  filePreviewLimit: "Shared photos can be previewed up to 5 MiB and 16 megapixels.",
  previewUnavailable: "This server can list shared files but can’t preview them on a phone.",
  lane: {
    granted: {
      label: "Shared by me",
      scope: "for this workspace",
      empty: "No shares from this workspace yet.",
    },
    received: {
      label: "Shared with me",
      scope: "for your account",
      empty: "No shares to your account.",
    },
  },
  appLinkPaused: "Link paused",
  appLinkMoveFailed: "Shared app link update is incomplete",
  appLinkMoveFailedBody:
    "The folder moved. Its share link may still open under the old name or be unavailable.",
  appLinkMoveRecordError:
    "dohc could not read pending link moves. Check the workspace folder, then try again.",
  appLinkMoveTooLarge: (limit: number) =>
    `This folder has more than ${limit} files, so its link can't follow a rename. Stop sharing it, then rename it.`,
  approveAppAgain: "Approve again",
  checked: "Checked",
  level: { view: "View", comment: "Comment", edit: "Edit" },
  status: { ended: "Ended", removed: "Removed", damaged: "Damaged" } satisfies Record<
    ShareStatus,
    string
  >,
  shareActions: "Share actions",
  shareLink: "Share link",
  shareLinkView: "Anyone with link can view",
  shareLinkComment: "Anyone with link can comment",
  linkCopied: "Share link copied",
  linkUnavailable: "Could not create a share link.",
  copyInvitation: "Copy invitation",
  endShareMenu: "End share…",
  endShare: "End share",
  undo: "Undo",
  /** The phone's alert names what it ends, where the desktop asks "End this share?" beside the row. */
  endTitle: (file: string) => `End the share of ${file}?`,
  endBody: (recipients: readonly string[]) =>
    recipients.length > 1
      ? `${namesOf(recipients, "the recipient")} keep read-only copies and stop receiving updates.`
      : `${namesOf(recipients, "the recipient")} keeps a read-only copy and stops receiving updates.`,
  /** With changes waiting from the people it's shared with, ending it declines them. */
  endWaitingTitle: (file: string, count: number, senders: readonly string[]) =>
    `End the share of ${file} and decline ${count === 1 ? "1 change" : `${count} changes`} ${namesOf(senders, "someone")} sent?`,
  endWaitingBody: (count: number) =>
    `Undo restores the share, not the declined ${count === 1 ? "change" : "changes"}.`,
  /** "the share of notes/plan.md with sam@example.com" */
  subject: (title: string, recipients: readonly string[]) =>
    `the share of ${title} with ${namesOf(recipients, "the recipient")}`,
  endedShare: (subject: string) => `Ended ${subject}.`,
  undoWindow: "You can undo this for 10 minutes.",
  restored: (subject: string) => `Restored ${subject}.`,
  alreadyEnded: (subject: string) =>
    `${subject[0]?.toUpperCase() ?? ""}${subject.slice(1)} has already ended.`,
  endFailed: (subject: string) => `dohc could not end ${subject}.`,
} as const;
