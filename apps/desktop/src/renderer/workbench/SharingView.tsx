import type { AccessAnswer, AccessShareRow } from "@dohc/workspace-contracts/access";
import { sharedCollectionFolders } from "@dohc/security-contract/share-selector";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import {
  ArrowDownLeft,
  ArrowUpRight,
  ChevronRight,
  Link2,
  UserRound,
  File,
  FileDiff,
  FolderInput,
  Layers,
  MessageSquare,
  TriangleAlert,
  Users,
} from "lucide-react";
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  RelayShareLinkRow,
  RelayShareReceivedRow,
  ShareAccess,
  ShareProposalRow,
  WorkspaceSummary,
} from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { useAutomationShareCheck } from "../automationShareCheck";
import { nextInvitationCopy, sharesCanvas } from "../invitationCopy";
import { ipcErrorMessage } from "../ipcError";
import { basenameOf } from "../path";
import { opensForLiveEditing } from "../OpenSharedView";
import type { RelayShareTarget } from "../RelayShareDialog";
import {
  invitedByEmailWords,
  SHARE_ACCESS_WORDS,
  ShareAccessMenu,
  ShareOptionsMenu,
} from "../shareAccess";
import {
  accessNoticeIdentity,
  isShareAccess,
  nextAccessChange,
  personAccessOptions,
  resendInvitationEntry,
  useInvitationResend,
} from "../sharePerson";
import { shareSenderParts } from "../ShareSender";
import {
  BROWSER_INVITATION_SECRET,
  LISTED_INVITATION_SECRET,
  SHARE_CODE_SECRET,
} from "../shareCopySecrets";
import { hasUnacknowledgedShareSkips, shareSkipNoticeLines } from "../shareSkipNotice";
import type { ShareRemovalNotices } from "../shell/useShareRemovalNotices";
import { ShellNoticeClear } from "../shell/useShellError";
import {
  DangerButton,
  EmptyState,
  GhostButton,
  Pill,
  RetryRow,
  SecondaryButton,
} from "../ui/controls";
import { useCopy } from "../ui/CopyButton";
import { KindGlyph } from "../ui/KindGlyph";
import type { MenuEntry } from "../ui/Menu";
import { MoreMenu, type MoreMenuItem } from "../ui/MoreMenu";
import { NameLine } from "../ui/NameLine";
import { useRadioGroup } from "../ui/SegmentedControl";
import { REVEAL_MS, useShownAfter } from "../ui/useShownAfter";
import { notSentWords } from "../notSentWords";
import { useRequestSequence } from "../useRequestSequence";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import {
  ABOUT_ROW,
  AccessChecked,
  AccessUnknown,
  LEVELS,
  SIGNED_OUT_ACCESS,
  useSectionRead,
  type AboutNotices,
  type AccessSetup,
  type AccessView,
  appendAccessPage,
  awaitingCheck,
} from "./AccessStatus";
import { accessReasonForLane, type AccessContext } from "./accessReason";
import { neutralPresentation } from "./actorPresentation";
import { ChatAvatar, LinkMark } from "./ChatAvatar";
import { EMPTY_ART } from "./EmptyArt";
import { membershipWho } from "./membershipWords";
import { shareSubject } from "./shareSubject";

// The Sharing view: what this workspace shares, by what is shared, and what
// was shared with the person's account, by who shared it. One list shows at
// a time. Each is pinned to what it covers and when main checked it, so an
// empty list means "none within this coverage", never "nothing is shared".

export type SharingLane = "granted" | "received";
export type ShareMount = NonNullable<WorkspaceSummary["shareMounts"]>[number];
export type ShareGroup = { shareId: string; rows: AccessShareRow[] };
export type WaitingChanges = {
  count: number;
  senders: string[];
  oldestProposalId: string;
  oldestAtMs: number;
};
// A row, or a lane's heading when no share is named, to focus on opening.
export type SharingFocus = {
  lane: SharingLane;
  shareId: string | null;
  // Open this share once shown, as a failed Open's Try again asked.
  open?: { workspaceId: string; name: string };
};
export type CopyWhat = "code" | "invitation" | "canvas";
export type ChangedAccess = { access: ShareAccess; generation: number };
export type AccessChange = { asked: ShareAccess | null; answered: ChangedAccess | null };
export type AccessChanges = Readonly<Record<string, AccessChange>>;
export type OpenedShare = {
  shareId: string;
  shareCode: string;
  liveEditing: boolean;
  share: RelayShareReceivedRow;
};
export type SharingLaneView =
  | AccessView
  | { status: "ready"; answer: AccessAnswer; moreFailed: true };
// Whether a mount's skipped changes show, against what its record says:
// shown on request, or hidden up to the generation a Dismiss covered.
type SkipState = "shown" | number;
export type SkipView = ReadonlyMap<string, SkipState>;
export type RemovedEndedCopies = ReadonlyMap<string, number>;

const LANE = {
  granted: {
    label: "Shared by me",
    short: "By me",
    scope: "for this workspace",
    empty: "Nothing shared from this workspace yet.",
    unexplained: "dohc could not check access for this workspace. Some files may still be shared.",
    signedOut: SIGNED_OUT_ACCESS,
    failed: "dohc could not check the shares from this workspace.",
    moreFailed: "dohc could not load more shares from this workspace.",
  },
  // What others shared with the account. It needs a signed-in account, never
  // this workspace's sync, so signed out is the only cause it names.
  received: {
    label: "Shared with me",
    short: "With me",
    scope: "for your account",
    empty: "Nothing shared with you yet.",
    unexplained:
      "dohc could not check access for your account. Some items may still be shared with you.",
    signedOut: "Connect a server to see what others share with you.",
    failed: "dohc could not check shares to your account.",
    moreFailed: "dohc could not load more shares to your account.",
  },
} as const;

/** One row per share. The inventory sorts by share, so a share's grants are
 * adjacent, also across pages. */
export function groupShares(rows: AccessAnswer["rows"]): ShareGroup[] {
  const groups: ShareGroup[] = [];
  for (const row of rows) {
    if (row.kind !== "share") continue;
    const last = groups.at(-1);
    if (last?.shareId === row.shareId) last.rows.push(row);
    else groups.push({ shareId: row.shareId, rows: [row] });
  }
  return groups;
}

/** Changes waiting per share: how many, who sent them, and the oldest, which Review opens. */
export function waitingByShare(
  proposals: readonly ShareProposalRow[],
): Map<string, WaitingChanges> {
  const waiting = new Map<string, WaitingChanges>();
  for (const proposal of proposals) {
    const seen = waiting.get(proposal.shareId);
    const older = !seen || proposal.createdAtMs < seen.oldestAtMs;
    // The relay may not know who sent a change; it stays counted.
    const sender = proposal.proposedByEmail ?? "someone";
    waiting.set(proposal.shareId, {
      count: (seen?.count ?? 0) + 1,
      senders: seen?.senders.includes(sender) ? seen.senders : [...(seen?.senders ?? []), sender],
      oldestProposalId: older ? proposal.proposalId : seen.oldestProposalId,
      oldestAtMs: older ? proposal.createdAtMs : seen.oldestAtMs,
    });
  }
  return waiting;
}

type Subject = { glyph: ReactNode; name: string; folder: string | null; title: string };
const GLYPH_CLASS = "shrink-0 text-subtle";

// What a share covers: its glyph, its name, and the folder it sits in.
function subjectOf(row: AccessShareRow): Subject {
  const subject = shareSubject(row);
  const glyph =
    subject.kind === "damaged" ? (
      <TriangleAlert size={15} aria-hidden className="shrink-0 text-danger" />
    ) : subject.kind === "chat" ? (
      <MessageSquare size={15} aria-hidden className={GLYPH_CLASS} />
    ) : subject.kind === "workspace" ? (
      <Users size={15} aria-hidden className={GLYPH_CLASS} />
    ) : subject.kind === "version" ? (
      <Layers size={15} aria-hidden className={GLYPH_CLASS} />
    ) : subject.path ? (
      <KindGlyph kind={fileKindForPath(subject.path)} size={15} className="text-subtle" />
    ) : (
      <File size={15} aria-hidden className={GLYPH_CLASS} />
    );
  return { glyph, name: subject.name, folder: subject.folder, title: subject.title };
}

function recipientOf(row: AccessShareRow): string {
  return row.recipientEmail ?? row.recipientUserId ?? "Unnamed person";
}

type Level = NonNullable<AccessShareRow["access"]>;
type LeveledRow = AccessShareRow & { access: Level };
// What a level lets a person do, widest first: the app's three verbs.
const VERBS: readonly string[] = ["edit", "comment", "view"];
const verbOf = (access: Level) => LEVELS[access].label.toLowerCase();
const shareAccessOf = (access: Level): ShareAccess =>
  access === "read-only" ? "view" : access === "read-write" ? "edit" : access;
const levelWords = (access: Level) => SHARE_ACCESS_WORDS[shareAccessOf(access)];

function filesOf(row: AccessShareRow) {
  const selector = row.selector;
  return selector !== null && selector.kind === undefined ? selector : null;
}

export function sharedItemKey(row: AccessShareRow): string {
  const selector = row.selector;
  if (!selector) return `share\0${row.shareId}`;
  if (selector.kind === "chat" || selector.kind === "group")
    return `${selector.kind}\0${selector.channelWireId}`;
  if (selector.kind === "workspace") return `workspace\0${row.shareId}`;
  return ["files", selector.versionId ?? "", ...[...new Set(selector.paths)].sort()].join("\0");
}

export const endedGroupKey = (lane: SharingLane) => `ended\0${lane}`;
export const endConfirmKey = (shareId: string) => `end\0${shareId}`;
const linkEndConfirmKey = (grantId: string) => `end-link\0${grantId}`;
const accessConfirmKey = (grantId: string) => `access\0${grantId}`;
const NEVER_CHECKED: RelayShareTarget = { kind: "version", versionId: "main" };
export const leaveConfirmKey = (shareId: string) => `leave\0${shareId}`;

export function shareTargetOf(row: AccessShareRow): RelayShareTarget | null {
  const files = filesOf(row);
  if (!files) return null;
  const [first, ...rest] = files.paths;
  if (first === undefined) return { kind: "version", versionId: files.versionId ?? "main" };
  if (files.versionId !== null) return null;
  // A canvas opens in its own sheet, with its Room and lists, as Share canvas… does.
  if (sharesCanvas(files.paths))
    return {
      kind: "paths",
      paths: [first],
      ...(row.subjectName ? { label: row.subjectName } : {}),
      canvas: { id: first.slice("canvas-".length) },
    };
  return { kind: "paths", paths: [first, ...rest] };
}

// Who can do what, as a row's second line says it, wrapped whole. The title names each.
type Who = { text: string; title: string; name?: string };

// How many links have each level, widest first: "1 link lets anyone edit".
function linkClauses(links: readonly LeveledRow[]): string[] {
  if (links.length === 1) return [`Anyone with the link can ${verbOf(links[0]!.access)}`];
  return VERBS.map((verb) => ({
    verb,
    count: links.filter((row) => verbOf(row.access) === verb).length,
  }))
    .filter(({ count }) => count > 0)
    .map(({ verb, count }) => `${count} ${count === 1 ? "link lets" : "links let"} anyone ${verb}`);
}

const widestFirst = (a: LeveledRow, b: LeveledRow) =>
  VERBS.indexOf(verbOf(a.access)) - VERBS.indexOf(verbOf(b.access));

function itemWho(people: readonly LeveledRow[], links: readonly LeveledRow[]): Who | null {
  const names = [...new Set(people.map(recipientOf))];
  const title = [
    ...(links.length > 0 ? linkClauses(links) : []),
    ...people.map((row) => `${recipientOf(row)} can ${verbOf(row.access)}`),
  ].join("\n");
  const [link] = links;
  const [widest] = people.toSorted(widestFirst);
  if (!link) {
    if (!widest) return null;
    const [only, ...others] = names;
    return only !== undefined && others.length === 0
      ? { text: `${only} can ${verbOf(widest.access)}`, title, name: only }
      : { text: `${names.length} people`, title };
  }
  const article = links.length === 1 ? "the" : "a";
  if (names.length === 0)
    return { text: `Anyone with ${article} link can ${verbOf(link.access)}`, title };
  return {
    text: `${names.length} ${names.length === 1 ? "person" : "people"} and anyone with ${article} link`,
    title,
  };
}

/** The names a list shows more than once: those rows show their folder too. */
function repeatedNames(names: readonly string[]): ReadonlySet<string> {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return new Set([...counts].filter(([, count]) => count > 1).map(([name]) => name));
}

// A row's name, after its folder when another row in its list has the name too.
function shownName(subject: Subject, repeated: ReadonlySet<string>): string {
  return repeated.has(subject.name) && subject.folder
    ? `${subject.folder}${subject.name}`
    : subject.name;
}

// The grant a share's row speaks for: a live one, else one that still says
// what the share covered. An ended grant comes back without its selector.
function liveGrant(group: ShareGroup): AccessShareRow {
  return (
    group.rows.find((row) => row.status === "active" && row.selector !== null) ??
    group.rows.find((row) => row.selector !== null) ??
    group.rows[0]!
  );
}

// A grant ending can still stop: an active one, or one dohc cannot read,
// which stays endable so its reverse path does not disappear.
function endsOnEnd(row: AccessShareRow): boolean {
  return row.status === "active" || row.status === "damaged";
}

// Everyone ending the share removes: each person, or how many past three.
function recipientNames(group: ShareGroup): string[] {
  return [...new Set(group.rows.filter(endsOnEnd).map(recipientOf))];
}
function namesOf(names: readonly string[], none: string): string {
  if (names.length > 3) return `${names.length} people`;
  return names.length > 1
    ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`
    : (names[0] ?? none);
}
function recipientsOf(group: ShareGroup): string {
  return namesOf(recipientNames(group), "the recipient");
}

// A path or version share named to people ends here, and so does one dohc
// cannot read. Links and chats end where they were made.
function endable(group: ShareGroup): boolean {
  if (!group.rows.every((row) => row.via === "named")) return false;
  if (group.rows.some((row) => row.status === "damaged")) return true;
  return filesOf(liveGrant(group)) !== null && group.rows.some((row) => row.status === "active");
}

// A named person's browser invitation, where the server makes one: a live
// edit of files (`isLiveEditShareSelector` on the relay).
function invitable(row: AccessShareRow): boolean {
  const files = filesOf(row);
  return (
    row.status === "active" &&
    row.via === "named" &&
    row.access === "edit" &&
    files !== null &&
    files.versionId === null &&
    files.paths.length > 0
  );
}

function copyable(row: AccessShareRow): boolean {
  return (
    row.status === "active" &&
    filesOf(row) !== null &&
    (row.via === "named" || row.via === "dependent")
  );
}

function retunable(row: LeveledRow): row is LeveledRow & { access: ShareAccess } {
  return (
    (row.via === "named" || row.via === "dependent") &&
    filesOf(row) !== null &&
    row.access in SHARE_ACCESS_WORDS
  );
}

const listedSince = (row: AccessShareRow, changed: ChangedAccess) =>
  row.generation !== null && row.generation >= changed.generation;

function confirmedLevel(row: LeveledRow, change: AccessChange | undefined): Level {
  const answered = change?.answered;
  return answered && !listedSince(row, answered) ? answered.access : row.access;
}

const levelNow = (row: LeveledRow, change: AccessChange | undefined): Level =>
  change?.asked ?? confirmedLevel(row, change);

const changingAccess = (change: AccessChange | undefined) => !!change?.asked;
const writeUnderWay = (change: AccessChange | undefined, shareBusy: boolean) =>
  changingAccess(change) || shareBusy;

const NOT_ALL_SHOWN = "Not every share is loaded yet. Any others stay unchanged.";
const HELD_WHO: Who = {
  text: "Show more to see who has it",
  title: "dohc has not loaded all of this share yet.",
};

function endConfirmWords(
  group: ShareGroup,
  waiting: WaitingChanges | undefined,
  also: { more: boolean; link: boolean; unseen: boolean },
): string {
  const names = recipientNames(group);
  const several = also.more || names.length > 1;
  const people = also.more
    ? `${names.length} or more people`
    : several
      ? `${names.length} people`
      : "1 person";
  const link = `${also.link ? " Anyone with the link keeps access." : ""}${
    also.unseen ? ` ${NOT_ALL_SHOWN}` : ""
  }`;
  if (!waiting) {
    const who = also.more || names.length > 3 ? null : namesOf(names, "");
    return `End this share with ${people}? ${
      who
        ? `Updates stop for ${who}, and ${several ? "their copies stay" : "their copy stays"} read-only.`
        : `${several ? "They keep read-only copies and stop" : "The recipient keeps a read-only copy and stops"} receiving updates.`
    }${link}`;
  }
  const senders = namesOf(waiting.senders, "someone");
  return `End this share with ${people} and decline ${
    waiting.count === 1 ? "1 change" : `${waiting.count} changes`
  } ${senders} sent? Undo restores the share, not the declined ${
    waiting.count === 1 ? "change" : "changes"
  }.${link}`;
}

const removable = (grant: AccessShareRow) =>
  (grant.via === "named" || grant.via === "dependent") && filesOf(grant) !== null;
const invitedOnly = (grant: AccessShareRow) =>
  grant.via === "named" && grant.recipientUserId === null;

function removalSubject(grant: AccessShareRow, title: string): string {
  return `${recipientOf(grant)}'s ${invitedOnly(grant) ? "email invitation" : "access"} to ${title}`;
}

function waitingFor(
  shares: readonly ShareGroup[],
  waiting: ReadonlyMap<string, WaitingChanges>,
): WaitingChanges | undefined {
  const found = shares.flatMap((share) => waiting.get(share.shareId) ?? []);
  const [first, ...rest] = found;
  if (!first) return undefined;
  const oldest = rest.reduce((a, b) => (b.oldestAtMs < a.oldestAtMs ? b : a), first);
  return {
    count: found.reduce((count, each) => count + each.count, 0),
    senders: [...new Set(found.flatMap((each) => each.senders))],
    oldestProposalId: oldest.oldestProposalId,
    oldestAtMs: oldest.oldestAtMs,
  };
}

type GrantedItem = {
  key: string;
  shares: ShareGroup[];
  first: AccessShareRow;
  subject: Subject;
  name: string;
  people: LeveledRow[];
  links: LeveledRow[];
  waiting: WaitingChanges | undefined;
  held: boolean;
  unfinishedShareId: string | undefined;
};
type EndedShare = {
  group: ShareGroup;
  first: AccessShareRow;
  subject: Subject;
  name: string;
  unfinished: boolean;
};

function listGranted(
  rows: AccessAnswer["rows"],
  waiting: ReadonlyMap<string, WaitingChanges>,
  more: boolean,
): { items: GrantedItem[]; ended: EndedShare[] } {
  const byKey = new Map<string, ShareGroup[]>();
  const over: ShareGroup[] = [];
  const groups = groupShares(rows);
  const unfinishedShareId = more ? groups.at(-1)?.shareId : undefined;
  for (const group of groups) {
    const live = group.rows.some((row) => row.status === "active");
    const held =
      group.shareId === unfinishedShareId && !group.rows.some((row) => row.status === "damaged");
    if (!live && !held) {
      over.push(group);
      continue;
    }
    const key = sharedItemKey(liveGrant(group));
    byKey.set(key, [...(byKey.get(key) ?? []), group]);
  }
  const drafts = [...byKey].map(([key, shares]) => {
    const first = liveGrant(shares[0]!);
    const live = shares
      .flatMap((share) => share.rows)
      .filter((row): row is LeveledRow => row.status === "active" && row.access !== null);
    return {
      key,
      shares,
      first,
      subject: subjectOf(first),
      people: live.filter((row) => row.via !== "link"),
      links: live.filter((row) => row.via === "link").sort(widestFirst),
      waiting: waitingFor(shares, waiting),
      held: !shares.some((share) => share.rows.some((row) => row.status === "active")),
      unfinishedShareId,
    };
  });
  const repeated = repeatedNames(drafts.map((draft) => draft.subject.name));
  const items = drafts
    .map((draft) => ({ ...draft, name: shownName(draft.subject, repeated) }))
    .sort(
      (a, b) =>
        Number(b.waiting !== undefined) - Number(a.waiting !== undefined) ||
        a.name.localeCompare(b.name),
    );
  const endedDrafts = over.map((group) => {
    const first = liveGrant(group);
    return { group, first, subject: subjectOf(first) };
  });
  const endedRepeated = repeatedNames(endedDrafts.map((draft) => draft.subject.name));
  return {
    items,
    ended: endedDrafts.map((draft) => ({
      ...draft,
      name: shownName(draft.subject, endedRepeated),
      unfinished: draft.group.shareId === unfinishedShareId,
    })),
  };
}

type ReceivedEntry = {
  key: string;
  shareId: string;
  row: AccessShareRow | null;
  mount: ShareMount | undefined;
  subject: Subject;
  sender: { key: string; name: string; heading: string; full: string };
  status: string;
  active: boolean;
  removed: boolean;
  damaged: boolean;
  ended: boolean;
  files: boolean;
};

// A share sent to the account, or a mount the relay no longer lists (`row`
// null). A mount with no live grant behind it reads as removed once the
// whole listing was read.
function receivedEntry(
  row: AccessShareRow | null,
  mount: ShareMount | undefined,
  listed: boolean,
  endedCopyRemoved: boolean,
): ReceivedEntry {
  const shareId = row?.shareId ?? mount!.shareId;
  const endedCopy = mount?.ended === true || endedCopyRemoved;
  const removed = endedCopy || (row ? row.status === "removed" : listed);
  const damaged = row ? row.status === "damaged" : mount?.damaged === true;
  const active = row?.status === "active" && !endedCopy;
  // A grant that no longer says what it covered goes by its folder's name.
  const subject: Subject =
    mount && !row?.selector
      ? {
          glyph: damaged ? (
            <TriangleAlert size={15} aria-hidden className="shrink-0 text-danger" />
          ) : (
            <File size={15} aria-hidden className={GLYPH_CLASS} />
          ),
          name: mount.label,
          folder: null,
          title: `shared-with-me/${mount.label}`,
        }
      : subjectOf(row!);
  const parts = shareSenderParts(row?.sharerName, row?.granterEmail ?? mount?.granterEmail);
  const shown = parts.displayName ?? parts.full;
  return {
    key: row ? `${row.shareId}\0${row.grantId}` : `mount\0${mount!.shareId}`,
    shareId,
    row,
    mount,
    subject,
    sender: {
      key: row?.granterUserId
        ? `user:${row.granterUserId}`
        : `label:${(parts.address ?? parts.full).toLowerCase()}`,
      name: shown,
      heading: parts.address ? shown : `${shown[0]!.toUpperCase()}${shown.slice(1)}`,
      full: parts.full,
    },
    status: endedCopy
      ? "removed"
      : (row?.status ?? (damaged ? "damaged" : removed ? "removed" : "unlisted")),
    active,
    removed,
    damaged,
    ended: removed || (row !== null && !active && !damaged),
    files: row !== null && filesOf(row) !== null,
  };
}

class NoLongerShared extends Error {}

const knownAnswer = (view: AccessView): AccessAnswer | null =>
  view.status === "ready" &&
  view.answer.freshness !== "unknown" &&
  view.answer.coverage.kind !== "unavailable"
    ? view.answer
    : null;

type SenderGroup = { sender: ReceivedEntry["sender"]; entries: ReceivedEntry[] };

function listReceived(
  view: AccessView,
  mounts: readonly ShareMount[],
  removedEndedCopies: RemovedEndedCopies,
) {
  const known = knownAnswer(view);
  const listedBeforeRemoval = (shareId: string) => {
    const removedAtMs = removedEndedCopies.get(shareId);
    return removedAtMs !== undefined && (known?.checkedAtMs ?? 0) <= removedAtMs;
  };
  const rows =
    view.status === "ready"
      ? view.answer.rows.filter((row): row is AccessShareRow => row.kind === "share")
      : [];
  // Only a whole listing can say the relay no longer lists a mount; a
  // partial one may on a later page.
  const whole = known?.nextCursor === null;
  const entries = [
    ...(known
      ? rows.map((row) =>
          receivedEntry(
            row,
            mounts.find((mount) => mount.shareId === row.shareId),
            true,
            listedBeforeRemoval(row.shareId),
          ),
        )
      : []),
    ...(view.status === "loading"
      ? []
      : mounts
          .filter((mount) => !rows.some((row) => row.shareId === mount.shareId))
          .map((mount) => receivedEntry(null, mount, whole, false))),
  ];
  const repeated = repeatedNames(entries.map((entry) => entry.subject.name));
  const bySender = new Map<string, SenderGroup>();
  for (const entry of entries) {
    if (entry.ended) continue;
    const group = bySender.get(entry.sender.key) ?? { sender: entry.sender, entries: [] };
    group.entries.push(entry);
    bySender.set(entry.sender.key, group);
  }
  const sameHeading = repeatedNames([...bySender.values()].map((group) => group.sender.heading));
  const groups = [...bySender.values()]
    .map((group) => ({
      sender: sameHeading.has(group.sender.heading)
        ? { ...group.sender, heading: group.sender.full }
        : group.sender,
      entries: group.entries.toSorted((a, b) =>
        shownName(a.subject, repeated).localeCompare(shownName(b.subject, repeated)),
      ),
    }))
    .sort(
      (a, b) =>
        a.sender.heading.localeCompare(b.sender.heading) ||
        a.sender.key.localeCompare(b.sender.key),
    );
  return {
    groups,
    ended: entries.filter((entry) => entry.ended),
    repeated,
    total: entries.length,
    live: entries.filter((entry) => entry.active).length,
  };
}

function DamagedPill() {
  return (
    <span data-testid="sharing-row-status" className="mr-1">
      <Pill tone="danger">Damaged</Pill>
    </span>
  );
}

const CARD = "mb-1 flex flex-col gap-2 rounded-lg border border-line bg-bg p-3";
const ROW_MENU_WIDTH = 200;
const ROW =
  "group relative flex w-full flex-col justify-center gap-1 rounded-lg px-2 py-2 text-left text-[13px] text-muted transition-colors keyboard:focus-within:bg-hover has-[[aria-haspopup=menu][aria-expanded=true]]:bg-hover";
const LINE = "flex min-w-0 items-center gap-2";
const MARK_COLUMN = "flex h-5 w-[18px] shrink-0 items-center justify-center";
const CHEVRON_COLUMN = "flex h-5 w-3 shrink-0 items-center justify-center text-subtle";
const QUIET_LEVEL = "shrink-0 text-[12px] text-muted";
const SECOND_LINE = "text-[12px] leading-4";
const ROW_MENU = "-mr-2 flex h-5 shrink-0 items-center";

function UnderName(props: { chevron: boolean; children: ReactNode }) {
  return (
    <div className="flex gap-2">
      {props.chevron ? <span className="w-3 shrink-0" /> : null}
      <span className="w-[18px] shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">{props.children}</div>
    </div>
  );
}

function WhoLine(props: { who: Who }) {
  const { who } = props;
  return who.name === undefined ? (
    <span
      data-testid="sharing-row-who"
      title={who.title}
      className={`${SECOND_LINE} line-clamp-2 text-balance wrap-anywhere`}
    >
      {who.text}
    </span>
  ) : (
    <span data-testid="sharing-row-who" title={who.title} className={`${SECOND_LINE} flex min-w-0`}>
      <span className="truncate">{who.name}</span>
      <span className="shrink-0 whitespace-pre">{who.text.slice(who.name.length)}</span>
    </span>
  );
}

function Chevron(props: { open: boolean }) {
  return (
    <span className={CHEVRON_COLUMN}>
      <ChevronRight
        size={12}
        aria-hidden
        className={`transition-transform duration-(--dohc-duration-move) ease-settle ${props.open ? "rotate-90" : ""}`}
      />
    </span>
  );
}

function ConfirmCard(props: {
  testId: "sharing-end" | "sharing-end-link" | "sharing-leave" | "sharing-access";
  words: ReactNode;
  verb: string;
  running: string;
  busy: boolean;
  held?: string | null;
  onRetryHeld?: (() => void) | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const heldId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const active = document.activeElement;
    opener.current = active instanceof HTMLElement && active !== document.body ? active : null;
    cancelRef.current?.focus();
  }, []);
  const cancel = () => {
    props.onCancel();
    if (opener.current?.isConnected) opener.current.focus();
  };
  return (
    <div
      data-testid={`${props.testId}-confirm`}
      onKeyDown={(event) => {
        if (event.key === "Escape") cancel();
      }}
      className={CARD}
    >
      <p className="m-0 text-[12px] leading-4 text-ink wrap-anywhere">{props.words}</p>
      {props.held ? (
        <div className="flex flex-wrap items-center gap-2">
          <span
            id={heldId}
            data-testid={`${props.testId}-held`}
            className="text-[12px] leading-4 text-muted"
          >
            {props.held}
          </span>
          {props.onRetryHeld ? (
            <SecondaryButton
              size="compact"
              data-testid={`${props.testId}-retry`}
              onClick={props.onRetryHeld}
            >
              Try again
            </SecondaryButton>
          ) : null}
        </div>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <SecondaryButton
          ref={cancelRef}
          size="compact"
          data-testid={`${props.testId}-cancel`}
          onClick={cancel}
        >
          Cancel
        </SecondaryButton>
        <DangerButton
          size="compact"
          data-testid={props.testId}
          disabled={props.busy || !!props.held}
          aria-describedby={props.held ? heldId : undefined}
          onClick={props.onConfirm}
        >
          {props.busy ? props.running : props.verb}
        </DangerButton>
      </div>
    </div>
  );
}

export type SharingActions = {
  retry: (lane: SharingLane) => void;
  more: (lane: SharingLane, answer: AccessAnswer) => void;
  reviewChanges: (proposalId: string) => void;
  startEnd: (confirmKey: string) => void;
  cancelEnd: () => void;
  end: (shares: readonly ShareGroup[]) => void;
  endLink: (
    link: AccessShareRow,
    title: string,
    expectedDependentGrantIds: readonly string[],
  ) => void;
  retryLinkInventory?: () => void;
  removePerson: (grant: AccessShareRow, title: string) => Promise<void>;
  retune: (grant: AccessShareRow, access: ShareAccess, title: string) => void;
  share: ((target: RelayShareTarget) => void) | null;
  mount: (shareId: string) => void;
  // Opens a membership as its own workspace, named for the error a failure reports.
  open: (shareId: string, name: string) => void;
  unmount: (mount: ShareMount) => void;
  openToEdit: ((shareId: string) => void) | null;
  startLeave: (confirmKey: string) => void;
  leave: (shareId: string, mount: ShareMount | undefined) => void;
  clear: (shareId: string, mount: ShareMount | undefined) => void;
  // The text a copy hands out, read at the click; null when there is none.
  copy: (grant: AccessShareRow, what: CopyWhat) => Promise<string | null>;
  dismissSkips: (mount: ShareMount) => void;
  showSkips: (shareId: string) => void;
  reviewConflicts: () => void;
};

type CopiedPart = "invitation" | "code";

const AND = new Intl.ListFormat("en", { type: "conjunction" });

/** The Document Collections that came with a person's canvas, and those that ended. */
function includedListWords(grant: AccessShareRow): string | null {
  const names = (paths: readonly string[]) => AND.format(paths.map(basenameOf));
  const shared = sharedCollectionFolders(grant);
  const ended = grant.endedCollections ?? [];
  return (
    [
      ...(shared.length ? [`Includes ${names(shared)}`] : []),
      ...(ended.length ? [`${names(ended)} moved or deleted, no longer shared`] : []),
    ].join(" · ") || null
  );
}

function PersonRow(props: {
  workspaceId: string;
  grant: LeveledRow;
  maxAccess?: ShareAccess;
  item: string;
  title: string;
  target: RelayShareTarget | null;
  change: AccessChange | undefined;
  confirmKey: string | null;
  busy: boolean;
  invitations: boolean;
  actions: SharingActions;
}) {
  const { grant, actions } = props;
  const name = recipientOf(grant);
  const access = levelNow(grant, props.change);
  const writing = writeUnderWay(props.change, props.busy);
  const options = personAccessOptions(
    props.target,
    access,
    grant.grantId,
    props.maxAccess,
    "sharing-person-access",
  );

  const [removing, setRemoving] = useState(false);
  const removingShown = useShownAfter(removing, REVEAL_MS);
  const detail =
    filesOf(grant) === null
      ? null
      : grant.via === "named"
        ? invitedByEmailWords(grant.recipientUserId !== null)
        : grant.via === "dependent"
          ? "Joined through a link"
          : null;
  const browserLink = invitable({ ...grant, access: confirmedLevel(grant, props.change) });
  const invitation = props.invitations && browserLink;
  const invited = grant.via === "named";
  // A canvas's invitation is the address that opens it; its browser link comes second.
  const canvas = sharesCanvas(filesOf(grant)?.paths ?? []);
  const [copiedLast, setCopiedLast] = useState<CopiedPart>("invitation");
  const newestCopyOf = (part: CopiedPart, what: CopyWhat) => async () => {
    setCopiedLast(part);
    const newest = nextInvitationCopy();
    try {
      const text = await actions.copy(grant, what);
      return newest() ? text : null;
    } catch (error) {
      if (newest()) throw error;
      return null;
    }
  };
  const browserFirst = invitation && !canvas;
  const invitationCopy = useCopy({
    getText: newestCopyOf(
      "invitation",
      browserFirst ? "invitation" : canvas && invited ? "canvas" : "code",
    ),
    words: { copied: invited ? "Invitation copied" : "Share code copied" },
    sensitive: browserFirst
      ? BROWSER_INVITATION_SECRET
      : canvas && invited
        ? LISTED_INVITATION_SECRET
        : SHARE_CODE_SECRET,
  });
  const codeCopy = useCopy({
    getText: newestCopyOf("code", canvas ? "invitation" : "code"),
    words: { copied: canvas ? "Browser link copied" : "Share code copied" },
    sensitive: canvas ? BROWSER_INVITATION_SECRET : SHARE_CODE_SECRET,
  });
  const copied = copiedLast === "code" ? codeCopy : invitationCopy;
  const resend = useInvitationResend(
    props.workspaceId,
    { shareId: grant.shareId, grantId: grant.grantId, name },
    "on-row-and-reported",
  );

  const lists = includedListWords(grant);
  const automations = useAutomationShareCheck(props.workspaceId, props.target ?? NEVER_CHECKED);
  const checks = useRequestSequence([grant.grantId]);
  const [checking, setChecking] = useState(false);
  const [wanted, setWanted] = useState<ShareAccess | null>(null);
  const shareAt = (level: ShareAccess) => ({
    recipientEmail: grant.recipientEmail,
    recipientName: name,
    access: level,
    shareId: grant.shareId,
    collections: sharedCollectionFolders(grant),
  });
  const accessKey = accessConfirmKey(grant.grantId);
  const asking = props.confirmKey === accessKey;
  const warning = asking && wanted ? (automations.noteFor(shareAt(wanted))?.warning ?? null) : null;
  const forgetCheck = useRef(automations.forget);
  forgetCheck.current = automations.forget;
  const wasAsking = useRef(false);
  useEffect(() => {
    if (wasAsking.current && !asking) {
      forgetCheck.current();
      setWanted(null);
    }
    wasAsking.current = asking;
  }, [asking]);
  async function pickAccess(next: ShareAccess) {
    if (next === access || writing || checking) return;
    if (next !== "edit" || props.target?.kind !== "paths")
      return actions.retune(grant, next, props.title);
    const token = checks.next();
    const current = () => checks.isCurrent(token);
    setWanted(next);
    setChecking(true);
    const stopsNothing = await automations.mayShare(shareAt(next), current);
    if (!current()) return;
    setChecking(false);
    if (stopsNothing) {
      automations.forget();
      setWanted(null);
      actions.retune(grant, next, props.title);
    } else actions.startEnd(accessKey);
  }
  const menuActions: MenuEntry[] = [
    ...(copyable(grant)
      ? [
          {
            id: "copy-invitation",
            label: invited ? "Copy invitation" : "Copy code",
            testId: `sharing-person-copy-${grant.grantId}`,
            onSelect: () => {
              resend.forget();
              void invitationCopy.copy();
            },
          },
        ]
      : []),
    ...(copyable(grant) && invited
      ? [resendInvitationEntry(resend, `sharing-person-resend-${grant.grantId}`)]
      : []),
    ...(copyable(grant) && invitation
      ? [
          {
            id: "copy-code",
            label: canvas ? "Copy browser link" : "Copy share code",
            testId: `sharing-person-copy-code-${grant.grantId}`,
            onSelect: () => {
              resend.forget();
              void codeCopy.copy();
            },
          },
        ]
      : []),
    ...(removable(grant)
      ? [
          {
            id: "remove",
            label: "Remove access",
            danger: true,
            disabled: writing || checking,
            testId: `sharing-person-remove-${grant.grantId}`,
            onSelect: () => {
              setRemoving(true);
              void actions.removePerson(grant, props.title).finally(() => setRemoving(false));
            },
          },
        ]
      : []),
  ];
  return (
    <li
      data-testid="sharing-person"
      data-grant-id={grant.grantId}
      className="flex flex-col gap-1 py-1"
    >
      <div className="flex gap-2 px-2 py-1">
        <span className="w-3 shrink-0" />
        <span className="flex h-7 w-[18px] shrink-0 items-center justify-center">
          <ChatAvatar presentation={neutralPresentation} name={name} kind="human" size="strip" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 flex-wrap items-center justify-end">
            <span
              data-testid="sharing-person-name"
              title={name}
              className="min-w-0 flex-1 basis-16 truncate pr-1 text-[13px] leading-7 text-ink"
            >
              {name}
            </span>
            {retunable({ ...grant, access }) ? (
              <span className="-mr-2 flex shrink-0">
                <ShareAccessMenu
                  label={`Access for ${name}`}
                  access={shareAccessOf(access)}
                  options={options}
                  actions={menuActions}
                  disabled={writing || checking}
                  testId={`sharing-person-access-${grant.grantId}`}
                  width={288}
                  align="end"
                  onPick={(next) => void pickAccess(next)}
                />
              </span>
            ) : (
              <>
                <span data-testid="sharing-person-level" className={QUIET_LEVEL}>
                  {levelWords(access)}
                </span>
                {menuActions.length > 0 ? (
                  <span className="-mr-1 flex shrink-0">
                    <ShareOptionsMenu
                      label={`Options for ${name}`}
                      items={menuActions}
                      testId={`sharing-person-menu-${grant.grantId}`}
                      width={ROW_MENU_WIDTH}
                    />
                  </span>
                ) : null}
              </>
            )}
          </span>
          <span data-testid="sharing-person-detail" className={`${SECOND_LINE} text-muted`}>
            {removingShown ? (
              "Removing…"
            ) : copied.feedback !== null ? (
              <span className={copied.feedback === "failed" ? "text-danger" : undefined}>
                {copied.words[copied.feedback]}
              </span>
            ) : resend.words !== null ? (
              <span className={resend.failed ? "text-danger" : undefined}>{resend.words}</span>
            ) : (
              detail
            )}
          </span>
          {lists ? (
            <span
              data-testid="sharing-person-lists"
              title={filesOf(grant)?.collections?.join("\n")}
              className={`${SECOND_LINE} wrap-anywhere text-muted`}
            >
              {lists}
            </span>
          ) : null}
          <span role="status" aria-live="polite" className="sr-only">
            {copied.feedback === null && resend.words !== null ? resend.words : copied.announcement}
          </span>
        </span>
      </div>
      {warning !== null && wanted ? (
        <ConfirmCard
          testId="sharing-access"
          words={warning}
          verb={`Change to ${SHARE_ACCESS_WORDS[wanted]}`}
          running="Changing…"
          busy={writing}
          onCancel={actions.cancelEnd}
          onConfirm={() => actions.retune(grant, wanted, props.title)}
        />
      ) : null}
    </li>
  );
}

function ItemRow(props: {
  item: GrantedItem;
  open: boolean;
  onToggle: () => void;
  workspaceId: string;
  waitingByShare: ReadonlyMap<string, WaitingChanges>;
  notSentWhileOpen: readonly string[];
  accessChanges: AccessChanges;
  linkInventory: ReadonlyMap<string, RelayShareLinkRow> | null;
  linkInventoryFailed?: boolean;
  linkInventoryPending?: boolean;
  confirmKey: string | null;
  busyShareIds: ReadonlySet<string>;
  invitations: boolean;
  actions: SharingActions;
}) {
  const { item, actions } = props;
  const { first, subject, waiting } = item;
  const panelId = useId();
  const noteId = `${panelId}-note`;
  const who = item.held
    ? HELD_WHO
    : itemWho(
        item.people.map((row) => ({
          ...row,
          access: levelNow(row, props.accessChanges[row.grantId]),
        })),
        item.links,
      );
  const files = filesOf(first);
  // The engine names held notes by path only, so a share of a version has none.
  const notSent =
    files && files.versionId === null ? notSentWords(files.paths, props.notSentWhileOpen) : null;
  const ending = item.shares.filter(endable);
  const busy = item.shares.some((share) => props.busyShareIds.has(share.shareId));
  const confirmKey = endConfirmKey(item.shares[0]!.shareId);
  const target = shareTargetOf(first);
  const share = actions.share;
  const hasPanel =
    item.people.length + item.links.length > 0 || (target !== null && share !== null);
  const review = waiting
    ? waiting.count > 1
      ? `Review changes (${waiting.count})`
      : "Review changes"
    : null;
  const named = (
    <>
      <span className={MARK_COLUMN}>{subject.glyph}</span>
      <NameLine name={item.name} className="h-5 flex-1 font-medium leading-5 text-ink" />
    </>
  );
  const rowTitle = [subject.title, who?.title].filter(Boolean).join("\n");
  const menu: MoreMenuItem[] = [
    ...(waiting && review
      ? [{ label: review, onSelect: () => actions.reviewChanges(waiting.oldestProposalId) }]
      : []),
    ...(ending.length > 0
      ? [
          {
            label: "End share…",
            onSelect: () => actions.startEnd(confirmKey),
            disabled: busy,
            danger: true,
          },
        ]
      : []),
  ];
  return (
    <li
      data-testid="sharing-granted-row"
      data-share-id={item.shares[0]!.shareId}
      data-share-ids={item.shares.map((each) => each.shareId).join(" ")}
      data-status={item.held ? "unconfirmed" : "active"}
    >
      <div
        role="group"
        aria-label={[item.name, who?.text].filter(Boolean).join(", ")}
        {...(hasPanel
          ? {}
          : {
              tabIndex: 0,
              "data-sharing-row-focus": true,
              "aria-describedby": notSent ? noteId : undefined,
            })}
        className={`${ROW} min-h-10 ${hasPanel ? "dohc-row-open" : "hover:bg-hover dohc-focus-row"}`}
      >
        <span className={LINE}>
          {hasPanel ? (
            <button
              type="button"
              data-sharing-row-focus
              data-testid="sharing-item-toggle"
              aria-label={item.name}
              title={rowTitle}
              aria-expanded={props.open}
              aria-controls={props.open ? panelId : undefined}
              aria-describedby={notSent ? noteId : undefined}
              onClick={props.onToggle}
              className={`dohc-row-open-target ${LINE} flex-1 text-left`}
            >
              <Chevron open={props.open} />
              {named}
            </button>
          ) : (
            <span title={rowTitle} className={`${LINE} flex-1`}>
              <span className={CHEVRON_COLUMN} />
              {named}
            </span>
          )}
          {waiting && review ? (
            <button
              type="button"
              data-testid="sharing-review"
              aria-label={review}
              title="Review changes"
              onClick={() => actions.reviewChanges(waiting.oldestProposalId)}
              className="flex h-5 shrink-0 items-center gap-1 rounded-full border border-line bg-panel-2 px-1.5 text-[11px] tabular-nums text-muted hover:bg-hover hover:text-ink"
            >
              <FileDiff size={11} aria-hidden />
              {waiting.count}
            </button>
          ) : null}
          {menu.length > 0 ? (
            <span data-testid="sharing-granted-actions" className={ROW_MENU}>
              <MoreMenu
                label="Share actions"
                testId="sharing-granted-menu"
                items={menu}
                width={ROW_MENU_WIDTH}
              />
            </span>
          ) : null}
        </span>
        {who || notSent ? (
          <UnderName chevron>
            {who ? <WhoLine who={who} /> : null}
            {notSent ? (
              <span
                id={noteId}
                data-testid="sharing-row-note"
                className={`${SECOND_LINE} text-pretty`}
              >
                {notSent.state} {notSent.next}
              </span>
            ) : null}
          </UnderName>
        ) : null}
      </div>
      {props.confirmKey === confirmKey && ending.length > 0 ? (
        <ConfirmCard
          testId="sharing-end"
          words={endConfirmWords(
            { shareId: confirmKey, rows: ending.flatMap((each) => each.rows) },
            waitingFor(ending, props.waitingByShare),
            {
              more: ending.some((each) => each.shareId === item.unfinishedShareId),
              link: item.links.length > 0,
              unseen: item.unfinishedShareId !== undefined,
            },
          )}
          verb="End share"
          running="Ending…"
          busy={busy}
          onCancel={actions.cancelEnd}
          onConfirm={() => actions.end(ending)}
        />
      ) : null}
      {props.open && hasPanel ? (
        <div
          id={panelId}
          data-testid="sharing-item-people"
          className="mb-2 flex flex-col gap-1 rounded-lg bg-bg py-1 ring-1 ring-line"
        >
          <ul aria-label={`Who has ${item.name}`} className="m-0 flex list-none flex-col p-0">
            {item.people.map((grant) => {
              let linkAccess: ShareAccess | undefined;
              if (grant.via === "dependent") {
                const parent = props.linkInventory
                  ? [...props.linkInventory.values()].find(
                      (row) =>
                        row.shareId === grant.shareId &&
                        row.dependents.some((dep) => dep.grantId === grant.grantId),
                    )
                  : undefined;
                if (parent && isShareAccess(parent.access)) {
                  linkAccess = parent.access;
                } else {
                  const shareLinks = item.links.filter((link) => link.shareId === grant.shareId);
                  const singleLink =
                    item.unfinishedShareId !== grant.shareId && shareLinks.length === 1
                      ? shareLinks[0]
                      : undefined;
                  linkAccess =
                    singleLink && isShareAccess(singleLink.access)
                      ? singleLink.access
                      : isShareAccess(grant.access)
                        ? grant.access
                        : undefined;
                }
              }
              return (
                <PersonRow
                  key={grant.grantId}
                  workspaceId={props.workspaceId}
                  grant={grant}
                  maxAccess={linkAccess}
                  item={item.name}
                  title={subject.title}
                  target={target}
                  change={props.accessChanges[grant.grantId]}
                  confirmKey={props.confirmKey}
                  busy={props.busyShareIds.has(grant.shareId)}
                  invitations={props.invitations}
                  actions={actions}
                />
              );
            })}
            {item.links.map((link) => {
              const linkKey = linkEndConfirmKey(link.grantId);
              const linkBusy = props.busyShareIds.has(link.shareId);
              const detailRow = props.linkInventory?.get(link.grantId);
              const reviewedDependents = detailRow?.dependents ?? null;
              const dependentIds = reviewedDependents
                ? reviewedDependents.map((dep) => dep.grantId).sort()
                : null;
              const dependentNames = reviewedDependents
                ? reviewedDependents.map(
                    (dep) => dep.recipientEmail ?? dep.recipientUserId ?? "Someone",
                  )
                : [];
              const multipleLinks = item.links.length > 1;
              const linkDetail = [
                levelWords(link.access),
                reviewedDependents && reviewedDependents.length > 0
                  ? `${reviewedDependents.length} ${reviewedDependents.length === 1 ? "person joined" : "people joined"}`
                  : null,
                multipleLinks ? `Link ${link.grantId.slice(-6)}` : null,
              ]
                .filter((part): part is string => part !== null)
                .join(" · ");
              const linkMenu: MenuEntry[] = [
                ...(target && share
                  ? [
                      {
                        id: "manage-link",
                        label: "Manage in Share…",
                        onSelect: () => share(target),
                      },
                    ]
                  : []),
                {
                  id: "end-link",
                  label: "End link…",
                  danger: true,
                  disabled: linkBusy,
                  testId: `sharing-link-end-${link.grantId}`,
                  onSelect: () => {
                    if (props.linkInventoryFailed) actions.retryLinkInventory?.();
                    actions.startEnd(linkKey);
                  },
                },
              ];
              return (
                <li
                  key={link.grantId}
                  data-testid="sharing-link"
                  className="flex flex-col gap-1 py-1"
                >
                  <div className="flex gap-2 px-2 py-1">
                    <span className="w-3 shrink-0" />
                    <span className="flex h-7 w-[18px] shrink-0 items-center justify-center">
                      <LinkMark />
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="flex min-w-0 items-center justify-end">
                        <span className="min-w-0 flex-1 truncate pr-1 text-[13px] leading-7 text-ink">
                          Anyone with the link
                        </span>
                        <span className="-mr-1 flex shrink-0">
                          <ShareOptionsMenu
                            label="Options for link"
                            items={linkMenu}
                            testId={`sharing-link-menu-${link.grantId}`}
                            width={ROW_MENU_WIDTH}
                          />
                        </span>
                      </span>
                      <span className={`${SECOND_LINE} text-muted`}>{linkDetail}</span>
                    </span>
                  </div>
                  {props.confirmKey === linkKey ? (
                    <ConfirmCard
                      testId="sharing-end-link"
                      words={
                        dependentNames.length > 0
                          ? `End ${multipleLinks ? `link ${link.grantId.slice(-6)}` : "this link"}? It stops working right away, and these people lose access through it: ${dependentNames.join(", ")}. Connected agents disconnect, and Undo does not reconnect them.`
                          : `End ${multipleLinks ? `link ${link.grantId.slice(-6)}` : "this link"}? It stops working right away. Connected agents disconnect, and Undo does not reconnect them.`
                      }
                      held={
                        dependentIds === null
                          ? props.linkInventoryPending
                            ? "Checking who joined through this link…"
                            : "dohc could not check who joined through this link."
                          : null
                      }
                      onRetryHeld={
                        dependentIds === null && !props.linkInventoryPending
                          ? (actions.retryLinkInventory ?? null)
                          : null
                      }
                      verb="End link"
                      running="Ending…"
                      busy={linkBusy}
                      onCancel={actions.cancelEnd}
                      onConfirm={() => {
                        if (dependentIds !== null) {
                          actions.endLink(link, subject.title, dependentIds);
                        }
                      }}
                    />
                  ) : null}
                </li>
              );
            })}
          </ul>
          {target && share ? (
            <div className="px-2">
              <UnderName chevron>
                <GhostButton
                  data-testid="sharing-open-share"
                  className="-ml-2 self-start"
                  onClick={() => share(target)}
                >
                  Open Share…
                </GhostButton>
              </UnderName>
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function EndedGrantedRow(props: {
  ended: EndedShare;
  waiting: WaitingChanges | undefined;
  confirmKey: string | null;
  busy: boolean;
  actions: SharingActions;
}) {
  const { group, first, subject, name } = props.ended;
  const { actions } = props;
  const damaged = first.status === "damaged";
  const confirmKey = endConfirmKey(group.shareId);
  const canEnd = endable(group);
  const people = [...new Set(group.rows.filter((row) => row.via !== "link").map(recipientOf))];
  const who =
    people.length > 0
      ? `With ${namesOf(people, "")}`
      : group.rows.some((row) => row.via === "link")
        ? "With anyone who had the link"
        : null;
  return (
    <li
      data-testid="sharing-granted-row"
      data-share-id={group.shareId}
      data-share-ids={group.shareId}
      data-status={first.status}
    >
      <div
        role="group"
        aria-label={[name, damaged ? "Damaged" : null, who].filter(Boolean).join(", ")}
        data-sharing-row-focus
        className={`${ROW} min-h-8 pl-7 hover:bg-hover dohc-focus-row`}
      >
        <div className={LINE}>
          <span className={MARK_COLUMN}>{subject.glyph}</span>
          <NameLine name={name} title={subject.title} className="h-5 flex-1 leading-5" />
          {canEnd ? (
            <span data-testid="sharing-granted-actions" className={ROW_MENU}>
              <MoreMenu
                label="Share actions"
                testId="sharing-granted-menu"
                width={ROW_MENU_WIDTH}
                items={[
                  {
                    label: "End share…",
                    onSelect: () => actions.startEnd(confirmKey),
                    disabled: props.busy,
                    danger: true,
                  },
                ]}
              />
            </span>
          ) : null}
        </div>
        {damaged || who ? (
          <UnderName chevron={false}>
            <span className={`${SECOND_LINE} flex flex-wrap items-center gap-y-1`}>
              {damaged ? <DamagedPill /> : null}
              {who ? (
                <span data-testid="sharing-row-who" className="line-clamp-2 min-w-0 wrap-anywhere">
                  {who}
                </span>
              ) : null}
            </span>
          </UnderName>
        ) : null}
      </div>
      {props.confirmKey === confirmKey && group.rows.some(endsOnEnd) ? (
        <ConfirmCard
          testId="sharing-end"
          words={endConfirmWords(group, props.waiting, {
            more: props.ended.unfinished,
            link: false,
            unseen: false,
          })}
          verb="End share"
          running="Ending…"
          busy={props.busy}
          onCancel={actions.cancelEnd}
          onConfirm={() => actions.end([group])}
        />
      ) : null}
    </li>
  );
}

// A mount's skipped changes, under its row: what the pulls skipped, then one
// Dismiss for all of them. The record stays, so the row's menu can show them
// again, and focus moves there.
function SkippedChanges(props: { mount: ShareMount; actions: SharingActions }) {
  const skipped = props.mount.skippedOps;
  if (!skipped) return null;
  return (
    <div className={`${CARD} text-[12px] text-warning`}>
      <ul className="m-0 flex min-w-0 list-none flex-col gap-0.5 p-0">
        {shareSkipNoticeLines(skipped, props.mount.granterEmail).map((line) => (
          <li
            key={line.kind}
            data-testid="sharing-skipped"
            data-kind={line.kind}
            className="flex items-start gap-1.5"
          >
            <TriangleAlert size={13} aria-hidden className="mt-0.5 shrink-0" />
            <span className="min-w-0 flex-1 leading-4" title={line.detail ?? line.text}>
              {line.text}
            </span>
          </li>
        ))}
      </ul>
      <SecondaryButton
        size="compact"
        className="self-end"
        data-testid="sharing-skipped-dismiss"
        aria-label="Dismiss skipped changes"
        onClick={(event) => {
          const row = event.currentTarget.closest("li");
          (
            row?.querySelector<HTMLElement>('[data-testid="sharing-received-menu"]') ??
            row?.querySelector<HTMLElement>('[data-testid="sharing-row-primary"]')
          )?.focus();
          props.actions.dismissSkips(props.mount);
        }}
      >
        Dismiss
      </SecondaryButton>
    </div>
  );
}

type RowAction = { label: string; onSelect: () => void };

function receivedActions(
  entry: ReceivedEntry,
  skipsHidden: boolean,
  actions: SharingActions,
): { primary: RowAction | null; menu: MoreMenuItem[] } {
  const { row, mount, shareId } = entry;
  const showSkips: MoreMenuItem[] =
    mount?.skippedOps && skipsHidden
      ? [{ label: "Show skipped changes", onSelect: () => actions.showSkips(shareId) }]
      : [];
  if (entry.ended) {
    const primary = mount
      ? {
          label: "Remove from workspace",
          onSelect: () =>
            row?.status === "removed" ? actions.clear(shareId, mount) : actions.unmount(mount),
        }
      : row?.status === "removed"
        ? { label: "Remove from list", onSelect: () => actions.clear(shareId, undefined) }
        : null;
    return { primary, menu: showSkips };
  }
  if (row?.selector?.kind === "workspace" && entry.active)
    return {
      primary: null,
      menu: [{ label: "Open", onSelect: () => actions.open(shareId, entry.subject.name) }],
    };
  const live = entry.files && entry.active;
  const openToEdit = actions.openToEdit;
  const files = row ? filesOf(row) : null;
  const editable =
    live &&
    openToEdit !== null &&
    row?.access === "edit" &&
    (files?.versionId === null || files?.versionId === "main");
  const add: RowAction | null =
    live && !mount ? { label: "Add to workspace", onSelect: () => actions.mount(shareId) } : null;
  return {
    primary: editable ? { label: "Open to edit", onSelect: () => openToEdit(shareId) } : add,
    menu: [
      ...(editable && add ? [add] : []),
      ...(mount
        ? [{ label: "Remove from workspace", onSelect: () => actions.unmount(mount) }]
        : []),
      ...showSkips,
      ...(live
        ? [
            {
              label: "Leave share…",
              onSelect: () => actions.startLeave(leaveConfirmKey(shareId)),
              danger: true,
            },
          ]
        : []),
    ],
  };
}

function ReceivedRow(props: {
  entry: ReceivedEntry;
  repeated: ReadonlySet<string>;
  skipsShown: boolean;
  confirming: boolean;
  busy: boolean;
  actions: SharingActions;
}) {
  const { entry, actions } = props;
  const { row, mount, subject, sender, shareId } = entry;
  const name = shownName(subject, props.repeated);
  const listedLive = entry.active ? row?.access : null;
  const copyRecord = mount ? (mount.damaged ? null : mount.access) : row?.access;
  const access = entry.ended ? null : (listedLive ?? copyRecord);
  const { primary, menu } = receivedActions(entry, !props.skipsShown, actions);
  const where =
    mount && !entry.ended
      ? access === "edit" || row?.access === "edit"
        ? "In this workspace as a read-only copy"
        : "In this workspace"
      : null;
  const from = entry.ended ? `From ${sender.name}` : null;
  const membership = row?.selector?.kind === "workspace" && entry.active ? row.selector : null;
  const role: Who | null = membership
    ? {
        text: membershipWho(membership.role, sender.name, access),
        title: membershipWho(membership.role, sender.full, access),
      }
    : null;
  const note = entry.removed
    ? [row?.removalMessage, mount ? "Your copy stays readable but will not update." : null]
        .filter(Boolean)
        .join(" ") || null
    : null;
  const noteId = `${useId()}-note`;
  const second = entry.damaged || from || role;
  return (
    <li data-testid="sharing-received-row" data-share-id={shareId} data-status={entry.status}>
      <div
        role="group"
        aria-label={[
          name,
          entry.damaged ? "Damaged" : null,
          access ? levelWords(access) : null,
          `from ${sender.name}`,
          where,
        ]
          .filter(Boolean)
          .join(", ")}
        aria-describedby={note ? noteId : undefined}
        data-sharing-row-focus
        className={`${ROW} min-h-8 hover:bg-hover dohc-focus-row ${entry.ended ? "pl-7" : ""}`}
      >
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-x-2">
          <span className={`${LINE} flex-1 basis-24`}>
            <span className={MARK_COLUMN}>{subject.glyph}</span>
            <NameLine
              name={name}
              title={subject.title}
              className={`h-5 flex-1 leading-5 ${entry.ended ? "" : "font-medium text-ink"}`}
            />
          </span>
          <span className="flex h-5 shrink-0 items-center gap-2">
            {access ? (
              <span data-testid="sharing-row-level" className={QUIET_LEVEL}>
                {levelWords(access)}
              </span>
            ) : null}
            {menu.length > 0 ? (
              <span data-testid="sharing-received-actions" className={ROW_MENU}>
                <MoreMenu
                  label="Share actions"
                  testId="sharing-received-menu"
                  items={menu.map((item) => ({
                    ...item,
                    disabled:
                      item.disabled || (props.busy && item.label !== "Show skipped changes"),
                  }))}
                  width={ROW_MENU_WIDTH}
                />
              </span>
            ) : entry.ended ? null : (
              <span aria-hidden className="-mr-2 size-6 shrink-0" />
            )}
          </span>
        </div>
        {second || where || note || primary ? (
          <UnderName chevron={false}>
            {second ? (
              <span className={`${SECOND_LINE} flex flex-wrap items-center gap-y-1`}>
                {entry.damaged ? <DamagedPill /> : null}
                {from || role ? (
                  <span
                    data-testid="sharing-row-who"
                    title={role ? role.title : `From ${sender.full}`}
                    className="line-clamp-2 min-w-0 wrap-anywhere"
                  >
                    {role ? role.text : from}
                  </span>
                ) : null}
              </span>
            ) : null}
            {where ? (
              <span
                data-testid="sharing-mounted"
                title={`shared-with-me/${mount!.label}`}
                className={`${SECOND_LINE} flex items-start gap-1`}
              >
                <FolderInput size={12} aria-hidden className="mt-0.5 shrink-0 text-subtle" />
                <span className="min-w-0 text-balance">{where}</span>
              </span>
            ) : null}
            {note ? (
              <span
                id={noteId}
                data-testid="sharing-row-note"
                className={`${SECOND_LINE} text-pretty`}
              >
                {note}
              </span>
            ) : null}
            {primary ? (
              <SecondaryButton
                size="row"
                data-testid="sharing-row-primary"
                className="mb-1 self-start"
                disabled={props.busy}
                onClick={primary.onSelect}
              >
                {primary.label}
              </SecondaryButton>
            ) : null}
          </UnderName>
        ) : null}
      </div>
      {mount && props.skipsShown ? <SkippedChanges mount={mount} actions={actions} /> : null}
      {props.confirming && entry.files && entry.active ? (
        <ConfirmCard
          testId="sharing-leave"
          words={`Leave this share? You lose access to ${subject.name}${
            mount ? ", and its folder leaves this workspace" : ""
          }. To regain access, ask ${sender.heading} to share it again.`}
          verb="Leave share"
          running="Leaving…"
          busy={props.busy}
          onCancel={actions.cancelEnd}
          onConfirm={() => actions.leave(shareId, mount)}
        />
      ) : null}
    </li>
  );
}

function SenderRows(props: { group: SenderGroup; children: ReactNode }) {
  const { sender } = props.group;
  const headingId = useId();
  return (
    <li data-testid="sharing-sender" data-sender={sender.key} className="not-first:mt-3">
      <h4
        id={headingId}
        title={sender.full}
        className="m-0 flex h-7 items-center gap-2 px-2 text-[12px] font-medium text-muted"
      >
        <ChatAvatar
          presentation={neutralPresentation}
          name={sender.heading}
          kind="human"
          size="strip"
        />
        <span className="min-w-0 truncate">{sender.heading}</span>
      </h4>
      <ul aria-labelledby={headingId} className="m-0 list-none p-0">
        {props.children}
      </ul>
    </li>
  );
}

function EndedGroup(props: {
  lane: SharingLane;
  count: number;
  open: boolean;
  onToggle: () => void;
  damaged?: number;
  children: ReactNode;
}) {
  const listId = useId();
  if (props.count === 0) return null;
  const damaged = props.damaged ?? 0;
  return (
    <div data-testid={`sharing-${props.lane}-ended`} className="mt-4">
      <button
        type="button"
        data-testid={`sharing-${props.lane}-ended-toggle`}
        aria-expanded={props.open}
        aria-controls={props.open ? listId : undefined}
        onClick={props.onToggle}
        className="dohc-focus-row flex h-7 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-[12px] font-medium text-muted transition-colors hover:bg-hover hover:text-ink"
      >
        <Chevron open={props.open} />
        Ended
        <span
          data-testid={`sharing-${props.lane}-ended-count`}
          className="text-[11px] font-normal tabular-nums"
        >
          {props.count}
        </span>
        {damaged > 0 ? (
          <span
            role="img"
            aria-label={damaged === 1 ? "1 damaged share" : `${damaged} damaged shares`}
            title={damaged === 1 ? "1 damaged share" : `${damaged} damaged shares`}
            className="flex text-danger"
          >
            <TriangleAlert size={12} aria-hidden />
          </span>
        ) : null}
      </button>
      {props.open ? (
        <ul id={listId} aria-label="Ended" className="m-0 list-none p-0">
          {props.children}
        </ul>
      ) : null}
    </div>
  );
}

/** Whether a mount's skipped changes show: unseen ones until dismissed, seen
 * ones once the row's menu asks for them. */
export function skipsShown(mount: ShareMount | undefined, view: SkipView): boolean {
  if (!mount?.skippedOps) return false;
  const skipped = mount.skippedOps;
  const state = view.get(mount.shareId);
  if (state === "shown") return true;
  // A change skipped after the Dismiss shows again on its own.
  return (
    hasUnacknowledgedShareSkips(skipped) &&
    !(typeof state === "number" && state >= skipped.generation)
  );
}

const LANES: ReadonlyArray<{ value: SharingLane; label: string; short: string }> = [
  { value: "granted", label: LANE.granted.label, short: LANE.granted.short },
  { value: "received", label: LANE.received.label, short: LANE.received.short },
];

// What a lane shows now, apart from its Ended group. "24+" while more can
// load, read as "24 or more shares".
function LaneCount(props: { lane: SharingLane; count: number; more: boolean }) {
  return (
    <span
      data-testid={`sharing-${props.lane}-count`}
      className="text-[11px] font-normal tabular-nums text-muted"
    >
      {props.more ? (
        <>
          <span aria-hidden>{props.count}+</span>
          <span className="sr-only">{props.count} or more shares</span>
        </>
      ) : (
        props.count
      )}
    </span>
  );
}

function LaneSwitch(props: {
  lane: SharingLane;
  onChange: (lane: SharingLane) => void;
  counts: Record<SharingLane, ReactNode>;
}) {
  const group = useRadioGroup({ value: props.lane, options: LANES, onChange: props.onChange });
  return (
    <div
      role="radiogroup"
      aria-label="Sharing"
      data-testid="sharing-lanes"
      onKeyDown={group.onKeyDown}
      className="sticky top-0 z-10 mx-2 mb-2 flex border-b border-line bg-panel"
    >
      {LANES.map((option, index) => (
        <button
          key={option.value}
          {...group.radio(index)}
          data-testid={`sharing-lane-${option.value}`}
          data-sharing-lane-focus={option.value}
          title={option.label}
          className={`flex h-11 min-w-0 flex-auto items-center justify-center gap-1.5 border-b-2 text-[13px] @max-[13rem]/shares:gap-0.5 @max-[13rem]/shares:text-xs ${props.lane === option.value ? "border-ink font-medium text-ink" : "border-transparent text-muted hover:text-ink"}`}
        >
          {option.value === "granted" ? (
            <ArrowUpRight aria-hidden size={16} className="shrink-0 @max-[14rem]/shares:hidden" />
          ) : (
            <ArrowDownLeft aria-hidden size={16} className="shrink-0 @max-[14rem]/shares:hidden" />
          )}
          <span className="sr-only">{option.label}</span>
          <span aria-hidden className="truncate">
            {option.short}
          </span>
          {props.counts[option.value]}
        </button>
      ))}
    </div>
  );
}

function Lane(props: {
  lane: SharingLane;
  view: SharingLaneView;
  setup: AccessSetup;
  actions: SharingActions;
  heading: ReactNode;
  empty: boolean;
  local?: ReactNode;
  ended?: ReactNode;
  children: ReactNode;
}) {
  const { lane, view, actions } = props;
  const words = LANE[lane];
  return (
    <section data-testid={`sharing-${lane}`} aria-label={words.label}>
      {props.heading}
      <div className="px-1 pb-1">
        {view.status === "loading" ? null : view.status === "failed" ? (
          <>
            <RetryRow testId={`sharing-${lane}-failed`} onRetry={() => actions.retry(lane)}>
              {words.failed}
            </RetryRow>
            {props.local}
          </>
        ) : (
          <div
            data-testid={`sharing-${lane}-answer`}
            data-freshness={view.answer.freshness}
            data-coverage={view.answer.coverage.kind}
          >
            {knownAnswer(view) === null ? (
              <>
                <AccessUnknown
                  testId={`sharing-${lane}`}
                  unexplained={words.unexplained}
                  signedOut={words.signedOut}
                  introduction={
                    props.empty ? (
                      <>
                        <div aria-hidden className="relative mb-2 flex h-20 items-center gap-2">
                          <span className="grid size-12 -translate-y-2 place-items-center rounded-full border border-line bg-bg text-muted">
                            <UserRound size={24} />
                          </span>
                          <span className="grid size-12 translate-y-2 place-items-center rounded-full bg-hue-teal text-bg">
                            <Users size={24} />
                          </span>
                          <span className="absolute left-1/2 grid size-7 -translate-x-1/2 -rotate-[25deg] place-items-center rounded-full bg-ink text-bg ring-[3px] ring-panel">
                            <Link2 size={16} />
                          </span>
                        </div>
                        {!props.heading ? (
                          <h3 className="m-0 font-serif text-xl tracking-tight text-ink">
                            {words.label}
                          </h3>
                        ) : null}
                      </>
                    ) : undefined
                  }
                  answer={view.answer}
                  setup={props.setup}
                  onRetry={() => actions.retry(lane)}
                />
                {props.local}
              </>
            ) : (
              <>
                <AccessChecked
                  testId={`sharing-${lane}-freshness`}
                  answer={view.answer}
                  scope={words.scope}
                />
                {props.empty ? (
                  <div className="flex py-4">
                    <EmptyState
                      data-testid={`sharing-${lane}-empty`}
                      picture={EMPTY_ART.shares}
                      title={words.empty}
                    />
                  </div>
                ) : (
                  props.children
                )}
                {view.answer.nextCursor === null ? null : "moreFailed" in view ? (
                  <RetryRow
                    testId={`sharing-${lane}-more-failed`}
                    onRetry={() => actions.more(lane, view.answer)}
                  >
                    {words.moreFailed}
                  </RetryRow>
                ) : (
                  <button
                    type="button"
                    data-testid={`sharing-${lane}-more`}
                    onClick={() => actions.more(lane, view.answer)}
                    className={`${ABOUT_ROW} dohc-focus-row h-7 cursor-pointer text-[12px] hover:bg-hover hover:text-ink`}
                  >
                    Show more
                  </button>
                )}
                {props.ended}
              </>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

/** The panel for answers already in hand. The states page draws it. */
export function SharingPanel(props: {
  workspaceId: string;
  // null in a shared view: someone else's workspace grants nothing from here.
  granted: SharingLaneView | null;
  received: SharingLaneView;
  grantedSetup: AccessSetup;
  receivedSetup: AccessSetup;
  conflictCount: number | null;
  waiting: ReadonlyMap<string, WaitingChanges>;
  notSentWhileOpen: readonly string[];
  mounts: readonly ShareMount[];
  skipView: SkipView;
  removedEndedCopies: RemovedEndedCopies;
  invitations: boolean;
  accessChanges: AccessChanges;
  linkInventory?: ReadonlyMap<string, RelayShareLinkRow> | null;
  linkInventoryFailed?: boolean;
  linkInventoryPending?: boolean;
  confirmKey: string | null;
  busyShareIds: ReadonlySet<string>;
  actions: SharingActions;
  focus?: SharingFocus | null;
  onFocused?: () => void;
  onLaneShown?: (lane: SharingLane) => void;
  initialLane?: SharingLane;
  initialOpen?: readonly string[];
  grantedRefreshing?: boolean;
  receivedRefreshing?: boolean;
}) {
  const { actions, focus, onFocused, onLaneShown } = props;
  const panel = useRef<HTMLDivElement>(null);
  const [chosen, setLane] = useState<SharingLane>(props.initialLane ?? "granted");
  const lane = props.granted ? chosen : "received";
  useEffect(() => {
    onLaneShown?.(lane);
  }, [lane, onLaneShown]);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set(props.initialOpen));
  const toggle = (key: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  const grantedView = props.granted;
  const granted = useMemo(() => {
    const known = grantedView && knownAnswer(grantedView);
    return listGranted(
      known?.rows ?? [],
      props.waiting,
      known != null && known.nextCursor !== null,
    );
  }, [grantedView, props.waiting]);
  const received = useMemo(
    () => listReceived(props.received, props.mounts, props.removedEndedCopies),
    [props.mounts, props.received, props.removedEndedCopies],
  );

  const focusView = focus ? (focus.lane === "granted" ? props.granted : props.received) : null;
  const focusRefreshing = focus
    ? focus.lane === "granted"
      ? props.grantedRefreshing === true
      : props.receivedRefreshing === true
    : false;
  const focusEnded =
    focus?.shareId != null &&
    (focus.lane === "granted"
      ? granted.ended.some((each) => each.group.shareId === focus.shareId)
      : received.ended.some((each) => each.shareId === focus.shareId));
  const endedOpen = focus ? open.has(endedGroupKey(focus.lane)) : false;
  const focusMoreRequested = useRef<{ focus: SharingFocus; cursors: Set<string> } | null>(null);
  const focusMoreFrom = useRef<SharingLaneView | null>(null);
  useEffect(() => {
    if (!focus || !focusView || focusView.status === "loading") return;
    if (lane !== focus.lane) {
      setLane(focus.lane);
      return;
    }
    if (focusEnded && !endedOpen) {
      setOpen((current) => new Set(current).add(endedGroupKey(focus.lane)));
      return;
    }
    const root = panel.current;
    const row =
      focus.shareId === null
        ? null
        : [
            ...(root?.querySelectorAll<HTMLElement>(`[data-testid="sharing-${focus.lane}-row"]`) ??
              []),
          ].find((element) =>
            (element.dataset.shareIds ?? element.dataset.shareId ?? "")
              .split(" ")
              .includes(focus.shareId!),
          );
    const rowTarget = row?.querySelector<HTMLElement>("[data-sharing-row-focus]");
    if (focus.shareId !== null && !rowTarget) {
      if (focusRefreshing) return;
      if (
        focusView.status === "ready" &&
        !("moreFailed" in focusView) &&
        focusView.answer.nextCursor !== null
      ) {
        const cursor = focusView.answer.nextCursor;
        const attempted =
          focusMoreRequested.current?.focus === focus
            ? focusMoreRequested.current.cursors
            : new Set<string>();
        if (!attempted.has(cursor)) {
          attempted.add(cursor);
          focusMoreRequested.current = { focus, cursors: attempted };
          focusMoreFrom.current = focusView;
          actions.more(focus.lane, focusView.answer);
          return;
        }
        if (focusMoreFrom.current === focusView) return;
      }
    }
    focusMoreRequested.current = null;
    const target =
      rowTarget ??
      root?.querySelector<HTMLElement>(`[data-sharing-lane-focus="${focus.lane}"]`) ??
      null;
    // A row that is not a control takes focus only for this jump, so a click never leaves it selected.
    if (rowTarget && rowTarget.tabIndex < 0) {
      rowTarget.tabIndex = -1;
      rowTarget.addEventListener("blur", () => rowTarget.removeAttribute("tabindex"), {
        once: true,
      });
    }
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: "nearest" });
    onFocused?.();
  }, [actions, endedOpen, focus, focusEnded, focusRefreshing, focusView, lane, onFocused]);

  const count = (which: SharingLane) => {
    const view = which === "granted" ? props.granted : props.received;
    const known = view && knownAnswer(view);
    if (!known) return null;
    return (
      <LaneCount
        lane={which}
        count={
          which === "granted" ? granted.items.filter((item) => !item.held).length : received.live
        }
        more={known.nextCursor !== null}
      />
    );
  };

  const receivedRow = (entry: ReceivedEntry) => (
    <ReceivedRow
      key={entry.key}
      entry={entry}
      repeated={received.repeated}
      skipsShown={skipsShown(entry.mount, props.skipView)}
      confirming={props.confirmKey === leaveConfirmKey(entry.shareId)}
      busy={props.busyShareIds.has(entry.shareId)}
      actions={actions}
    />
  );
  const senders =
    received.groups.length > 0 ? (
      <ul className="m-0 list-none p-0">
        {received.groups.map((group) => (
          <SenderRows key={group.sender.key} group={group}>
            {group.entries.map(receivedRow)}
          </SenderRows>
        ))}
      </ul>
    ) : null;
  const receivedEnded = (
    <EndedGroup
      lane="received"
      count={received.ended.length}
      open={open.has(endedGroupKey("received"))}
      onToggle={() => toggle(endedGroupKey("received"))}
    >
      {received.ended.map(receivedRow)}
    </EndedGroup>
  );

  return (
    <div
      ref={panel}
      data-testid="sharing-view"
      className="@container/shares min-h-0 flex-1 overflow-y-auto scroll-pt-12 pb-2 [&_:focus-visible]:-outline-offset-2"
    >
      {props.conflictCount !== null ? (
        <div
          data-testid="sharing-conflicts"
          className="mx-1 mb-2 flex min-h-10 items-center gap-2 rounded-md px-2 py-1.5 text-[13px]"
        >
          <TriangleAlert size={15} aria-hidden className="shrink-0 text-danger" />
          <span className="min-w-0 flex-1 leading-4 text-ink">
            {props.conflictCount > 1
              ? `${props.conflictCount} files changed on two machines`
              : "A file changed on two machines"}
          </span>
          <SecondaryButton
            size="compact"
            data-testid="sharing-conflicts-review"
            onClick={actions.reviewConflicts}
          >
            Review
          </SecondaryButton>
        </div>
      ) : null}
      {props.granted ? (
        <LaneSwitch
          lane={lane}
          onChange={setLane}
          counts={{ granted: count("granted"), received: count("received") }}
        />
      ) : null}
      {props.granted && lane === "granted" ? (
        <Lane
          lane="granted"
          view={props.granted}
          setup={props.grantedSetup}
          actions={actions}
          heading={null}
          empty={granted.items.length === 0 && granted.ended.length === 0}
          ended={
            <EndedGroup
              lane="granted"
              count={granted.ended.length}
              open={open.has(endedGroupKey("granted"))}
              onToggle={() => toggle(endedGroupKey("granted"))}
              damaged={granted.ended.filter((each) => each.first.status === "damaged").length}
            >
              {granted.ended.map((each) => (
                <EndedGrantedRow
                  key={each.group.shareId}
                  ended={each}
                  waiting={props.waiting.get(each.group.shareId)}
                  confirmKey={props.confirmKey}
                  busy={props.busyShareIds.has(each.group.shareId)}
                  actions={actions}
                />
              ))}
            </EndedGroup>
          }
        >
          {granted.items.length > 0 ? (
            <ul className="m-0 list-none p-0">
              {granted.items.map((item) => (
                <ItemRow
                  key={item.key}
                  item={item}
                  open={open.has(item.key)}
                  onToggle={() => toggle(item.key)}
                  workspaceId={props.workspaceId}
                  waitingByShare={props.waiting}
                  notSentWhileOpen={props.notSentWhileOpen}
                  accessChanges={props.accessChanges}
                  linkInventory={props.linkInventory ?? null}
                  linkInventoryFailed={props.linkInventoryFailed}
                  linkInventoryPending={props.linkInventoryPending}
                  confirmKey={props.confirmKey}
                  busyShareIds={props.busyShareIds}
                  invitations={props.invitations}
                  actions={actions}
                />
              ))}
            </ul>
          ) : null}
        </Lane>
      ) : null}
      {lane === "received" ? (
        <Lane
          lane="received"
          view={props.received}
          setup={props.receivedSetup}
          actions={actions}
          heading={
            props.granted ? null : (
              <h3
                tabIndex={-1}
                data-sharing-lane-focus="received"
                className="dohc-section-label m-0 flex h-6 items-center justify-between rounded-md px-3"
              >
                {LANE.received.label}
                {count("received")}
              </h3>
            )
          }
          empty={received.total === 0}
          local={
            <>
              {senders}
              {receivedEnded}
            </>
          }
          ended={receivedEnded}
        >
          {senders}
        </Lane>
      ) : null}
    </div>
  );
}

// One lane's read, held to the workspace it was asked for.
// A paced refresh carries main's next check, which resolves true when it ends.
type Refreshed = { checked: Promise<boolean> } | null;

function useSharingLane(
  workspaceId: string,
  lane: SharingLane,
  notices: AboutNotices,
  refresh: () => Promise<Refreshed>,
  options?: {
    sessionEpoch?: number;
    sessionChanging?: boolean;
    initialView?: SharingLaneView;
    preReadCached?: boolean;
    onSettled?: (view: SharingLaneView) => void;
  },
) {
  const sessionEpoch = options?.sessionEpoch ?? 0;
  const laneKey = `${workspaceId}\0${lane}\0${sessionEpoch}`;
  const read = useSectionRead<SharingLaneView>(
    laneKey,
    `sharing-${lane}`,
    notices,
    options?.initialView,
  );
  const { begin, cancel } = read;
  const [settledKey, setSettledKey] = useState<string | null>(null);
  const onSettledRef = useRef(options?.onSettled);
  onSettledRef.current = options?.onSettled;
  const sessionChangingRef = useRef(options?.sessionChanging === true);
  sessionChangingRef.current = options?.sessionChanging === true;
  const hasReadyViewRef = useRef(read.view.status === "ready");
  hasReadyViewRef.current = read.view.status === "ready";
  const preReadCached = options?.preReadCached === true;
  const load = useCallback(
    async (loadOptions: { refreshed?: Promise<Refreshed>; after?: AccessAnswer; asIs?: true }) => {
      if (sessionChangingRef.current) return;
      const request = begin();
      if (!request.current()) return;
      if (!loadOptions.after) setSettledKey(null);
      const readAccess = (cursor?: string) =>
        bridge().listSharingAccess({
          workspaceId,
          lane,
          ...(cursor ? { cursor } : {}),
        });
      let settledMain = false;
      try {
        if (
          loadOptions.refreshed &&
          !loadOptions.after &&
          preReadCached &&
          !hasReadyViewRef.current
        ) {
          void readAccess()
            .then((cached) => {
              if (
                !settledMain &&
                request.current() &&
                cached.freshness !== "unknown" &&
                cached.coverage.kind !== "unavailable"
              ) {
                const readyView: SharingLaneView = { status: "ready", answer: cached };
                request.fill(readyView);
                onSettledRef.current?.(readyView);
              }
            })
            .catch(() => undefined);
        }
        let checked: Promise<boolean> | null = null;
        if (loadOptions.refreshed) {
          checked = (await loadOptions.refreshed)?.checked ?? null;
          if (!request.current()) return;
        }
        const cursor = loadOptions.after?.nextCursor ?? undefined;
        const answer = await readAccess(cursor);
        // Main refuses a cursor from a listing that changed: read from the start.
        if (loadOptions.after && answer.coverage.kind === "unavailable") {
          settledMain = true;
          if (request.current()) void load({});
          return;
        }
        const settled: SharingLaneView = {
          status: "ready",
          answer: loadOptions.after
            ? appendAccessPage(loadOptions.after, answer)
            : checked && !loadOptions.asIs
              ? awaitingCheck(answer)
              : answer,
        };
        settledMain = true;
        if (request.current()) {
          request.settle(settled);
          onSettledRef.current?.(settled);
          if (!checked) setSettledKey(laneKey);
        }
        // As About's Access: when main's next check ends, read again in place.
        if (checked) {
          const changed = await checked;
          if (!request.current()) return;
          if (changed) void load({});
          else setSettledKey(laneKey);
        }
      } catch (error) {
        settledMain = true;
        const after = loadOptions.after;
        if (request.current()) setSettledKey(laneKey);
        request.fail(
          after ? { status: "ready", answer: after, moreFailed: true } : { status: "failed" },
          ipcErrorMessage(error, after ? LANE[lane].moreFailed : LANE[lane].failed),
          error,
          () => void load(after ? { after } : { refreshed: refresh() }),
        );
      }
    },
    [begin, lane, laneKey, preReadCached, refresh, workspaceId],
  );
  return { view: read.view, refreshing: settledKey !== laneKey, load, cancel };
}

export interface SharingSidebarSnapshot {
  workspaceId: string;
  cloudSessionEpoch: number;
  connection: string;
  sharesRevision: number;
  granted: SharingLaneView | null;
  received: SharingLaneView | null;
}

export function SharingView(props: {
  workspaceId: string;
  shareView: boolean;
  context: AccessContext;
  notices: AboutNotices;
  conflictCount: number | null;
  onReviewConflicts: () => void;
  proposals: readonly ShareProposalRow[];
  onReviewChanges: (proposalId: string) => void;
  mounts: readonly ShareMount[];
  // A mount was added or its record changed: the shell reads mounts again.
  onMountsChanged: () => void;
  onUnmount: (path: string) => Promise<void>;
  shareRemovals: ShareRemovalNotices;
  sharesRevision: number;
  reportError: (
    fallback: string,
    error: unknown,
    retry: () => void | false,
    identity?: string,
  ) => void;
  // What to focus once its lane answers, as Settings search asked.
  focus: SharingFocus | null;
  onFocused: () => void;
  // New notes the server has no file for until their open editor is left.
  notSentWhileOpen?: readonly string[];
  // Hands a membership the relay still states to the shell, which asks for a folder.
  onOpenMembership: (share: RelayShareReceivedRow) => void;
  // Shows this view on a row, after it closed too.
  onShowSharing: (target: SharingFocus) => void;
  // The view took the focus's open, so showing the view again doesn't repeat it.
  onOpenTaken: () => void;
  onShare?: (target: RelayShareTarget) => void;
  onOpenShare?: (share: OpenedShare) => void;
  cloudSession?: { epoch: number; changing: boolean; readyCount: number };
  cachedSharing?: SharingSidebarSnapshot | null;
  onSharingSnapshot?: (
    workspaceId: string,
    cloudSessionEpoch: number,
    lane: SharingLane,
    connection: string,
    sharesRevision: number,
    view: SharingLaneView,
  ) => void;
}) {
  const { workspaceId, context, focus, onShare, onOpenShare, onSharingSnapshot } = props;
  const { facts, openSyncSettings, connect, signIn } = context;
  const sessionEpoch = props.cloudSession?.epoch ?? 0;
  const sessionChanging = props.cloudSession?.changing ?? false;
  const sessionReadyCount = props.cloudSession?.readyCount ?? 0;
  const connection =
    typeof facts.cloud === "string"
      ? facts.cloud
      : `${facts.cloud.connected}:${facts.cloud.workspaceSynced}:${facts.cloud.workspaceSyncConnected}`;
  const connectionKey = `${connection}\0${sessionEpoch}\0${sessionReadyCount}`;
  const cachedSharing =
    props.cachedSharing?.workspaceId === workspaceId &&
    props.cachedSharing.cloudSessionEpoch === sessionEpoch &&
    (sessionChanging ||
      props.cachedSharing.connection === connection ||
      connection === "checking") &&
    props.cachedSharing.sharesRevision === props.sharesRevision
      ? props.cachedSharing
      : null;
  const sessionChangingRef = useRef(sessionChanging);
  sessionChangingRef.current = sessionChanging;
  // Mount-only, so StrictMode's replay sets it again before any async work answers.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const refresh = useCallback(async (): Promise<Refreshed> => {
    if (!mounted.current || sessionChangingRef.current) return null;
    const refreshed = await bridge()
      .requestAccessRefresh({ workspaceId, reason: "sharing-open" })
      .catch(() => undefined);
    if (!mounted.current || sessionChangingRef.current || refreshed?.status !== "paced") {
      return null;
    }
    // One wait for both lists.
    return {
      checked: bridge()
        .requestAccessRefresh({ workspaceId, reason: "sharing-open", wait: true })
        .then(
          () => true,
          () => false,
        ),
    };
  }, [workspaceId]);
  const granted = useSharingLane(workspaceId, "granted", props.notices, refresh, {
    sessionEpoch,
    sessionChanging,
    initialView: cachedSharing?.granted?.status === "ready" ? cachedSharing.granted : undefined,
    preReadCached: onSharingSnapshot !== undefined,
    onSettled: onSharingSnapshot
      ? (view) =>
          onSharingSnapshot(
            workspaceId,
            sessionEpoch,
            "granted",
            connection,
            props.sharesRevision,
            view,
          )
      : undefined,
  });
  const received = useSharingLane(workspaceId, "received", props.notices, refresh, {
    sessionEpoch,
    sessionChanging,
    initialView: cachedSharing?.received?.status === "ready" ? cachedSharing.received : undefined,
    preReadCached: onSharingSnapshot !== undefined,
    onSettled: onSharingSnapshot
      ? (view) =>
          onSharingSnapshot(
            workspaceId,
            sessionEpoch,
            "received",
            connection,
            props.sharesRevision,
            view,
          )
      : undefined,
  });
  const [confirmKey, setConfirmKey] = useState<string | null>(null);
  const confirmNow = useRef(confirmKey);
  confirmNow.current = confirmKey;
  const clearNotice = useContext(ShellNoticeClear);
  const [busyShareIds, setBusyShareIds] = useState<ReadonlySet<string>>(new Set());
  const busyNow = useRef(busyShareIds);
  const setBusy = (shareId: string, busy: boolean) => {
    const next = new Set(busyNow.current);
    if (busy) next.add(shareId);
    else next.delete(shareId);
    busyNow.current = next;
    setBusyShareIds(next);
  };
  const [openTarget, setOpenTarget] = useState<{
    workspaceId: string;
    shareId: string;
    name: string;
  } | null>(null);
  if (openTarget && openTarget.workspaceId !== workspaceId) setOpenTarget(null);
  const grantedKnown = !props.shareView ? knownAnswer(granted.view) : null;
  const hasGrantedLinks =
    grantedKnown?.rows.some(
      (row) =>
        row.kind === "share" &&
        row.status === "active" &&
        (row.via === "link" || row.via === "dependent"),
    ) ?? false;
  const linkInventoryQuery = useWorkspaceQuery(useWorkspaceSession(), {
    key: `${workspaceId}\0links\0${hasGrantedLinks ? 1 : 0}\0${grantedKnown?.checkedAtMs ?? 0}`,
    manual: !hasGrantedLinks,
    load: async (signal) => {
      const map = new Map<string, RelayShareLinkRow>();
      let cursor: string | undefined;
      for (let page = 0; page < 50; page += 1) {
        const listed = await bridge().listRelayShareLinks({
          workspaceId,
          ...(cursor ? { cursor } : {}),
        });
        if (signal.aborted || !listed || !Array.isArray(listed.links)) return map;
        for (const row of listed.links) map.set(row.grantId, row);
        if (!listed.nextCursor) break;
        cursor = listed.nextCursor;
      }
      return map;
    },
  });
  const linkInventory = hasGrantedLinks ? (linkInventoryQuery.value ?? null) : null;

  const opening = useWorkspaceQuery(useWorkspaceSession(), {
    key: `${workspaceId}\0${openTarget?.shareId ?? ""}`,
    manual: openTarget === null || openTarget.workspaceId !== workspaceId,
    load: async () => {
      if (!openTarget) return null;
      const found = await bridge().getRelayReceivedShare({ shareId: openTarget.shareId });
      if (!found.found)
        throw new Error(found.removed?.message ?? "This workspace is no longer shared with you.");
      if ("chats" in found) throw new Error("Join this from Chats.");
      return found.share;
    },
  });
  // Try again outlives the view, so it shows the view again to open the share.
  const { onOpenTaken } = props;
  useEffect(() => {
    if (!focus?.open || focus.shareId === null || focus.open.workspaceId !== workspaceId) return;
    setOpenTarget({ workspaceId, shareId: focus.shareId, name: focus.open.name });
    onOpenTaken();
  }, [focus, onOpenTaken, workspaceId]);
  const { onOpenMembership, onShowSharing, reportError } = props;
  useEffect(() => {
    if (!openTarget || openTarget.workspaceId !== workspaceId) return;
    if (opening.value) {
      setOpenTarget(null);
      onOpenMembership(opening.value);
    } else if (opening.error !== null) {
      setOpenTarget(null);
      reportError(`dohc could not open ${openTarget.name}.`, opening.error, () =>
        onShowSharing({
          lane: "received",
          shareId: openTarget.shareId,
          open: { workspaceId: openTarget.workspaceId, name: openTarget.name },
        }),
      );
    }
  }, [
    onOpenMembership,
    onShowSharing,
    openTarget,
    opening.error,
    opening.value,
    reportError,
    workspaceId,
  ]);
  const [skipView, setSkipView] = useState<SkipView>(new Map());
  const [removedEndedCopies, setRemovedEndedCopies] = useState<RemovedEndedCopies>(new Map());
  const [accessChanges, setAccessChanges] = useState<AccessChanges>({});
  const [changesFor, setChangesFor] = useState(workspaceId);
  if (changesFor !== workspaceId) {
    setChangesFor(workspaceId);
    setAccessChanges({});
  }
  const changesNow = useRef(accessChanges);
  changesNow.current = accessChanges;
  const changeAccess = (
    grantId: string,
    next: (held: AccessChange | undefined) => AccessChange,
  ) => {
    changesNow.current = { ...changesNow.current, [grantId]: next(changesNow.current[grantId]) };
    setAccessChanges(changesNow.current);
  };
  const writing = (grant: AccessShareRow) =>
    writeUnderWay(changesNow.current[grant.grantId], busyNow.current.has(grant.shareId));
  const unlessWriting = (grant: AccessShareRow, write: () => void) => (): void | false =>
    writing(grant) ? false : write();
  // Bumped when the view closes, so a late answer leaves the view's own state alone.
  const epoch = useRequestSequence([workspaceId]);
  const openLookups = useRequestSequence([workspaceId]);

  // Copy invitation hands out a browser invitation only once this server has
  // made one: the relay makes them only when its browser deployment is set
  // up. One probe per view open, for the first person who could have one;
  // only the answer's yes or no is kept, never the link.
  const [invitations, setInvitations] = useState(false);
  const probed = useRef(false);
  const grantedView = granted.view;
  useEffect(() => {
    if (sessionChanging || probed.current || grantedView.status !== "ready") return;
    const grant = grantedView.answer.rows.find(
      (row): row is AccessShareRow => row.kind === "share" && invitable(row),
    );
    if (!grant) return;
    // A started probe stands for the view's life; a lane reload does not ask again.
    probed.current = true;
    bridge()
      .getShareCopyDetails({ shareId: grant.shareId, grantId: grant.grantId })
      .then(
        (details) => {
          if (mounted.current)
            setInvitations(details.status === "active" && !!details.browserInvitationUrl);
        },
        () => undefined,
      );
  }, [grantedView, sessionChanging]);

  // As About's Access: ask main to check again when the view opens, and when
  // the server connection it was asked under changes.
  const refreshedUnder = useRef<string | null>(null);
  const loadGranted = granted.load,
    loadReceived = received.load;
  const cancelGranted = granted.cancel,
    cancelReceived = received.cancel;
  useEffect(() => {
    if (sessionChanging) return;
    const checking = connection === "checking";
    const refreshed = !checking && refreshedUnder.current !== connectionKey ? refresh() : undefined;
    if (!checking) refreshedUnder.current = connectionKey;
    if (!props.shareView) void loadGranted({ refreshed });
    void loadReceived({ refreshed });
    return () => {
      cancelGranted();
      cancelReceived();
    };
  }, [
    cancelGranted,
    cancelReceived,
    connection,
    connectionKey,
    loadGranted,
    loadReceived,
    props.shareView,
    refresh,
    sessionChanging,
  ]);
  const reconnects = props.context.reconnects;
  const readReconnects = useRef(reconnects);
  const fresh = (lane: { view: SharingLaneView; refreshing: boolean }) =>
    !lane.refreshing && lane.view.status === "ready" && lane.view.answer.freshness === "fresh";
  const readGranted = !props.shareView && !fresh(granted);
  const readReceived = !fresh(received);
  useEffect(() => {
    if (readReconnects.current === reconnects) return;
    readReconnects.current = reconnects;
    if (!readGranted && !readReceived) return;
    const refreshed = refresh();
    if (readGranted) void loadGranted({ refreshed, asIs: true });
    if (readReceived) void loadReceived({ refreshed, asIs: true });
  }, [loadGranted, loadReceived, readGranted, readReceived, reconnects, refresh]);
  // A share ended or came back while the view was open, from any surface or
  // from a Notices Try again or Undo.
  const readRevision = useRef(props.sharesRevision);
  useEffect(() => {
    if (readRevision.current === props.sharesRevision) return;
    readRevision.current = props.sharesRevision;
    if (!props.shareView) void loadGranted({ refreshed: refresh() });
  }, [loadGranted, props.shareView, props.sharesRevision, refresh]);

  const setupFor = useCallback(
    (lane: SharingLane): AccessSetup => ({
      reason: accessReasonForLane(facts, lane),
      openSyncSettings,
      connect: lane === "received" ? signIn : connect,
    }),
    [connect, facts, openSyncSettings, signIn],
  );
  const waiting = useMemo(() => waitingByShare(props.proposals), [props.proposals]);
  const closeConfirm = (key: string | null) =>
    setConfirmKey((confirming) => (confirming === key ? null : confirming));

  // An action's outcome reaches the shell even after the view closes; the
  // shell lives for one workspace. Only the view's own state checks `epoch`.
  async function endShare(group: ShareGroup): Promise<boolean> {
    if (!group.rows.some(endsOnEnd)) return true;
    const token = epoch.current();
    const subject = `the share of ${subjectOf(liveGrant(group)).title} with ${recipientsOf(group)}`;
    setBusy(group.shareId, true);
    try {
      const result = await bridge().revokeRelayShare({ shareId: group.shareId });
      // The shell counts the removal and its Undo; the open view reads again then.
      props.shareRemovals.removed({
        workspaceId,
        shareId: group.shareId,
        undo: result.undo,
        message: result.undo
          ? `Ended ${subject}.`
          : `${subject[0]!.toUpperCase()}${subject.slice(1)} has already ended.`,
        restoredMessage: `Restored ${subject}.`,
      });
      return true;
    } catch (cause) {
      props.shareRemovals.failed({
        workspaceId,
        message: `dohc could not end ${subject}.`,
        cause,
        retry: () => void endShare(group),
      });
      return false;
    } finally {
      if (epoch.isCurrent(token)) setBusy(group.shareId, false);
    }
  }

  async function end(shares: readonly ShareGroup[]) {
    const token = epoch.current();
    const asked = confirmNow.current;
    const ended = await Promise.all(shares.map(endShare));
    if (epoch.isCurrent(token) && ended.every(Boolean)) closeConfirm(asked);
  }

  async function endLink(
    link: AccessShareRow,
    title: string,
    expectedDependentGrantIds: readonly string[],
  ) {
    if (busyNow.current.has(link.shareId)) return;
    const token = epoch.current();
    const level =
      link.access !== null && link.access in SHARE_ACCESS_WORDS ? `${link.access} ` : "";
    const subject = `the ${level}link to ${title}`;
    setBusy(link.shareId, true);
    try {
      const result = await bridge().revokeRelayShareLink({
        workspaceId,
        shareId: link.shareId,
        grantId: link.grantId,
        expectedDependentGrantIds: [...expectedDependentGrantIds],
      });
      if (result.outcome === "dependents-changed") {
        if (epoch.isCurrent(token)) {
          closeConfirm(linkEndConfirmKey(link.grantId));
          void loadGranted({ refreshed: refresh() });
          void linkInventoryQuery.retry();
        }
        props.shareRemovals.failed({
          workspaceId,
          message: `Access through ${subject} changed. Check who has it, then try again.`,
          cause: new Error("The link's recipients changed before removal."),
        });
        return;
      }
      if (epoch.isCurrent(token)) {
        closeConfirm(linkEndConfirmKey(link.grantId));
        void loadGranted({ refreshed: refresh() });
        void linkInventoryQuery.retry();
      }
      props.shareRemovals.removed({
        workspaceId,
        shareId: link.shareId,
        undo: result.undo,
        message: `Ended ${subject}.`,
        restoredMessage: `Restored ${subject}.`,
      });
    } catch (cause) {
      props.shareRemovals.failed({
        workspaceId,
        message: `dohc could not end ${subject}.`,
        cause,
        retry: () => void endLink(link, title, expectedDependentGrantIds),
      });
    } finally {
      const next = new Set(busyNow.current);
      next.delete(link.shareId);
      busyNow.current = next;
      if (epoch.isCurrent(token)) setBusyShareIds(next);
    }
  }

  async function removePerson(grant: AccessShareRow, title: string) {
    if (writing(grant)) return;
    const token = epoch.current();
    const subject = removalSubject(grant, title);
    setBusy(grant.shareId, true);
    try {
      const result = await bridge().revokeRelayShareGrant({
        workspaceId,
        shareId: grant.shareId,
        grantId: grant.grantId,
      });
      props.shareRemovals.removed({
        workspaceId,
        shareId: grant.shareId,
        undo: result.undo,
        message: `Ended ${subject}.${grant.via === "dependent" ? " They can still open the link in a browser while it works." : ""}`,
        restoredMessage: `Restored ${subject}.`,
      });
    } catch (cause) {
      props.shareRemovals.failed({
        workspaceId,
        message: `dohc could not end ${subject}.`,
        cause,
        retry: unlessWriting(grant, () => void removePerson(grant, title)),
      });
    } finally {
      if (epoch.isCurrent(token)) setBusy(grant.shareId, false);
    }
  }

  async function retune(grant: AccessShareRow, access: ShareAccess, title: string) {
    if (writing(grant)) return;
    closeConfirm(accessConfirmKey(grant.grantId));
    const token = epoch.current();
    const identity = accessNoticeIdentity(grant.grantId);
    const turn = nextAccessChange(grant.grantId);
    changeAccess(grant.grantId, (held) => ({ asked: access, answered: held?.answered ?? null }));
    try {
      const changed = await bridge().retuneRelayShareGrant({
        workspaceId,
        shareId: grant.shareId,
        grantId: grant.grantId,
        access,
      });
      turn.succeeded();
      clearNotice?.(identity);
      if (!epoch.isCurrent(token)) return;
      changeAccess(grant.grantId, (held) => ({
        asked: null,
        answered:
          held?.answered && held.answered.generation > changed.generation
            ? held.answered
            : { access: changed.access, generation: changed.generation },
      }));
      void loadGranted({ refreshed: refresh() });
    } catch (cause) {
      if (epoch.isCurrent(token))
        changeAccess(grant.grantId, (held) => ({ asked: null, answered: held?.answered ?? null }));
      props.reportError(
        `dohc could not change ${recipientOf(grant)}'s access to ${title}.`,
        cause,
        unlessWriting(grant, () => void retune(grant, access, title)),
        identity,
      );
    }
  }

  async function receivedFiles(shareId: string) {
    const found = await bridge().getRelayReceivedShare({ shareId });
    if (!found.found)
      throw new NoLongerShared(found.removed?.message ?? "This item is no longer shared with you.");
    if ("chats" in found) throw new Error("Join this from Chats.");
    return found.share;
  }

  function receivedFailed(token: number, fallback: string, cause: unknown, retry: () => void) {
    const gone = cause instanceof NoLongerShared;
    props.reportError(gone ? cause.message : fallback, cause, retry);
    if (gone && epoch.isCurrent(token)) void loadReceived({ refreshed: refresh() });
  }

  async function mount(shareId: string) {
    const token = epoch.current();
    setBusy(shareId, true);
    try {
      const share = await receivedFiles(shareId);
      await bridge().mountShare({ workspaceId, shareCode: share.shareCode });
      props.onMountsChanged();
    } catch (cause) {
      receivedFailed(
        token,
        "dohc could not add this share to the workspace.",
        cause,
        () => void mount(shareId),
      );
    } finally {
      if (epoch.isCurrent(token)) setBusy(shareId, false);
    }
  }

  async function openToEdit(shareId: string, open: (share: OpenedShare) => void) {
    const token = epoch.current();
    const lookup = openLookups.next();
    const retry = () => void openToEdit(shareId, open);
    setBusy(shareId, true);
    try {
      const share = await receivedFiles(shareId);
      if (!openLookups.isCurrent(lookup)) return;
      if (!opensForLiveEditing(share)) {
        const message = "The owner changed your access to this share. It no longer opens to edit.";
        props.reportError(message, new Error(message), retry);
        void loadReceived({ refreshed: refresh() });
        return;
      }
      open({ shareId: share.shareId, shareCode: share.shareCode, liveEditing: true, share });
    } catch (cause) {
      if (openLookups.isCurrent(lookup))
        receivedFailed(token, "dohc could not open this share.", cause, retry);
    } finally {
      if (epoch.isCurrent(token)) setBusy(shareId, false);
    }
  }

  async function unmount(target: ShareMount) {
    const token = epoch.current();
    setBusy(target.shareId, true);
    if (target.ended)
      setRemovedEndedCopies((removed) => new Map(removed).set(target.shareId, Date.now()));
    try {
      await props.onUnmount(`shared-with-me/${target.label}`);
      if (target.ended && epoch.isCurrent(token)) void loadReceived({ refreshed: refresh() });
    } finally {
      if (epoch.isCurrent(token)) setBusy(target.shareId, false);
    }
  }

  async function leave(shareId: string, mounted: ShareMount | undefined, ended: boolean) {
    const token = epoch.current();
    setBusy(shareId, true);
    try {
      if (ended && mounted) await props.onUnmount(`shared-with-me/${mounted.label}`);
      const { left } = await bridge().leaveRelayShare({ shareId, ended });
      if (!ended && left && mounted) await props.onUnmount(`shared-with-me/${mounted.label}`);
      if (epoch.isCurrent(token)) {
        closeConfirm(leaveConfirmKey(shareId));
        void loadReceived({ refreshed: refresh() });
      }
    } catch (cause) {
      props.reportError(
        ended
          ? "dohc could not remove this share from your list."
          : "dohc could not leave this share.",
        cause,
        () => void leave(shareId, ended ? undefined : mounted, ended),
      );
    } finally {
      if (epoch.isCurrent(token)) setBusy(shareId, false);
    }
  }

  // A share that ended since the list was read has nothing to copy. The row
  // is stale, not the person's to fix: read the list again, copy nothing.
  async function copy(grant: AccessShareRow, what: CopyWhat): Promise<string | null> {
    const token = epoch.current();
    const details = await bridge().getShareCopyDetails({
      shareId: grant.shareId,
      grantId: grant.grantId,
    });
    // The view closed while main answered: hand out nothing, read nothing.
    if (!epoch.isCurrent(token)) return null;
    if (details.status === "ended") {
      void loadGranted({ refreshed: refresh() });
      return null;
    }
    if (what === "code") return details.shareCode;
    if (what === "canvas") return details.canvasInvitationUrl ?? details.shareCode;
    if (!details.browserInvitationUrl)
      throw new Error("This server does not support browser invitations.");
    return details.browserInvitationUrl;
  }

  // Dismissing marks the skipped changes seen and keeps the record, so the
  // row's menu can show them again.
  const setSkip = (shareId: string, state: SkipState | null) =>
    setSkipView((view) => {
      const next = new Map(view);
      if (state === null) next.delete(shareId);
      else next.set(shareId, state);
      return next;
    });
  async function dismissSkips(target: ShareMount) {
    const skipped = target.skippedOps;
    if (!skipped) return;
    const token = epoch.current();
    setSkip(target.shareId, skipped.generation);
    if (!hasUnacknowledgedShareSkips(skipped)) return;
    try {
      await bridge().dismissShareSkips({
        workspaceId,
        shareId: target.shareId,
        generation: skipped.generation,
      });
      props.onMountsChanged();
    } catch (cause) {
      if (epoch.isCurrent(token)) setSkip(target.shareId, null);
      props.reportError(
        "dohc could not dismiss the skipped changes.",
        cause,
        () => void dismissSkips(target),
      );
    }
  }

  const actions: SharingActions = {
    retry: (lane) =>
      void (lane === "granted" ? loadGranted : loadReceived)({ refreshed: refresh() }),
    more: (lane, answer) =>
      void (lane === "granted" ? loadGranted : loadReceived)({ after: answer }),
    reviewChanges: props.onReviewChanges,
    startEnd: setConfirmKey,
    cancelEnd: () => setConfirmKey(null),
    end: (shares) => void end(shares),
    endLink: (link, title, expectedDependentGrantIds) =>
      void endLink(link, title, expectedDependentGrantIds),
    retryLinkInventory: () => void linkInventoryQuery.retry(),
    removePerson,
    retune: (grant, access, title) => void retune(grant, access, title),
    share: onShare ?? null,
    mount: (shareId) => void mount(shareId),
    open: (shareId, name) => setOpenTarget({ workspaceId, shareId, name }),
    unmount: (target) => void unmount(target),
    openToEdit: onOpenShare ? (shareId) => void openToEdit(shareId, onOpenShare) : null,
    startLeave: setConfirmKey,
    leave: (shareId, mounted) => void leave(shareId, mounted, false),
    clear: (shareId, mounted) => void leave(shareId, mounted, true),
    copy,
    dismissSkips: (target) => void dismissSkips(target),
    showSkips: (shareId) => setSkip(shareId, "shown"),
    reviewConflicts: props.onReviewConflicts,
  };
  return (
    <SharingPanel
      workspaceId={workspaceId}
      granted={props.shareView ? null : granted.view}
      received={received.view}
      grantedSetup={setupFor("granted")}
      receivedSetup={setupFor("received")}
      conflictCount={props.conflictCount}
      waiting={waiting}
      notSentWhileOpen={props.notSentWhileOpen ?? []}
      mounts={props.mounts}
      skipView={skipView}
      removedEndedCopies={removedEndedCopies}
      invitations={invitations}
      accessChanges={accessChanges}
      linkInventory={linkInventory}
      linkInventoryFailed={hasGrantedLinks && linkInventoryQuery.error !== null}
      linkInventoryPending={hasGrantedLinks && linkInventoryQuery.pending}
      confirmKey={confirmKey}
      busyShareIds={openTarget ? new Set([...busyShareIds, openTarget.shareId]) : busyShareIds}
      actions={actions}
      focus={props.focus}
      onFocused={props.onFocused}
      onLaneShown={openLookups.next}
      grantedRefreshing={granted.refreshing}
      receivedRefreshing={received.refreshing}
    />
  );
}
