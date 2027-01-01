import { withErrorWords } from "../ipc/errorWords";
import { ipcErrorMessage } from "./ipcError";
import { ChevronDown, ChevronRight, Ellipsis, X } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  normalizeShareDiscussionBody,
  SHARE_DISCUSSION_BODY_CODE_POINT_LIMIT,
  SHARE_DISCUSSION_BODY_INPUT_BYTE_LIMIT,
} from "@dohc/security-contract/share-discussion";
import { utf8ByteLength } from "@dohc/live-session-contract/limits";
import { shareAccessRank } from "@dohc/security-contract/share-selector";
import type {
  CreateRelayShareLinkPayload,
  RelayShareDiscussionMessage,
  ShareAccess,
  RelayShareLinkDependent,
  RelayShareLinkIndependentGrant,
  RelayShareLinkRow,
} from "../ipc/bridgeContract";
import { useEscapeStep } from "./Overlay";
import type { RelayShareTarget } from "./RelayShareDialog";
import { bridge } from "./bridge";
import { normalizedPathSet } from "./path";
import type { ShareRemovalNotices, ShareUndo } from "./shell/useShareRemovalNotices";
import {
  AutomationShareNote,
  useAutomationShareCheck,
  type AutomationShare,
} from "./automationShareCheck";
import {
  DangerButton,
  FieldError,
  GhostButton,
  IconButton,
  PrimaryButton,
  SecondaryButton,
} from "./ui/controls";
import { Menu, MENU_SEPARATOR, type MenuEntry } from "./ui/Menu";
import { CopyButton, useCopy, type CopySecret } from "./ui/CopyButton";
import { agentLinkSetups } from "./agentLinkApps";
import {
  AGENT_ADDRESS_SECRET,
  LinkAgentsList,
  agentAddressFor,
  useLinkAgentDisconnects,
} from "./shareLinkAgents";
import {
  SHARE_ACCESS_WORDS,
  SHARE_ROW_INSET,
  ShareAccessLevel,
  ShareAccessMenu,
  ShareLinkRow,
  ShareSettingRow,
} from "./shareAccess";
import {
  isShareAccess,
  recipientOf,
  PersonAccessRow,
  PersonRemovalError,
  removePersonAccess,
  type AnsweredPerson,
  type ListedPerson,
} from "./sharePerson";
import { PendingState } from "./ui/PendingState";
import { REVEAL_MS, useShownAfter } from "./ui/useShownAfter";
import { useWorkspaceQuery } from "./workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "./workspace/workspaceSession";

// The relay keeps a sealed copy of each link for its owner, so Share can
// copy the same link again.
const SHARE_LINK_SECRET: CopySecret = {
  what: "the share link",
  again: "Open Share to copy it again.",
};
const LINK_WAS_RESET = "This link was reset since Share opened. Copy the new link.";
const LINK_ENDED = "This link has ended since Share opened.";
const AGENTS_DISCONNECT =
  "Agents connected through it are disconnected, and Undo does not reconnect them.";

// Only count a rejected draft. The relay checks bytes before normalization
// and counts Unicode code points after it.
function commentLimitMessage(draft: string) {
  const bytes = utf8ByteLength(draft);
  if (bytes > SHARE_DISCUSSION_BODY_INPUT_BYTE_LIMIT) {
    return `This comment uses ${bytes.toLocaleString("en-US")} bytes. Shorten it to ${SHARE_DISCUSSION_BODY_INPUT_BYTE_LIMIT.toLocaleString("en-US")} bytes or less.`;
  }
  const characters = Array.from(draft.normalize("NFC")).length;
  return `This comment has ${characters.toLocaleString("en-US")} characters. Shorten it to ${SHARE_DISCUSSION_BODY_CODE_POINT_LIMIT.toLocaleString("en-US")} characters or fewer.`;
}

export function linkRetuneLabels(
  widens: boolean,
  access: ShareAccess | undefined,
  previous: string | undefined,
) {
  if (access === "edit") return { action: "Turn on editing", pending: "Turning on editing…" };
  if (widens) return { action: "Turn on comments", pending: "Turning on comments…" };
  if (access === "view" && previous === "edit")
    return { action: "Turn off editing", pending: "Turning off editing…" };
  return access === "comment"
    ? { action: "Use Comment access", pending: "Changing access…" }
    : { action: "Turn off comments", pending: "Turning off comments…" };
}

type LinkConfirmation =
  | {
      kind: "reset";
      shareId: string;
      grantId: string;
    }
  | {
      kind: "end";
      shareId: string;
      grantId: string;
    }
  | {
      kind: "retune";
      shareId: string;
      grantId: string;
      access: ShareAccess;
    };

type LinkMutationBusy = {
  kind: LinkConfirmation["kind"];
  grantId: string;
};

// "check" and "retune" ask which automations a new link, or a link raised to
// Edit, would stop.
type LinkRequestBusy = "create" | "check" | "retune";

// A link made from another link's page: one with the same comments, or a
// separate share with its own.
type LinkDraft = "same" | "separate";

type MintedLinkResult = {
  grantId: string;
  url: string;
};
type MintedLink = MintedLinkResult & { access: string };

type LinkGroup = {
  shareId: string;
  rows: RelayShareLinkRow[];
};

type OwnerAppendIntent = {
  body: string;
  idempotencyKey: string;
};

type OwnerDiscussionState = {
  expanded: boolean;
  loaded: boolean;
  loading: boolean;
  paging: boolean;
  reconciliationPending: boolean;
  linkCommentsPaused: boolean;
  messages: RelayShareDiscussionMessage[];
  nextCursor: string | null;
  loadError: boolean;
  failedReadCursor: string | null;
  draft: string;
  appendIntent: OwnerAppendIntent | null;
  appendError: boolean;
};

type OwnerActivityControl = {
  workspaceId: string;
  shareId: string;
  scopeGeneration: number;
  revision: number;
  principalBlockedById: Map<string, boolean>;
  nextHold: number;
  retryAttempt: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
  pollId: string | null;
};

type OwnerMutationBusy = {
  shareId: string;
  actionKey: string;
};

type OwnerMutationError = OwnerMutationBusy & { message?: string };

type OwnerRemoval = { message: string; retry: () => void };

const OWNER_DISCUSSION_ACTIVITY_HOLD_MS = 30_000;
const OWNER_DISCUSSION_ACTIVITY_LIMIT = 100;
const OWNER_DISCUSSION_ACTIVITY_RETRY_BASE_MS = 250;
const OWNER_DISCUSSION_ACTIVITY_RETRY_MAX_MS = 5_000;

type OwnerConfirmation =
  | { kind: "delete"; shareId: string; messageId: string }
  | {
      kind: "block";
      shareId: string;
      messageId: string;
      principalId: string;
      name: string;
    }
  | {
      kind: "promote";
      shareId: string;
      grantId: string;
      parentGrantId: string;
      parentGeneration: number;
      name: string;
    };

type NamedRemoval = { shareId: string; grantId: string; name: string };

function newLinkReach(target: RelayShareTarget): string {
  const reach =
    target.kind === "version" ? "Shares this version as it is now." : "Includes files added later.";
  return `${reach} Your server can read what you share by link.`;
}

const FILES_ONLY = "Files and layout. The Room and lists stay out.";

const LINKS_BUSY = "Wait for the current change to finish.";
const waits = (busy: boolean) => (busy ? { disabled: true, description: LINKS_BUSY } : {});

function pathsEqual(left: readonly string[], right: readonly string[]): boolean {
  const normalizedLeft = normalizedPathSet(left);
  const normalizedRight = normalizedPathSet(right);
  return (
    normalizedLeft.length === normalizedRight.length &&
    normalizedLeft.every((path, index) => path === normalizedRight[index])
  );
}

function targetKeyOf(target: RelayShareTarget): string {
  return target.kind === "version"
    ? JSON.stringify(["version", target.versionId])
    : JSON.stringify(["paths", ...normalizedPathSet(target.paths)]);
}

/** One workspace's shares of one selection: what Share reads, and what its pending work belongs to. */
export function shareScope(workspaceId: string, target: RelayShareTarget): string {
  return JSON.stringify([workspaceId, targetKeyOf(target)]);
}

// The selection as the dialog names it, for notices about its shares.
export function targetLabel(target: RelayShareTarget): string {
  return target.kind === "version"
    ? `version "${target.versionName ?? target.versionId}"`
    : (target.label ?? target.paths.join(", "));
}

// Whether a share is of exactly what the dialog shares: the same version, or
// the same set of paths.
export function rowMatchesTarget(
  row: Pick<RelayShareLinkRow, "selector">,
  target: RelayShareTarget,
): boolean {
  if (row.selector === null) return false;
  return target.kind === "version"
    ? row.selector.versionId === target.versionId
    : row.selector.versionId === null && pathsEqual(row.selector.paths, target.paths);
}

function dependentGrantIds(row: RelayShareLinkRow): string[] {
  return row.dependents
    .map((dependent) => dependent.grantId)
    .sort((left, right) => left.localeCompare(right));
}

function groupLinksByShareId(rows: RelayShareLinkRow[]): LinkGroup[] {
  return [...Map.groupBy(rows, (row) => row.shareId)].map(([shareId, rows]) => ({ shareId, rows }));
}

function emptyOwnerDiscussion(): OwnerDiscussionState {
  return {
    expanded: false,
    loaded: false,
    loading: false,
    paging: false,
    reconciliationPending: false,
    linkCommentsPaused: false,
    messages: [],
    nextCursor: null,
    loadError: false,
    failedReadCursor: null,
    draft: "",
    appendIntent: null,
    appendError: false,
  };
}

function mergeDiscussionMessages(
  current: RelayShareDiscussionMessage[],
  incoming: RelayShareDiscussionMessage[],
): RelayShareDiscussionMessage[] | null {
  const merged = [...current];
  const byId = new Map(merged.map((message) => [message.messageId, message] as const));
  for (const message of incoming) {
    const existing = byId.get(message.messageId);
    if (existing === undefined) {
      byId.set(message.messageId, message);
      merged.push(message);
      continue;
    }
    if (!sameDiscussionMessageIdentity(existing, message)) return null;
    if (!existing.deleted && !message.deleted && existing.body !== message.body) {
      return null;
    }
    if (existing.deleted && !message.deleted) continue;
    const index = merged.indexOf(existing);
    merged[index] = message;
    byId.set(message.messageId, message);
  }
  return merged.sort(
    (left, right) =>
      left.createdAtMs - right.createdAtMs ||
      (left.messageId < right.messageId ? -1 : left.messageId > right.messageId ? 1 : 0),
  );
}

function sameDiscussionMessageIdentity(
  left: RelayShareDiscussionMessage,
  right: RelayShareDiscussionMessage,
): boolean {
  if (
    left.messageId !== right.messageId ||
    left.createdAtMs !== right.createdAtMs ||
    left.author.kind !== right.author.kind ||
    left.author.displayName !== right.author.displayName
  ) {
    return false;
  }
  if (left.author.kind === "named") return right.author.kind === "named";
  return (
    right.author.kind === "link" &&
    "moderation" in left &&
    "moderation" in right &&
    left.author.unverified === right.author.unverified &&
    left.moderation.linkGrantId === right.moderation.linkGrantId &&
    left.moderation.linkPrincipalId === right.moderation.linkPrincipalId
  );
}

function reconcileDiscussionWindowMessages(
  current: RelayShareDiscussionMessage[],
  incoming: RelayShareDiscussionMessage[],
): RelayShareDiscussionMessage[] | null {
  const authoritative = mergeDiscussionMessages([], incoming);
  if (authoritative === null) return null;
  const currentById = new Map(current.map((message) => [message.messageId, message] as const));
  const reconciled: RelayShareDiscussionMessage[] = [];
  for (const message of authoritative) {
    const existing = currentById.get(message.messageId);
    if (existing === undefined) {
      reconciled.push(message);
      continue;
    }
    const merged = mergeDiscussionMessages([existing], [message]);
    if (merged === null || merged.length !== 1) return null;
    reconciled.push(merged[0]!);
  }
  return reconciled;
}

function applyDiscussionPrincipalOverrides(
  messages: RelayShareDiscussionMessage[],
  blockedByPrincipal: ReadonlyMap<string, boolean>,
): RelayShareDiscussionMessage[] {
  if (blockedByPrincipal.size === 0) return messages;
  return messages.map((message) => {
    if (!("moderation" in message)) return message;
    const blocked = blockedByPrincipal.get(message.moderation.linkPrincipalId);
    return blocked === undefined
      ? message
      : {
          ...message,
          moderation: { ...message.moderation, blocked },
        };
  });
}

function lostAccess(dependents: readonly RelayShareLinkDependent[]): string {
  const [first, ...others] = dependents;
  if (first === undefined) return "";
  const more =
    others.length === 0 ? "" : ` and ${others.length} ${others.length === 1 ? "other" : "others"}`;
  return ` ${recipientOf(first)}${more} lost access through it.`;
}

const isActive = (row: RelayShareLinkRow) => row.status === "active";

function isDiscussionMutationAction(actionKey: string): boolean {
  return (
    actionKey === "pause" || actionKey.startsWith("delete:") || actionKey.startsWith("principal:")
  );
}

function isGrantMutationAction(actionKey: string): boolean {
  return actionKey.startsWith("promote:") || actionKey.startsWith("revoke:");
}

const shortDate = new Intl.DateTimeFormat(undefined, { dateStyle: "short" });
function DependentNames({ dependents }: { dependents: RelayShareLinkDependent[] }) {
  return dependents.map((dependent, index) => (
    <span key={dependent.grantId}>
      {index > 0 ? ", " : null}
      {dependent.recipientEmail ?? (
        <code className="font-mono text-[11px] text-ink">{dependent.recipientUserId}</code>
      )}
    </span>
  ));
}

function linkAccessOf(access: string): ShareAccess | null {
  return isShareAccess(access) ? access : null;
}

const AGENT_COPY_WORDS = { copied: "Copied for an agent" };
const LINK_ID_COPY_WORDS = { copied: "Copied link ID" };

type CopyAnswer = Pick<ReturnType<typeof useCopy>, "feedback" | "words" | "announcement">;
type VerifyLink = (() => Promise<boolean>) | undefined;

// Copies a link's text only while the server still has that link.
function useCurrentLink(verify: VerifyLink) {
  const [checking, setChecking] = useState(false);
  return {
    checking: useShownAfter(checking, REVEAL_MS),
    async ifCurrent(text: string | null): Promise<string | null> {
      if (!verify || text === null) return text;
      setChecking(true);
      try {
        return (await verify()) ? text : null;
      } finally {
        setChecking(false);
      }
    },
  };
}

function CopyStatus(props: { checking: boolean; answer: CopyAnswer | undefined }) {
  const { checking, answer } = props;
  return (
    <span
      className={`shrink-0 text-[12px] ${answer?.feedback === "failed" && !checking ? "text-danger" : "text-muted"}`}
    >
      {checking ? "Checking…" : answer?.feedback ? answer.words[answer.feedback] : null}
      <span role="status" aria-live="polite" className="sr-only">
        {answer?.announcement}
      </span>
    </span>
  );
}

function LinkCopy(props: { url: string; verify?: VerifyLink; copied?: CopyAnswer | undefined }) {
  const { url } = props;
  const { checking, ifCurrent } = useCurrentLink(props.verify);
  return (
    <>
      <CopyStatus checking={checking} answer={props.copied} />
      <CopyButton
        size="button"
        label="Copy link"
        getText={() => ifCurrent(url)}
        sensitive={SHARE_LINK_SECRET}
        testId="share-link-copy"
      />
    </>
  );
}

// What an agent needs to use a link, and the link's ID.
function LinkAgentMenu(props: { grantId: string; url: string | null; verify?: VerifyLink }) {
  const { url } = props;
  const [open, setOpen] = useState(false);
  const { checking, ifCurrent } = useCurrentLink(props.verify);
  const address = url === null ? null : agentAddressFor(url);
  const setups = address === null ? [] : agentLinkSetups(address, "dohc-share");
  const agentCopy = useCopy<string | null>({
    getText: (setupId) =>
      ifCurrent(
        setupId === null ? address : (setups.find((setup) => setup.id === setupId)?.text ?? null),
      ),
    words: AGENT_COPY_WORDS,
    sensitive: AGENT_ADDRESS_SECRET,
  });
  const idCopy = useCopy({ getText: () => props.grantId, words: LINK_ID_COPY_WORDS });
  const [lastCopy, setLastCopy] = useState<"agent" | "id">("agent");
  const copyAs = (kind: "agent" | "id", copied: Promise<void>) => {
    void copied.then(() => setLastCopy(kind));
  };
  const copyForAgent = (setupId: string | null) => copyAs("agent", agentCopy.copy(setupId));
  const items: MenuEntry[] = [
    ...(address === null
      ? []
      : [
          {
            id: "agent",
            label: "Copy agent address",
            testId: "share-link-agent-copy",
            onSelect: () => copyForAgent(null),
          },
          ...setups.map((setup) => ({
            id: `agent-${setup.id}`,
            label: `Copy ${setup.label.charAt(0).toLowerCase()}${setup.label.slice(1)}`,
            testId: `share-link-agent-apps-${setup.id}`,
            onSelect: () => copyForAgent(setup.id),
          })),
          MENU_SEPARATOR,
        ]),
    {
      id: "link-id",
      label: "Copy link ID",
      testId: "share-link-id-copy",
      onSelect: () => copyAs("id", idCopy.copy()),
    },
  ] as MenuEntry[];
  return (
    <>
      <CopyStatus checking={checking} answer={lastCopy === "id" ? idCopy : agentCopy} />
      <Menu
        label="Connect an agent"
        open={open}
        onOpenChange={setOpen}
        width={240}
        topLayer
        align="end"
        items={items}
        trigger={(trigger) => (
          <GhostButton {...trigger} className="-mr-2" data-testid="share-link-agents-menu">
            Connect
            <ChevronDown size={12} aria-hidden className="text-subtle" />
          </GhostButton>
        )}
      />
    </>
  );
}

const settingsId = (grantId: string) => `share-link-settings-${grantId}`;

function focusFirst(testIds: readonly string[]) {
  for (const testId of testIds) {
    const control = document.querySelector<HTMLElement>(`[data-testid=${JSON.stringify(testId)}]`);
    if (!control) continue;
    control.focus();
    return;
  }
}

function personOfGrant(grant: RelayShareLinkIndependentGrant): ListedPerson {
  return {
    shareId: grant.shareId,
    grantId: grant.grantId,
    name: recipientOf(grant),
    email: grant.recipientEmail,
    access: linkAccessOf(grant.access),
    generation: null,
  };
}

export function useRelayShareLinkPane(props: {
  workspaceId: string;
  target: RelayShareTarget;
  // False while sharing cannot work, such as before sync is set up: nothing
  // is read and nothing shows.
  visible: boolean;
  onClose: () => void;
  // Ending a link or a person's access is undoable for a while. The shell
  // shows that notice and holds the Undo, so it outlives this dialog; a
  // refused removal goes to the same shell with Try again.
  shareRemovals?: ShareRemovalNotices;
  // The shell's useDisconnectedLinkAgents set.
  disconnectedAgents?: ReadonlySet<string>;
  // What the dialog knows about the people who no longer depend on a link:
  // their access from the newest of the relay's answers and the Sharing
  // listing, kept by the rule the invited people follow.
  people: {
    answered: (listed: readonly ListedPerson[]) => ListedPerson[];
    changed: (person: AnsweredPerson) => void;
    removed: (grantId: string) => void;
  };
}): {
  content: ReactNode;
  // One link's own page, which takes the dialog's place while it is open.
  settings: { content: ReactNode; back: () => void; busy: boolean } | null;
  // The people who joined through these links, for the dialog's People list.
  people: ReactNode;
  // The grants of the people `people` lists.
  peopleGrantIds: ReadonlySet<string>;
  linkHolders: string;
  leavePage: () => void;
  close: () => void;
} {
  const agentDisconnects = useLinkAgentDisconnects(props.shareRemovals, props.disconnectedAgents);
  // End's count of the agents connected through a link, or null when it could not be read.
  const endAsk = useRef<{ row: RelayShareLinkRow; answer: (n: number | null) => void }>(null);
  const agentCheck = useWorkspaceQuery(useWorkspaceSession(), {
    key: "end-link-agents",
    manual: true,
    load: async (signal) => {
      const ask = endAsk.current;
      if (!ask) return;
      const { shareId, grantId } = ask.row;
      const page = await bridge()
        .listRelayShareLinkAgents({ workspaceId: props.workspaceId, shareId, grantId })
        .catch(() => null);
      if (!signal.aborted) ask.answer(page && page.agents.length);
    },
  });
  const [linkRequestBusy, setLinkRequestBusy] = useState<LinkRequestBusy | null>(null);
  const linkBusy = linkRequestBusy !== null;
  const [supportedLinkAccess, setSupportedLinkAccess] = useState<readonly ShareAccess[]>([
    "view",
    "comment",
  ]);
  const [preservesUrlOnWiden, setPreservesUrlOnWiden] = useState(false);
  const availableLinkAccess =
    props.target.kind === "version"
      ? supportedLinkAccess.filter((access) => access !== "edit")
      : supportedLinkAccess;
  const automationCheck = useAutomationShareCheck(props.workspaceId, props.target);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [linksReadOnce, setLinksReadOnce] = useState(false);
  // The link whose page is open, and the link being made from it.
  const [pageGrantId, setPageGrantId] = useState<string | null>(null);
  const [draft, setDraft] = useState<LinkDraft | null>(null);
  const [draftAccess, setDraftAccess] = useState<ShareAccess>("view");
  const [newMenuOpen, setNewMenuOpen] = useState(false);
  // Every link but the first opens from one line.
  const [moreOpen, setMoreOpen] = useState(false);
  // The share whose link shows, kept while it has a working link, and the
  // link of it that shows, kept while it works.
  const shownShareId = useRef<string | null>(null);
  const shownGrantId = useRef<string | null>(null);
  // Links whose last change may have landed without its answer: no URL
  // shows for them until the list reads again.
  const [unsureUrls, setUnsureUrls] = useState<ReadonlySet<string>>(() => new Set());
  // Where focus goes once a render has it: a new link's Copy link, or the
  // first control named. A new link shows first on its own and then in its
  // row, so its focus follows it there.
  const focusAfterRender = useRef<
    | { kind: "copy"; grantId: string; shown: boolean }
    | { kind: "control"; testIds: readonly string[] }
    | { kind: "undo"; grantId: string }
    | null
  >(null);
  useLayoutEffect(() => {
    const target = focusAfterRender.current;
    if (target === null) return;
    if (!props.visible) {
      focusAfterRender.current = null;
      return;
    }
    const focused = document.activeElement;
    const nowhere = !focused || focused.querySelector("#share-links") !== null;
    if (target.kind === "undo") {
      focusAfterRender.current = null;
      if (!nowhere && !focused.closest("#share-links")) return;
      focusFirst([`share-link-undo-${target.grantId}`, "share-link-create", "share-links-more"]);
      return;
    }
    if (target.kind === "control") {
      focusAfterRender.current = null;
      focusFirst(target.testIds);
      return;
    }
    const boxes = [...document.querySelectorAll<HTMLElement>("[data-link-url-for]")].filter(
      (box) => box.dataset.linkUrlFor === target.grantId,
    );
    const inRow = boxes.find((box) => box.closest("article") !== null);
    const copy = (inRow ?? boxes[0])?.querySelector<HTMLElement>('[data-testid="share-link-copy"]');
    if (!copy) return;
    // Once the link has shown, focus moves only if it was left nowhere.
    if ((!target.shown || nowhere) && focused !== copy) copy.focus();
    focusAfterRender.current = inRow ? null : { ...target, shown: true };
  });
  const [minted, setMinted] = useState<MintedLink | null>(null);
  const mintCopied = useRef<(MintedLinkResult & { again: boolean }) | null>(null);
  const mintCopy = useCopy<string>({
    getText: async (grantId) => {
      const mint = mintCopied.current;
      if (mint?.grantId !== grantId) return null;
      const again = mint.again;
      mint.again = true;
      return !again || (await verifyLink(mint.grantId, mint.url)) ? mint.url : null;
    },
    sensitive: SHARE_LINK_SECRET,
  });
  const [undos, setUndos] = useState<ReadonlyMap<string, ShareUndo>>(() => new Map());
  useEffect(() => {
    if (undos.size === 0) return;
    const next = Math.min(...[...undos.values()].map((undo) => undo.until));
    const timer = setTimeout(() => {
      const now = Date.now();
      const focused = document.activeElement?.getAttribute("data-testid");
      const leaving = [...undos].filter(([, undo]) => undo.until <= now);
      if (leaving.some(([grantId]) => focused === `share-link-undo-${grantId}`))
        focusFirst(["share-link-create", "share-link-copy", "share-links-more"]);
      setUndos((current) => new Map([...current].filter(([, undo]) => undo.until > now)));
    }, next - Date.now());
    return () => clearTimeout(timer);
  }, [undos]);
  const [links, setLinks] = useState<RelayShareLinkRow[]>([]);
  // A read of the links that changes them reads each link's agents again. A
  // list reads once when it mounts.
  const [linksRevision, setLinksRevision] = useState(0);
  const linksKey = useRef<string | null>(null);
  const [linksLoading, setLinksLoading] = useState(false);
  const [linksError, setLinksError] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<LinkConfirmation | null>(null);
  const [mutationBusy, setMutationBusy] = useState<LinkMutationBusy | null>(null);
  const endingShown = useShownAfter(mutationBusy?.kind === "end", REVEAL_MS);
  const [lifecycleError, setLifecycleError] = useState<string | null>(null);
  const [ownerDiscussionByShareId, setOwnerDiscussionByShareId] = useState<
    Record<string, OwnerDiscussionState>
  >({});
  const [independentGrants, setIndependentGrants] = useState<RelayShareLinkIndependentGrant[]>([]);
  const [ownerAppendBusy, setOwnerAppendBusy] = useState<string | null>(null);
  const [ownerMutationBusy, setOwnerMutationBusy] = useState<OwnerMutationBusy | null>(null);
  const [ownerMutationError, setOwnerMutationError] = useState<OwnerMutationError | null>(null);
  const [ownerConfirmation, setOwnerConfirmation] = useState<OwnerConfirmation | null>(null);
  const linkScopeGeneration = useRef(0);
  const latestMintRequest = useRef(0);
  const latestInventoryRequest = useRef(0);
  const latestRead = useRef<Promise<RelayShareLinkRow[] | null>>(Promise.resolve(null));
  const latestMutationRequest = useRef(0);
  const latestDiscussionRequestByShareId = useRef(new Map<string, number>());
  const activeFullDiscussionRequestByShareId = useRef(new Map<string, symbol>());
  const pendingDiscussionReconciliationByShareId = useRef(new Set<string>());
  const ownerActivityByShareId = useRef(new Map<string, OwnerActivityControl>());
  const ownerDiscussionMessagesByShareId = useRef(new Map<string, RelayShareDiscussionMessage[]>());
  const expandedOwnerShareIdsRef = useRef(new Set<string>());
  const latestOwnerAppendRequest = useRef(0);
  const latestOwnerMutationRequest = useRef(0);
  const activeOwnerAppendShareId = useRef<string | null>(null);
  const activeOwnerMutationShareId = useRef<string | null>(null);
  const eligibleShareIdsRef = useRef<Set<string>>(new Set());

  const targetKey = targetKeyOf(props.target);
  const linkScope = shareScope(props.workspaceId, props.target);

  const visibleLinks = useMemo(() => {
    const readable = links.filter((row) => rowMatchesTarget(row, props.target));
    return [
      ...readable.filter((row) => row.status === "active"),
      ...readable.filter((row) => row.status === "revoked"),
      ...links.filter((row) => row.selector === null && row.status === "active"),
    ];
  }, [links, targetKey]);

  const visibleLinkGroups = useMemo(() => groupLinksByShareId(visibleLinks), [visibleLinks]);
  const activeRootGrantShareIds = useMemo(
    () => new Set(independentGrants.map((grant) => grant.shareId)),
    [independentGrants],
  );
  const eligibleShareIds = useMemo(
    () =>
      new Set(
        visibleLinkGroups
          .filter(
            (group) =>
              group.rows.some((row) => rowMatchesTarget(row, props.target)) &&
              (group.rows.some((row) => row.status === "active") ||
                activeRootGrantShareIds.has(group.shareId)),
          )
          .map((group) => group.shareId),
      ),
    [activeRootGrantShareIds, targetKey, visibleLinkGroups],
  );
  const eligibleShareIdsKey = JSON.stringify([...eligibleShareIds].sort());

  const confirmationRow = confirmation
    ? (visibleLinks.find(
        (row) =>
          row.status === "active" &&
          row.shareId === confirmation.shareId &&
          row.grantId === confirmation.grantId,
      ) ?? null)
    : null;
  const narrowerDependents =
    confirmation?.kind === "retune"
      ? (confirmationRow?.dependents.filter(
          (dependent) => shareAccessRank(dependent.access) > shareAccessRank(confirmation.access),
        ) ?? [])
      : [];
  const confirmationWidens =
    confirmation?.kind === "retune" &&
    confirmationRow !== null &&
    shareAccessRank(confirmation.access) > shareAccessRank(confirmationRow.access);
  const retuneLabels = linkRetuneLabels(
    confirmationWidens,
    confirmation?.kind === "retune" ? confirmation.access : undefined,
    confirmationRow?.access,
  );
  const confirmationActionLabel =
    confirmation?.kind === "reset"
      ? "Reset link"
      : confirmation?.kind === "end"
        ? "End link"
        : retuneLabels.action;
  const confirmationPendingLabel =
    confirmation?.kind === "reset"
      ? "Resetting…"
      : confirmation?.kind === "end"
        ? "Ending…"
        : retuneLabels.pending;
  // Ending or resetting a link retires its credential; widening grants broader
  // access to everyone holding the link (and rotates on older servers).
  const LinkConfirm =
    confirmation?.kind === "reset" || confirmation?.kind === "end" || confirmationWidens
      ? DangerButton
      : PrimaryButton;
  // Making access independent grants; the other three take something away.
  const OwnerConfirm = ownerConfirmation?.kind === "promote" ? SecondaryButton : DangerButton;

  function retireLinkScope() {
    stopAllOwnerActivity();
    linkScopeGeneration.current += 1;
    latestMintRequest.current += 1;
    latestInventoryRequest.current += 1;
    latestMutationRequest.current += 1;
    latestDiscussionRequestByShareId.current.clear();
    clearOwnerDiscussionPriority();
    latestOwnerAppendRequest.current += 1;
    latestOwnerMutationRequest.current += 1;
    activeOwnerAppendShareId.current = null;
    activeOwnerMutationShareId.current = null;
    eligibleShareIdsRef.current = new Set();
    expandedOwnerShareIdsRef.current = new Set();
    ownerDiscussionMessagesByShareId.current.clear();
  }

  useLayoutEffect(() => {
    setLinkRequestBusy(null);
    setPreservesUrlOnWiden(false);
    setMoreOpen(false);
    setPageGrantId(null);
    setDraft(null);
    setDraftAccess("view");
    setLinksReadOnce(false);
    setSupportedLinkAccess(["view", "comment"]);
    setLinkError(null);
    setMinted(null);
    mintCopied.current = null;
    setUndos(new Map());
    setUnsureUrls(new Set());
    focusAfterRender.current = null;
    setLinks([]);
    linksKey.current = null;
    setLinksLoading(false);
    setLinksError(null);
    setConfirmation(null);
    setMutationBusy(null);
    setLifecycleError(null);
    setOwnerDiscussionByShareId({});
    setIndependentGrants([]);
    setOwnerAppendBusy(null);
    setOwnerMutationBusy(null);
    setOwnerMutationError(null);
    setOwnerConfirmation(null);

    return retireLinkScope;
  }, [linkScope]);

  useLayoutEffect(() => {
    if (!props.visible) return;
    const scopeGeneration = linkScopeGeneration.current;
    void refreshLinks(scopeGeneration);
    return () => {
      stopAllOwnerActivity();
      latestInventoryRequest.current += 1;
      for (const shareId of latestDiscussionRequestByShareId.current.keys())
        nextDiscussionRequest(shareId);
      clearOwnerDiscussionPriority();
      clearAllOwnerDiscussionPendingState();
      latestOwnerAppendRequest.current += 1;
      latestOwnerMutationRequest.current += 1;
      activeOwnerAppendShareId.current = null;
      activeOwnerMutationShareId.current = null;
      eligibleShareIdsRef.current = new Set();
      setOwnerAppendBusy(null);
      setOwnerMutationBusy(null);
      setOwnerConfirmation(null);
    };
  }, [linkScope, props.visible]);

  useLayoutEffect(() => {
    if (!props.visible) return;
    const nextEligible = new Set(eligibleShareIds);
    const previousEligible = eligibleShareIdsRef.current;
    eligibleShareIdsRef.current = nextEligible;
    // Setup clears eligibility while keeping open discussions and drafts.
    // A link can end in the meantime, so retire its discussion before Undo.
    for (const shareId of Object.keys(ownerDiscussionByShareId)) {
      if (!nextEligible.has(shareId)) {
        invalidateDiscussionRequest(shareId);
        expandedOwnerShareIdsRef.current.delete(shareId);
        ownerDiscussionMessagesByShareId.current.delete(shareId);
        stopOwnerActivity(shareId);
      } else if (!previousEligible.has(shareId) && expandedOwnerShareIdsRef.current.has(shareId)) {
        void refreshOwnerDiscussion(shareId);
      }
    }
    if (
      activeOwnerAppendShareId.current !== null &&
      !nextEligible.has(activeOwnerAppendShareId.current)
    ) {
      latestOwnerAppendRequest.current += 1;
      activeOwnerAppendShareId.current = null;
    }
    if (
      activeOwnerMutationShareId.current !== null &&
      !nextEligible.has(activeOwnerMutationShareId.current)
    ) {
      latestOwnerMutationRequest.current += 1;
      activeOwnerMutationShareId.current = null;
    }
    setOwnerAppendBusy((current) =>
      current !== null && !nextEligible.has(current) ? null : current,
    );
    setOwnerMutationBusy((current) =>
      current !== null && !nextEligible.has(current.shareId) ? null : current,
    );
    setOwnerConfirmation((current) =>
      current !== null && !nextEligible.has(current.shareId) ? null : current,
    );
    setOwnerMutationError((current) =>
      current !== null && !nextEligible.has(current.shareId) ? null : current,
    );
    setOwnerDiscussionByShareId((current) =>
      Object.fromEntries(Object.entries(current).filter(([shareId]) => nextEligible.has(shareId))),
    );
  }, [eligibleShareIdsKey, props.visible]);

  function isCurrentLinkScope(scopeGeneration: number): boolean {
    return linkScopeGeneration.current === scopeGeneration;
  }

  function isCurrentOwnerRequest(
    scopeGeneration: number,
    requestId: number,
    latestRequest: { current: number },
    shareId: string,
  ): boolean {
    return (
      isCurrentLinkScope(scopeGeneration) &&
      latestRequest.current === requestId &&
      eligibleShareIdsRef.current.has(shareId)
    );
  }

  function nextDiscussionRequest(shareId: string): number {
    const requestId = (latestDiscussionRequestByShareId.current.get(shareId) ?? 0) + 1;
    latestDiscussionRequestByShareId.current.set(shareId, requestId);
    return requestId;
  }

  function clearOwnerDiscussionPriority(shareId?: string) {
    if (shareId === undefined) {
      activeFullDiscussionRequestByShareId.current.clear();
      pendingDiscussionReconciliationByShareId.current.clear();
      return;
    }
    activeFullDiscussionRequestByShareId.current.delete(shareId);
    pendingDiscussionReconciliationByShareId.current.delete(shareId);
  }

  function clearAllOwnerDiscussionPendingState() {
    setOwnerDiscussionByShareId((current) =>
      Object.fromEntries(
        Object.entries(current).map(([shareId, state]) => [
          shareId,
          {
            ...state,
            loading: false,
            paging: false,
            reconciliationPending: false,
            appendError: state.appendIntent !== null,
          },
        ]),
      ),
    );
  }

  function invalidateDiscussionRequest(shareId: string) {
    clearOwnerDiscussionPriority(shareId);
    nextDiscussionRequest(shareId);
  }

  function isCurrentDiscussionRequest(
    scopeGeneration: number,
    requestId: number,
    shareId: string,
  ): boolean {
    return (
      isCurrentLinkScope(scopeGeneration) &&
      latestDiscussionRequestByShareId.current.get(shareId) === requestId &&
      eligibleShareIdsRef.current.has(shareId)
    );
  }

  function updateOwnerDiscussion(
    shareId: string,
    update: (current: OwnerDiscussionState) => OwnerDiscussionState,
  ) {
    setOwnerDiscussionByShareId((current) => ({
      ...current,
      [shareId]: update(current[shareId] ?? emptyOwnerDiscussion()),
    }));
  }

  function stopOwnerActivity(shareId: string) {
    const control = ownerActivityByShareId.current.get(shareId);
    if (!control) return;
    ownerActivityByShareId.current.delete(shareId);
    if (control.retryTimer !== null) clearTimeout(control.retryTimer);
    if (control.pollId !== null) {
      void bridge()
        .cancelRelayShareDiscussionActivity({ pollId: control.pollId })
        .catch(() => undefined);
    }
  }

  function stopAllOwnerActivity() {
    for (const shareId of [...ownerActivityByShareId.current.keys()]) {
      stopOwnerActivity(shareId);
    }
  }

  function isCurrentOwnerActivity(control: OwnerActivityControl, pollId?: string): boolean {
    return (
      isCurrentLinkScope(control.scopeGeneration) &&
      control.workspaceId === props.workspaceId &&
      ownerActivityByShareId.current.get(control.shareId) === control &&
      eligibleShareIdsRef.current.has(control.shareId) &&
      expandedOwnerShareIdsRef.current.has(control.shareId) &&
      (pollId === undefined || control.pollId === pollId)
    );
  }

  function scheduleOwnerActivityRetry(control: OwnerActivityControl) {
    if (!isCurrentOwnerActivity(control)) return;
    const delay = Math.min(
      OWNER_DISCUSSION_ACTIVITY_RETRY_MAX_MS,
      OWNER_DISCUSSION_ACTIVITY_RETRY_BASE_MS * 2 ** control.retryAttempt,
    );
    control.retryAttempt += 1;
    control.retryTimer = setTimeout(() => {
      control.retryTimer = null;
      if (isCurrentOwnerActivity(control)) void pollOwnerActivity(control);
    }, delay);
  }

  async function pollOwnerActivity(control: OwnerActivityControl) {
    if (!isCurrentOwnerActivity(control)) return;
    const pollId = crypto.randomUUID();
    control.pollId = pollId;
    try {
      const result = await bridge().pollRelayShareDiscussionActivity({
        workspaceId: control.workspaceId,
        shareId: control.shareId,
        since: control.revision,
        hold: control.nextHold,
        limit: OWNER_DISCUSSION_ACTIVITY_LIMIT,
        pollId,
      });
      if (!isCurrentOwnerActivity(control, pollId)) return;
      if (
        result.cursorRevision < control.revision ||
        (result.hasMore && result.cursorRevision <= control.revision)
      ) {
        throw new Error("Invalid discussion activity cursor");
      }
      const principalBlockedById = new Map(control.principalBlockedById);
      for (const principal of result.principals) {
        principalBlockedById.set(principal.principalId, principal.blocked);
      }

      const mergedMessages = mergeDiscussionMessages(
        ownerDiscussionMessagesByShareId.current.get(control.shareId) ?? [],
        result.messages,
      );
      if (mergedMessages === null) {
        throw new Error("Invalid discussion activity messages");
      }
      const messages = applyDiscussionPrincipalOverrides(mergedMessages, principalBlockedById);
      control.principalBlockedById = principalBlockedById;
      ownerDiscussionMessagesByShareId.current.set(control.shareId, messages);

      updateOwnerDiscussion(control.shareId, (current) => {
        if (!isCurrentOwnerActivity(control) || !current.expanded) {
          return current;
        }
        return {
          ...current,
          linkCommentsPaused: result.linkCommentsPaused,
          messages,
        };
      });
      control.revision = result.cursorRevision;
      control.nextHold = result.hasMore ? 0 : OWNER_DISCUSSION_ACTIVITY_HOLD_MS;
      control.retryAttempt = 0;
      control.pollId = null;
      void pollOwnerActivity(control);
    } catch {
      if (!isCurrentOwnerActivity(control, pollId)) return;
      control.pollId = null;
      scheduleOwnerActivityRetry(control);
    }
  }

  function startOwnerActivity(shareId: string, revision: number, scopeGeneration: number) {
    stopOwnerActivity(shareId);
    if (
      !isCurrentLinkScope(scopeGeneration) ||
      !eligibleShareIdsRef.current.has(shareId) ||
      !expandedOwnerShareIdsRef.current.has(shareId)
    ) {
      return;
    }
    const control: OwnerActivityControl = {
      workspaceId: props.workspaceId,
      shareId,
      scopeGeneration,
      revision,
      principalBlockedById: new Map(),
      nextHold: OWNER_DISCUSSION_ACTIVITY_HOLD_MS,
      retryAttempt: 0,
      retryTimer: null,
      pollId: null,
    };
    ownerActivityByShareId.current.set(shareId, control);
    void pollOwnerActivity(control);
  }

  async function refreshOwnerDiscussion(
    shareId: string,
    cursor?: string,
    scopeGeneration = linkScopeGeneration.current,
  ) {
    if (!isCurrentLinkScope(scopeGeneration) || !eligibleShareIdsRef.current.has(shareId)) {
      return;
    }
    if (
      cursor !== undefined &&
      (activeFullDiscussionRequestByShareId.current.has(shareId) ||
        pendingDiscussionReconciliationByShareId.current.has(shareId))
    ) {
      return;
    }
    if (cursor === undefined) stopOwnerActivity(shareId);
    const requestId = nextDiscussionRequest(shareId);
    const fullReadToken = cursor === undefined ? Symbol() : null;
    if (fullReadToken !== null) {
      activeFullDiscussionRequestByShareId.current.set(shareId, fullReadToken);
    }
    const reconciliationPending = pendingDiscussionReconciliationByShareId.current.has(shareId);
    updateOwnerDiscussion(shareId, (current) => ({
      ...current,
      loading: cursor === undefined,
      paging: cursor !== undefined,
      loadError: reconciliationPending ? current.loadError : false,
      failedReadCursor: reconciliationPending ? current.failedReadCursor : null,
    }));

    try {
      const result = await bridge().listRelayShareDiscussion({
        workspaceId: props.workspaceId,
        shareId,
        direction: "newest-first",
        ...(cursor === undefined ? {} : { cursor }),
      });
      if (!isCurrentDiscussionRequest(scopeGeneration, requestId, shareId)) {
        return;
      }
      const currentMessages = ownerDiscussionMessagesByShareId.current.get(shareId) ?? [];
      const pageMessages =
        cursor === undefined
          ? reconcileDiscussionWindowMessages(currentMessages, result.messages)
          : mergeDiscussionMessages([], result.messages);
      if (pageMessages === null) {
        throw new Error("Invalid discussion messages");
      }
      const mergedMessages =
        cursor === undefined
          ? pageMessages
          : mergeDiscussionMessages(pageMessages, currentMessages);
      if (mergedMessages === null) {
        throw new Error("Invalid discussion messages");
      }
      const activityControl = ownerActivityByShareId.current.get(shareId);
      const messages =
        cursor !== undefined &&
        activityControl !== undefined &&
        isCurrentOwnerActivity(activityControl)
          ? applyDiscussionPrincipalOverrides(mergedMessages, activityControl.principalBlockedById)
          : mergedMessages;
      ownerDiscussionMessagesByShareId.current.set(shareId, messages);
      updateOwnerDiscussion(shareId, (current) => {
        return {
          ...current,
          loaded: true,
          loading: false,
          paging: false,
          reconciliationPending: cursor === undefined ? false : current.reconciliationPending,
          linkCommentsPaused:
            cursor === undefined ? result.linkCommentsPaused : current.linkCommentsPaused,
          messages,
          nextCursor: result.nextCursor,
          loadError: false,
          failedReadCursor: null,
        };
      });
      if (cursor === undefined) {
        startOwnerActivity(shareId, result.activityRevision, scopeGeneration);
        pendingDiscussionReconciliationByShareId.current.delete(shareId);
        setOwnerMutationError((current) =>
          current?.shareId === shareId && isDiscussionMutationAction(current.actionKey)
            ? null
            : current,
        );
      }
    } catch {
      if (!isCurrentDiscussionRequest(scopeGeneration, requestId, shareId)) {
        return;
      }
      updateOwnerDiscussion(shareId, (current) => ({
        ...current,
        loading: false,
        paging: false,
        loadError: true,
        failedReadCursor: cursor ?? null,
      }));
    } finally {
      if (
        fullReadToken !== null &&
        activeFullDiscussionRequestByShareId.current.get(shareId) === fullReadToken
      ) {
        activeFullDiscussionRequestByShareId.current.delete(shareId);
      }
    }
  }

  function toggleOwnerDiscussion(shareId: string) {
    const state = ownerDiscussionByShareId[shareId] ?? emptyOwnerDiscussion();
    if (state.expanded) {
      expandedOwnerShareIdsRef.current.delete(shareId);
      stopOwnerActivity(shareId);
      invalidateDiscussionRequest(shareId);
      // A post belongs to this share even while its discussion is hidden.
      // A question about a person sits in People, so it stays.
      setOwnerConfirmation((current) =>
        current?.shareId === shareId && (current.kind === "delete" || current.kind === "block")
          ? null
          : current,
      );
      updateOwnerDiscussion(shareId, (current) => ({
        ...current,
        expanded: false,
        loading: false,
        paging: false,
        reconciliationPending: false,
      }));
      return;
    }
    expandedOwnerShareIdsRef.current.add(shareId);
    updateOwnerDiscussion(shareId, (current) => ({
      ...current,
      expanded: true,
    }));
    void refreshOwnerDiscussion(shareId);
  }

  async function appendOwnerComment(shareId: string, retry: boolean) {
    if (ownerAppendBusy !== null || !eligibleShareIdsRef.current.has(shareId)) {
      return;
    }
    const state = ownerDiscussionByShareId[shareId] ?? emptyOwnerDiscussion();
    const normalizedDraft = normalizeShareDiscussionBody(state.draft);
    const intent = retry
      ? state.appendIntent
      : normalizedDraft !== null
        ? { body: normalizedDraft, idempotencyKey: crypto.randomUUID() }
        : null;
    if (intent === null) return;

    const scopeGeneration = linkScopeGeneration.current;
    const requestId = ++latestOwnerAppendRequest.current;
    activeOwnerAppendShareId.current = shareId;
    setOwnerAppendBusy(shareId);
    updateOwnerDiscussion(shareId, (current) => ({
      ...current,
      appendIntent: intent,
      appendError: false,
    }));

    try {
      const result = await bridge().appendRelayShareDiscussion({
        workspaceId: props.workspaceId,
        shareId,
        body: intent.body,
        idempotencyKey: intent.idempotencyKey,
      });
      if (!isCurrentOwnerRequest(scopeGeneration, requestId, latestOwnerAppendRequest, shareId)) {
        return;
      }
      const messages = mergeDiscussionMessages(
        ownerDiscussionMessagesByShareId.current.get(shareId) ?? [],
        [result.message],
      );
      if (messages === null) {
        throw new Error("Invalid discussion append message");
      }
      ownerDiscussionMessagesByShareId.current.set(shareId, messages);
      updateOwnerDiscussion(shareId, (current) => ({
        ...current,
        messages,
        draft: "",
        appendIntent: null,
        appendError: false,
      }));
    } catch {
      if (!isCurrentOwnerRequest(scopeGeneration, requestId, latestOwnerAppendRequest, shareId)) {
        return;
      }
      updateOwnerDiscussion(shareId, (current) => ({
        ...current,
        appendError: true,
      }));
    } finally {
      if (isCurrentOwnerRequest(scopeGeneration, requestId, latestOwnerAppendRequest, shareId)) {
        activeOwnerAppendShareId.current = null;
        setOwnerAppendBusy(null);
      }
    }
  }

  async function runOwnerMutation(
    shareId: string,
    actionKey: string,
    request: () => Promise<unknown>,
    refresh: "discussion" | "inventories",
    removal?: OwnerRemoval,
  ) {
    if (ownerMutationBusy !== null || !eligibleShareIdsRef.current.has(shareId)) {
      return;
    }
    const scopeGeneration = linkScopeGeneration.current;
    const requestId = ++latestOwnerMutationRequest.current;
    activeOwnerMutationShareId.current = shareId;
    setOwnerMutationBusy({ shareId, actionKey });

    try {
      await request();
      if (refresh === "inventories") props.shareRemovals?.changed?.(props.workspaceId);
      if (!isCurrentOwnerRequest(scopeGeneration, requestId, latestOwnerMutationRequest, shareId)) {
        return;
      }
      setOwnerConfirmation(null);
      if (refresh === "discussion") {
        void refreshOwnerDiscussion(shareId, undefined, scopeGeneration);
      } else {
        void refreshLinks(scopeGeneration);
      }
    } catch (cause) {
      if (!isCurrentOwnerRequest(scopeGeneration, requestId, latestOwnerMutationRequest, shareId)) {
        if (removal) {
          props.shareRemovals?.failed({
            workspaceId: props.workspaceId,
            message: removal.message,
            cause,
            retry: removal.retry,
          });
        }
        return;
      }
      setOwnerConfirmation(null);
      setOwnerMutationError({
        shareId,
        actionKey,
        ...(removal ? { message: withErrorWords(removal.message, cause) } : {}),
      });
      if (refresh === "discussion") {
        pendingDiscussionReconciliationByShareId.current.add(shareId);
        updateOwnerDiscussion(shareId, (current) => ({
          ...current,
          reconciliationPending: true,
        }));
        void refreshOwnerDiscussion(shareId, undefined, scopeGeneration);
      } else {
        void refreshLinks(scopeGeneration, {
          preserveOwnerMutationError: true,
        });
      }
    } finally {
      if (isCurrentOwnerRequest(scopeGeneration, requestId, latestOwnerMutationRequest, shareId)) {
        activeOwnerMutationShareId.current = null;
        setOwnerMutationBusy(null);
      }
    }
  }

  function executeOwnerConfirmation(action: OwnerConfirmation) {
    if (action.kind === "delete") {
      void runOwnerMutation(
        action.shareId,
        `delete:${action.messageId}`,
        () =>
          bridge().deleteRelayShareDiscussionMessage({
            workspaceId: props.workspaceId,
            shareId: action.shareId,
            messageId: action.messageId,
          }),
        "discussion",
      );
      return;
    }
    if (action.kind === "block") {
      void runOwnerMutation(
        action.shareId,
        `principal:${action.principalId}`,
        () =>
          bridge().blockRelayShareDiscussionPrincipal({
            workspaceId: props.workspaceId,
            shareId: action.shareId,
            principalId: action.principalId,
          }),
        "discussion",
      );
      return;
    }
    void runOwnerMutation(
      action.shareId,
      `promote:${action.grantId}`,
      () =>
        bridge().promoteRelayShareGrant({
          workspaceId: props.workspaceId,
          shareId: action.shareId,
          grantId: action.grantId,
          expectedParentGrantId: action.parentGrantId,
          expectedParentGeneration: action.parentGeneration,
        }),
      "inventories",
    );
  }

  // A refusal shows under the person's row while the dialog can show it. Once
  // it cannot, the shell files it, and its Try again ends the access directly:
  // the owner mutation gate only admits shares the open dialog still lists.
  function endNamedAccess(action: NamedRemoval) {
    const { workspaceId, shareRemovals } = props;
    const scopeGeneration = linkScopeGeneration.current;
    const subject = `${action.name}'s access to ${targetLabel(props.target)}`;
    const message = `dohc could not end ${subject}.`;
    const readAgain = () => {
      if (isCurrentLinkScope(scopeGeneration)) void refreshLinks(scopeGeneration);
    };
    const end = async () => {
      await removePersonAccess({
        workspaceId,
        person: action,
        subject,
        shareRemovals,
        restored: readAgain,
      });
      if (isCurrentLinkScope(scopeGeneration)) {
        setIndependentGrants((current) =>
          current.filter((grant) => grant.grantId !== action.grantId),
        );
        setLinks((current) =>
          current.map((row) =>
            row.dependents.some((dependent) => dependent.grantId === action.grantId)
              ? {
                  ...row,
                  dependents: row.dependents.filter(
                    (dependent) => dependent.grantId !== action.grantId,
                  ),
                }
              : row,
          ),
        );
      }
      props.people.removed(action.grantId);
    };
    const retry = () =>
      void end().then(readAgain, (cause: unknown) =>
        shareRemovals?.failed({ workspaceId, message, cause, retry }),
      );
    void runOwnerMutation(action.shareId, `revoke:${action.grantId}`, end, "inventories", {
      message,
      retry,
    });
  }

  function refreshLinks(
    scopeGeneration = linkScopeGeneration.current,
    options: { preserveOwnerMutationError?: boolean } = {},
  ): Promise<RelayShareLinkRow[] | null> {
    const read: Promise<RelayShareLinkRow[] | null> = readLinks(scopeGeneration, options).then(
      (rows) => rows ?? (latestRead.current === read ? null : latestRead.current),
    );
    latestRead.current = read;
    return read;
  }

  async function readLinks(
    scopeGeneration: number,
    options: { preserveOwnerMutationError?: boolean },
  ): Promise<RelayShareLinkRow[] | null | undefined> {
    if (!isCurrentLinkScope(scopeGeneration)) return;
    const requestId = ++latestInventoryRequest.current;
    setLinksLoading(true);
    setLinksError(null);
    try {
      const inventory: RelayShareLinkRow[] = [];
      let advertisedAccess: readonly ShareAccess[] | undefined;
      let advertisedPreserveUrl = false;
      const independentInventory = new Map<string, RelayShareLinkIndependentGrant>();
      const seenLinkCursors = new Set<string>();
      let linkCursor: string | undefined;
      while (true) {
        const seenIndependentGrantCursors = new Set<string>();
        let independentGrantCursor: string | undefined;
        let nextLinkCursor: string | undefined;
        while (true) {
          const result = await bridge().listRelayShareLinks({
            workspaceId: props.workspaceId,
            ...(linkCursor ? { cursor: linkCursor } : {}),
            ...(independentGrantCursor ? { independentGrantCursor } : {}),
          });
          if (
            !isCurrentLinkScope(scopeGeneration) ||
            latestInventoryRequest.current !== requestId
          ) {
            return;
          }
          if (advertisedAccess && advertisedAccess.join() !== result.supportedLinkAccess.join())
            throw new Error("dohc could not load consistent link access.");
          advertisedAccess = result.supportedLinkAccess;
          if (result.preservesUrlOnWiden === true) advertisedPreserveUrl = true;
          if (independentGrantCursor === undefined) {
            inventory.push(...result.links);
            nextLinkCursor = result.nextCursor;
          } else if (result.nextCursor !== nextLinkCursor) {
            throw new Error("dohc could not load all links.");
          }
          for (const grant of result.independentGrants) {
            independentInventory.set(grant.grantId, grant);
          }
          if (result.nextIndependentGrantCursor === undefined) break;
          if (seenIndependentGrantCursors.has(result.nextIndependentGrantCursor)) {
            throw new Error("dohc could not load all links.");
          }
          seenIndependentGrantCursors.add(result.nextIndependentGrantCursor);
          independentGrantCursor = result.nextIndependentGrantCursor;
        }
        if (nextLinkCursor === undefined) break;
        if (seenLinkCursors.has(nextLinkCursor)) {
          throw new Error("dohc could not load all links.");
        }
        seenLinkCursors.add(nextLinkCursor);
        linkCursor = nextLinkCursor;
      }
      setSupportedLinkAccess(advertisedAccess!);
      setPreservesUrlOnWiden(advertisedPreserveUrl);
      setDraftAccess((current) => (advertisedAccess!.includes(current) ? current : "view"));
      setLinks(inventory);
      setUnsureUrls(new Set());
      // Once the list holds a link's URL, or shows it ended, the list is current.
      setMinted((current) =>
        current !== null &&
        inventory.some(
          (row) => row.grantId === current.grantId && (row.url !== null || row.status !== "active"),
        )
          ? null
          : current,
      );
      const key = JSON.stringify(inventory);
      if (linksKey.current !== key) {
        linksKey.current = key;
        setLinksRevision((revision) => revision + 1);
      }
      setIndependentGrants([...independentInventory.values()]);
      if (!options.preserveOwnerMutationError) {
        setOwnerMutationError((current) =>
          current !== null && isGrantMutationAction(current.actionKey) ? null : current,
        );
      }
      setConfirmation((current) =>
        current !== null &&
        ((current.kind === "retune" && !advertisedAccess!.includes(current.access)) ||
          !inventory.some(
            (row) =>
              row.status === "active" &&
              row.shareId === current.shareId &&
              row.grantId === current.grantId,
          ))
          ? null
          : current,
      );
      return inventory;
    } catch (cause) {
      if (!isCurrentLinkScope(scopeGeneration) || latestInventoryRequest.current !== requestId) {
        return;
      }
      setSupportedLinkAccess(["view", "comment"]);
      setPreservesUrlOnWiden(false);
      setDraftAccess("view");
      setLinksError(ipcErrorMessage(cause));
      return null;
    } finally {
      if (isCurrentLinkScope(scopeGeneration) && latestInventoryRequest.current === requestId) {
        setLinksLoading(false);
        setLinksReadOnce(true);
      }
    }
  }

  async function mintLink(access: ShareAccess, request: () => Promise<MintedLinkResult>) {
    if (linkBusy || mutationBusy !== null || confirmation !== null) return;
    const scopeGeneration = linkScopeGeneration.current;
    const requestId = ++latestMintRequest.current;

    setLinkRequestBusy("create");
    setLinkError(null);
    setLifecycleError(null);
    setMinted(null);
    focusAfterRender.current = null;

    try {
      const result = await request();
      props.shareRemovals?.changed?.(props.workspaceId);
      if (!isCurrentLinkScope(scopeGeneration) || latestMintRequest.current !== requestId) {
        return;
      }
      mintCopied.current = { grantId: result.grantId, url: result.url, again: false };
      void mintCopy.copy(result.grantId);
      setMinted({ grantId: result.grantId, url: result.url, access });
      focusAfterRender.current = { kind: "copy", grantId: result.grantId, shown: false };
      // It joins the links past the first, so they show.
      setMoreOpen(true);
      setPageGrantId(null);
      setDraft(null);
      setDraftAccess("view");
      void refreshLinks(scopeGeneration);
    } catch (cause) {
      if (!isCurrentLinkScope(scopeGeneration) || latestMintRequest.current !== requestId) {
        return;
      }
      setLinkError(ipcErrorMessage(cause));
      void refreshLinks(scopeGeneration);
    } finally {
      if (isCurrentLinkScope(scopeGeneration) && latestMintRequest.current === requestId) {
        setLinkRequestBusy(null);
      }
    }
  }

  // An Edit link makes an editor of whoever opens it, which can stop
  // automation steps. Answers whether the share may be made now, or null when
  // the dialog moved on.
  async function checkAutomations(
    share: AutomationShare,
    busy: "check" | "retune",
  ): Promise<boolean | null> {
    if (!automationCheck.asks(share)) return true;
    if (linkBusy || mutationBusy !== null || confirmation !== null) return null;
    const scopeGeneration = linkScopeGeneration.current;
    const requestId = ++latestMintRequest.current;
    const current = () =>
      isCurrentLinkScope(scopeGeneration) && latestMintRequest.current === requestId;
    setLinkRequestBusy(busy);
    setLinkError(null);
    try {
      const may = await automationCheck.mayShare(share, current);
      return current() ? may : null;
    } finally {
      if (current()) {
        setLinkRequestBusy(null);
      }
    }
  }

  async function createLink(access: ShareAccess) {
    let payload: CreateRelayShareLinkPayload;
    if (props.target.kind === "version") {
      if (access === "edit") return;
      payload = { workspaceId: props.workspaceId, versionId: props.target.versionId, access };
    } else {
      payload = { workspaceId: props.workspaceId, paths: props.target.paths, access };
    }
    if (!(await checkAutomations({ recipientEmail: null, access }, "check"))) return;
    await mintLink(access, () => bridge().createRelayShareLink(payload));
  }

  async function addLink(shareId: string, access: ShareAccess) {
    if (!(await checkAutomations({ recipientEmail: null, access, shareId }, "check"))) return;
    await mintLink(access, () =>
      bridge().addRelayShareLink({
        workspaceId: props.workspaceId,
        shareId,
        access,
      }),
    );
  }

  function openPage(grantId: string) {
    focusAfterRender.current = { kind: "control", testIds: ["share-link-back"] };
    setPageGrantId(grantId);
    closeDraft();
    setLifecycleError(null);
  }

  // A check still running makes nothing once its page is gone.
  function dropCheck() {
    if (linkRequestBusy === null || linkRequestBusy === "create") return;
    latestMintRequest.current += 1;
    setLinkRequestBusy(null);
  }

  function closePage() {
    if (pageGrantId === null) return;
    dropCheck();
    focusAfterRender.current = {
      kind: "control",
      testIds: [settingsId(pageGrantId), "share-links-more", "share-link-create"],
    };
    setPageGrantId(null);
    closeDraft();
    setLifecycleError(null);
  }

  function openDraft(next: LinkDraft) {
    focusAfterRender.current = { kind: "control", testIds: ["share-link-draft-access"] };
    setDraft(next);
  }

  function closeDraft() {
    setDraft(null);
    setDraftAccess("view");
    setLinkError(null);
  }

  async function verifyLink(grantId: string, url: string): Promise<boolean> {
    const scopeGeneration = linkScopeGeneration.current;
    const rows = await refreshLinks(scopeGeneration, { preserveOwnerMutationError: true });
    if (!isCurrentLinkScope(scopeGeneration)) return false;
    const row = rows?.find((current) => current.grantId === grantId);
    if (row?.status === "active" && row.url === url) {
      setLifecycleError((current) =>
        current === LINK_WAS_RESET || current === LINK_ENDED ? null : current,
      );
      return true;
    }
    if (rows === null) setUnsureUrls(new Set(links.map((link) => link.grantId)));
    else if (row?.status !== "active") setLifecycleError(LINK_ENDED);
    else if (row.url !== null) setLifecycleError(LINK_WAS_RESET);
    return false;
  }

  async function endLink(row: RelayShareLinkRow) {
    if (linkBusy || mutationBusy !== null || row.status !== "active") return;
    const scopeGeneration = linkScopeGeneration.current;
    setMutationBusy({ kind: "end", grantId: row.grantId });
    setLifecycleError(null);
    // A read the query drops, as when the workspace changes, answers undefined.
    const agents = await new Promise<number | null | undefined>((answer) => {
      endAsk.current = { row, answer };
      void agentCheck.retry().then(() => answer(undefined));
    });
    if (!isCurrentLinkScope(scopeGeneration)) return;
    setMutationBusy(null);
    if (agents === undefined) return;
    const action = { kind: "end", shareId: row.shareId, grantId: row.grantId } as const;
    if (agents === 0) void mutateLink(action, row);
    else setConfirmation(action);
  }

  function confirmReset(row: RelayShareLinkRow) {
    if (linkBusy || mutationBusy !== null || row.status !== "active") return;
    setLifecycleError(null);
    setConfirmation({ kind: "reset", shareId: row.shareId, grantId: row.grantId });
  }

  async function mutateLink(action: LinkConfirmation, row: RelayShareLinkRow, fromNotice = false) {
    if (mutationBusy !== null || row.status !== "active") return;
    const scopeGeneration = linkScopeGeneration.current;
    const requestId = ++latestMutationRequest.current;
    const payload = {
      workspaceId: props.workspaceId,
      shareId: row.shareId,
      grantId: row.grantId,
      expectedDependentGrantIds: dependentGrantIds(row),
    };
    const widening =
      action.kind === "retune" && shareAccessRank(action.access) > shareAccessRank(row.access);
    const keepUrlOnWiden = widening && preservesUrlOnWiden;
    // A change that replaces or ends the link's URL, whether or not the
    // dialog had one to show. Widening keeps the same link on current relays.
    const changesCredential =
      action.kind === "reset" || action.kind === "end" || (widening && !keepUrlOnWiden);
    setMutationBusy({ kind: action.kind, grantId: row.grantId });
    setLifecycleError(null);
    if (changesCredential && mintCopied.current?.grantId === row.grantId) mintCopied.current = null;

    try {
      const result =
        action.kind === "reset"
          ? await bridge().rotateRelayShareLink(payload)
          : action.kind === "end"
            ? await bridge().revokeRelayShareLink(payload)
            : await bridge().retuneRelayShareLink({
                ...payload,
                access: action.access,
                ...(keepUrlOnWiden ? { preserveUrl: true } : {}),
              });
      props.shareRemovals?.changed?.(props.workspaceId);
      // The link ended whether or not this dialog is still current, so the
      // notice and its Undo are reported before the checks below.
      if (fromNotice && result.outcome === "dependents-changed") {
        props.shareRemovals?.failed({
          workspaceId: props.workspaceId,
          message:
            "Access through this link changed. Open Share and check who has access before ending the link.",
          cause: new Error("The link's recipients changed before removal."),
        });
      }
      const undo =
        result.outcome === "ended"
          ? (props.shareRemovals?.removed({
              workspaceId: props.workspaceId,
              shareId: row.shareId,
              undo: result.undo,
              message: `Ended ${linkSubject(row)}.${lostAccess(row.dependents)}`,
              restoredMessage: `Restored ${linkSubject(row)}.`,
              restored: () => {
                if (!isCurrentLinkScope(scopeGeneration)) return;
                setUndos((current) => new Map([...current].filter(([id]) => id !== row.grantId)));
                void refreshLinks(scopeGeneration);
              },
            }) ?? null)
          : null;
      if (!isCurrentLinkScope(scopeGeneration) || latestMutationRequest.current !== requestId) {
        return;
      }
      if (result.outcome === "dependents-changed") {
        setLinks((current) =>
          current.map((currentRow) =>
            currentRow.shareId === row.shareId && currentRow.grantId === row.grantId
              ? { ...currentRow, dependents: result.dependents }
              : currentRow,
          ),
        );
        setConfirmation(null);
        setLifecycleError("Access through this link changed. Check who has it, then try again.");
        void refreshLinks(scopeGeneration);
        return;
      }

      const rotatedUrl =
        result.outcome === "rotated" || result.outcome === "widened" ? result.url : undefined;
      if (rotatedUrl !== undefined) {
        // The new link is the one to send, and its Copy link is on the sheet.
        setPageGrantId(null);
        closeDraft();
        focusAfterRender.current = { kind: "copy", grantId: row.grantId, shown: true };
        setMinted({
          grantId: row.grantId,
          url: rotatedUrl,
          access: action.kind === "retune" ? action.access : row.access,
        });
        // The answer names the current URL, so it is no longer in doubt.
        setUnsureUrls((current) => {
          if (!current.has(row.grantId)) return current;
          const next = new Set(current);
          next.delete(row.grantId);
          return next;
        });
      } else if (result.outcome !== "widened" && result.outcome !== "narrowed") {
        setMinted((current) => (current?.grantId === row.grantId ? null : current));
      }
      // The row takes the answer now, so a list that fails to read again
      // never brings back a URL this change retired.
      setLinks((current) =>
        current.map((currentRow): RelayShareLinkRow => {
          if (currentRow.shareId !== row.shareId || currentRow.grantId !== row.grantId)
            return currentRow;
          if (result.outcome === "ended") {
            return {
              ...currentRow,
              status: "revoked",
              revokedAtMs: currentRow.revokedAtMs ?? Date.now(),
              url: null,
            };
          }
          const url = rotatedUrl !== undefined ? rotatedUrl : currentRow.url;
          return action.kind === "retune" && currentRow.selector !== null
            ? { ...currentRow, access: action.access, url }
            : { ...currentRow, url };
        }),
      );
      if (result.outcome === "ended") {
        setPageGrantId(null);
        closeDraft();
        if (undo) setUndos((current) => new Map(current).set(row.grantId, undo));
        focusAfterRender.current = { kind: "undo", grantId: row.grantId };
      }
      setConfirmation(null);
      void refreshLinks(scopeGeneration);
    } catch (cause) {
      if (action.kind === "end" && props.shareRemovals) {
        props.shareRemovals.failed({
          workspaceId: props.workspaceId,
          message: `dohc could not end ${linkSubject(row)}.`,
          cause,
          retry: () => void mutateLink(action, row, true),
        });
      }
      if (!isCurrentLinkScope(scopeGeneration) || latestMutationRequest.current !== requestId)
        return;
      // The change may have landed: neither copy of the old URL is known to
      // work until the list reads again.
      if (changesCredential) {
        setMinted((current) => (current?.grantId === row.grantId ? null : current));
        setUnsureUrls((current) => new Set(current).add(row.grantId));
      }
      if (action.kind !== "end" || !props.shareRemovals) setLifecycleError(ipcErrorMessage(cause));
      setConfirmation(null);
      void refreshLinks(scopeGeneration);
    } finally {
      if (isCurrentLinkScope(scopeGeneration) && latestMutationRequest.current === requestId) {
        setMutationBusy(null);
      }
    }
  }

  function linkSubject(row: RelayShareLinkRow) {
    const access = linkAccessOf(row.access);
    return `the ${access === null ? "" : `${access} `}link to ${targetLabel(props.target)}`;
  }

  function closeDialog() {
    retireLinkScope();
    clearAllOwnerDiscussionPendingState();
    props.onClose();
  }

  async function pickLinkAccess(row: RelayShareLinkRow, access: ShareAccess) {
    if (linkBusy || mutationBusy !== null || row.status !== "active" || row.access === access)
      return;
    setLifecycleError(null);
    // The confirmation says which automations Edit would stop.
    if (
      access === "edit" &&
      (await checkAutomations({ recipientEmail: null, access, shareId: row.shareId }, "retune")) ===
        null
    )
      return;
    setConfirmation({ kind: "retune", shareId: row.shareId, grantId: row.grantId, access });
  }

  const linkControlsBusy = linkBusy || mutationBusy !== null || confirmation !== null;

  // Focus goes back to the control that asked.
  function cancelConfirmation(row: RelayShareLinkRow) {
    const asked =
      confirmation?.kind === "retune"
        ? `share-link-access-${row.grantId}`
        : `share-link-${confirmation?.kind}`;
    focusAfterRender.current = { kind: "control", testIds: [asked, "share-link-back"] };
    setConfirmation(null);
  }

  // Focus goes back to the control that asked.
  function cancelOwnerConfirmation(pending: OwnerConfirmation) {
    focusAfterRender.current = {
      kind: "control",
      testIds:
        pending.kind === "promote"
          ? [`share-person-options-${pending.grantId}`, `share-person-access-${pending.grantId}`]
          : [
              pending.kind === "delete"
                ? `share-comment-delete-${pending.messageId}`
                : `share-comment-block-${pending.messageId}`,
              "share-link-back",
            ],
    };
    setOwnerConfirmation(null);
  }

  function cancelDraft() {
    focusAfterRender.current = { kind: "control", testIds: ["share-link-new-menu"] };
    closeDraft();
  }

  function renderLinkConfirmation(row: RelayShareLinkRow) {
    if (!confirmation) return null;
    return (
      <div data-testid="share-link-confirmation" className="flex flex-col gap-3">
        <p className="m-0 text-[13px] leading-relaxed text-ink">
          {confirmation.kind === "retune" ? (
            confirmationWidens ? (
              <>
                {confirmation.access === "edit"
                  ? "Turn on editing for this link?"
                  : "Turn on comments for this link?"}{" "}
                {preservesUrlOnWiden ? (
                  <>
                    The same link and published apps keep working. Everyone with this link,
                    including connected agents, gains{" "}
                    {confirmation.access === "edit"
                      ? "Edit access and the share's history."
                      : "Comment access."}
                  </>
                ) : (
                  <>
                    The current link stops working right away, and you get a new link to send.
                    Published apps stop working until you review and publish them again.
                  </>
                )}
                {row.dependents.length > 0 ? (
                  <>
                    {" "}
                    People who joined through it keep access and stay at their current level:{" "}
                    <DependentNames dependents={row.dependents} />.
                  </>
                ) : null}
              </>
            ) : (
              <>
                {confirmation.access === "view"
                  ? row.access === "edit"
                    ? "Turn off editing for this link? The same link keeps working, for viewing only."
                    : "Turn off comments for this link? The same link keeps working, for viewing only."
                  : row.access === "edit"
                    ? "Turn off editing for this link? The same link keeps working. Anyone with the link can view and comment."
                    : "Use Comment access for this link? The same link keeps working. Anyone with the link can view and comment."}
                {narrowerDependents.length > 0 ? (
                  <>
                    {" "}
                    These people drop to {confirmation.access === "comment"
                      ? "Comment"
                      : "View"}{" "}
                    too: <DependentNames dependents={narrowerDependents} />.
                  </>
                ) : null}
              </>
            )
          ) : confirmation.kind === "reset" ? (
            <>
              Reset this link? The old one stops working, and published apps need publishing again.
              {row.dependents.length > 0 ? (
                <>
                  {" "}
                  People who joined through it keep access:{" "}
                  <DependentNames dependents={row.dependents} />. To remove them, end the link
                  instead.
                </>
              ) : null}
            </>
          ) : row.dependents.length === 0 ? (
            <>
              End this link? It stops working right away. Copies people already made stay with them.{" "}
              {AGENTS_DISCONNECT}
            </>
          ) : (
            <>
              End this link? It stops working right away, and these people lose access through it:{" "}
              <DependentNames dependents={row.dependents} />. Copies they already made stay with
              them. {AGENTS_DISCONNECT}
            </>
          )}
        </p>
        {confirmation.kind === "retune" ? (
          <AutomationShareNote
            note={automationCheck.noteFor({
              recipientEmail: null,
              access: confirmation.access,
              shareId: row.shareId,
            })}
          />
        ) : null}
        <div className="flex justify-end gap-2">
          <SecondaryButton
            autoFocus
            disabled={mutationBusy !== null}
            onClick={() => cancelConfirmation(row)}
          >
            Cancel
          </SecondaryButton>
          <LinkConfirm
            disabled={mutationBusy !== null}
            onClick={() => void mutateLink(confirmation, row)}
          >
            {mutationBusy?.grantId === row.grantId
              ? confirmationPendingLabel
              : confirmationActionLabel}
          </LinkConfirm>
        </div>
      </div>
    );
  }

  const canvasTarget = props.target.kind === "paths" && props.target.canvas !== undefined;
  const createBusyWords =
    linkRequestBusy === "check"
      ? "Checking automations…"
      : linkRequestBusy === "create"
        ? "Creating link…"
        : null;

  const linkErrorLine = linkError ? (
    <p data-testid="share-link-error" role="alert" className="m-0 text-[12px] text-danger">
      {linkError}
    </p>
  ) : null;

  function renderDraft(group: LinkGroup, kind: LinkDraft) {
    const { shareId } = group;
    const note = automationCheck.noteFor({
      recipientEmail: null,
      access: draftAccess,
      ...(kind === "same" ? { shareId } : {}),
    });
    const supported =
      kind === "same" && group.rows.some((row) => row.selector?.versionId !== null)
        ? availableLinkAccess.filter((access) => access !== "edit")
        : availableLinkAccess;
    return (
      <section
        aria-label="New link"
        data-testid="share-link-draft"
        className="flex flex-col gap-1 border-t border-line pt-3"
      >
        <ShareSettingRow name="New link" title={newLinkReach(props.target)}>
          <ShareAccessMenu
            label="Link access"
            access={draftAccess}
            options={supported.map((value) => ({ value }))}
            disabled={linkControlsBusy}
            testId="share-link-draft-access"
            align="end"
            onPick={setDraftAccess}
          />
          <SecondaryButton
            data-testid="share-link-draft-create"
            className="shrink-0"
            disabled={linkControlsBusy}
            onClick={() =>
              void (kind === "same" ? addLink(shareId, draftAccess) : createLink(draftAccess))
            }
          >
            {createBusyWords ?? (note?.warning ? "Create link anyway" : "Create link")}
          </SecondaryButton>
          <IconButton
            aria-label="Cancel new link"
            title="Cancel"
            disabled={linkBusy}
            onClick={cancelDraft}
          >
            <X size={13} aria-hidden />
          </IconButton>
        </ShareSettingRow>
        <AutomationShareNote note={note} />
      </section>
    );
  }

  const canResetLink = (row: RelayShareLinkRow) =>
    row.selector !== null &&
    (row.access !== "edit" ||
      (availableLinkAccess.includes("edit") && row.selector.versionId === null));

  // A link made or reset in this dialog is the one to send now; every other
  // active link shows the copy the relay keeps for its owner.
  const urlOf = (row: RelayShareLinkRow) =>
    row.status !== "active" || row.selector === null || unsureUrls.has(row.grantId)
      ? null
      : minted?.grantId === row.grantId
        ? minted.url
        : row.url;
  const verifyOf = (row: RelayShareLinkRow, url: string | null) =>
    url === null ? undefined : () => verifyLink(row.grantId, url);

  function linkName(row: RelayShareLinkRow) {
    if (row.status !== "active") return "Ended link";
    if (row.selector === null) return "Unreadable link";
    const access = linkAccessOf(row.access);
    return `${access === null ? row.access : SHARE_ACCESS_WORDS[access]} · ${shortDate.format(row.createdAtMs)}`;
  }

  // Can view is what a link gives unless its row says more.
  function accessBeyondView(value: string) {
    const access = linkAccessOf(value);
    return access === null || access === "view" ? null : (
      <span className="shrink-0 text-[12px] text-muted">{SHARE_ACCESS_WORDS[access]}</span>
    );
  }

  // One link on the sheet: copy it, or open its page.
  function renderLinkRow(row: RelayShareLinkRow, primary: boolean) {
    const url = urlOf(row);
    const access = linkAccessOf(row.access);
    const noUrl =
      row.status !== "active" || row.selector === null || url !== null
        ? null
        : unsureUrls.has(row.grantId)
          ? { testId: "share-link-unsure", words: "dohc could not load the current link." }
          : {
              testId: "share-link-no-copy",
              words: canResetLink(row)
                ? "dohc has no copy of this link. Reset it to get a link you can copy."
                : "dohc has no copy of this link.",
            };
    return (
      <article
        key={row.grantId}
        data-testid={`share-link-row-${row.grantId}`}
        data-status={row.status}
        className="flex flex-col"
      >
        <ShareLinkRow linkUrlFor={row.grantId}>
          <span
            title={access === null ? undefined : SHARE_ACCESS_WORDS[access]}
            className="min-w-0 flex-1 truncate text-[13px] text-ink"
          >
            {primary ? "Anyone with the link" : linkName(row)}
          </span>
          {primary ? accessBeyondView(row.access) : null}
          {url !== null ? (
            // Keyed by the link, so a reset link is a new control.
            <LinkCopy
              key={url}
              url={url}
              verify={verifyOf(row, url)}
              copied={mintCopied.current?.grantId === row.grantId ? mintCopy : undefined}
            />
          ) : null}
          <IconButton
            aria-label={primary ? "Link settings" : `Link settings, ${linkName(row)}`}
            title="Link settings"
            data-testid={settingsId(row.grantId)}
            className="-mr-1"
            onClick={() => openPage(row.grantId)}
          >
            <Ellipsis size={15} aria-hidden />
          </IconButton>
        </ShareLinkRow>
        {noUrl ? (
          <p
            data-testid={noUrl.testId}
            className={`m-0 text-[12px] leading-4 text-muted ${SHARE_ROW_INSET}`}
          >
            {noUrl.words}
          </p>
        ) : null}
      </article>
    );
  }

  const undoButton = (row: RelayShareLinkRow, undo: ShareUndo) => (
    <GhostButton
      data-testid={`share-link-undo-${row.grantId}`}
      onClick={() => {
        focusAfterRender.current = { kind: "copy", grantId: row.grantId, shown: true };
        undo.run();
      }}
    >
      Undo
    </GhostButton>
  );

  // One link's page. A question about it takes the page until it is answered.
  function renderPage(group: LinkGroup, row: RelayShareLinkRow) {
    if (confirmation !== null && confirmationRow?.grantId === row.grantId)
      return renderLinkConfirmation(row);
    const damaged = row.selector === null;
    const active = row.status === "active";
    const access = linkAccessOf(row.access);
    const retuneTo =
      damaged || access === null
        ? []
        : row.selector?.versionId === null
          ? availableLinkAccess
          : availableLinkAccess.filter((option) => option !== "edit");
    const busy = linkBusy || mutationBusy !== null;
    const ending = mutationBusy?.kind === "end" && mutationBusy.grantId === row.grantId;
    const url = urlOf(row);
    const hasComments = eligibleShareIds.has(group.shareId);
    const commentsOpen = ownerDiscussionByShareId[group.shareId]?.expanded === true;
    const newLinks: MenuEntry[] = [
      ...(hasComments
        ? [
            {
              id: "add",
              label: "With the same comments",
              onSelect: () => openDraft("same"),
            },
          ]
        : []),
      ...(isWorking(row)
        ? [
            {
              id: "separate",
              label: "With its own comments",
              onSelect: () => openDraft("separate"),
            },
          ]
        : []),
    ];
    return (
      <>
        <div className="flex flex-col">
          {damaged ? (
            <p className="m-0 text-[13px] text-muted">dohc cannot read what this link shares.</p>
          ) : (
            <ShareSettingRow name="Access" title={newLinkReach(props.target)}>
              {active && access !== null && retuneTo.length > 1 ? (
                // Picking a level asks first.
                <span className="-mr-2 flex shrink-0">
                  <ShareAccessMenu
                    label="Access for this link"
                    access={access}
                    options={retuneTo.map((value) => ({ value }))}
                    disabled={busy}
                    testId={`share-link-access-${row.grantId}`}
                    align="end"
                    onPick={(next) => void pickLinkAccess(row, next)}
                  />
                </span>
              ) : (
                <span className="-mr-2 flex shrink-0">
                  <ShareAccessLevel>
                    {!active
                      ? `Ended ${shortDate.format(row.revokedAtMs ?? row.createdAtMs)}`
                      : access === null
                        ? row.access
                        : SHARE_ACCESS_WORDS[access]}
                  </ShareAccessLevel>
                </span>
              )}
            </ShareSettingRow>
          )}
          {active && !damaged && canvasTarget ? (
            <ShareSettingRow name="Shares" title={newLinkReach(props.target)}>
              <span
                data-testid="canvas-share-link-terms"
                title={FILES_ONLY}
                className="text-[12px] text-muted"
              >
                Files only
              </span>
            </ShareSettingRow>
          ) : null}
          {hasComments ? (
            <ShareSettingRow name="Comments">
              <GhostButton
                className="-mr-2"
                data-testid={`share-link-comments-${group.shareId}`}
                aria-label={commentsOpen ? "Hide comments" : "Show comments"}
                aria-expanded={commentsOpen}
                onClick={() => toggleOwnerDiscussion(group.shareId)}
              >
                {commentsOpen ? "Hide" : "Show"}
              </GhostButton>
            </ShareSettingRow>
          ) : null}
          {hasComments && commentsOpen ? renderOwnerDiscussion(group) : null}
          {active && !damaged ? (
            <LinkAgentsList
              key={`${props.workspaceId}:${group.shareId}:${row.grantId}`}
              workspaceId={props.workspaceId}
              shareId={group.shareId}
              grantId={row.grantId}
              revision={linksRevision}
              disconnects={agentDisconnects}
              actions={
                <LinkAgentMenu
                  key={url ?? ""}
                  grantId={row.grantId}
                  url={url}
                  verify={verifyOf(row, url)}
                />
              }
            />
          ) : null}
        </div>
        {draft !== null ? (
          renderDraft(group, draft)
        ) : (
          <div className="flex items-center justify-end gap-2">
            {newLinks.length > 0 ? (
              <span className="mr-auto flex">
                <Menu
                  label="New link"
                  open={newMenuOpen}
                  onOpenChange={setNewMenuOpen}
                  width={208}
                  topLayer
                  items={newLinks}
                  trigger={(trigger) => (
                    <SecondaryButton
                      {...trigger}
                      size="compact"
                      data-testid="share-link-new-menu"
                      disabled={linkControlsBusy}
                    >
                      New link
                    </SecondaryButton>
                  )}
                />
              </span>
            ) : null}
            {active && canResetLink(row) ? (
              <SecondaryButton
                size="compact"
                data-testid="share-link-reset"
                disabled={busy}
                onClick={() => confirmReset(row)}
              >
                Reset
              </SecondaryButton>
            ) : null}
            {active ? (
              <SecondaryButton
                size="compact"
                className="text-danger"
                data-testid="share-link-end"
                disabled={busy}
                aria-busy={ending || undefined}
                onClick={() => void endLink(row)}
              >
                {ending && endingShown ? "Ending…" : "End link"}
              </SecondaryButton>
            ) : null}
          </div>
        )}
      </>
    );
  }

  function renderOwnerConfirmation(pending: OwnerConfirmation) {
    return (
      <div
        data-testid="owner-comments-confirmation"
        className="flex flex-col gap-3 rounded-lg bg-panel-2 p-3"
      >
        <p className="m-0 text-[13px] leading-relaxed text-ink">
          {pending.kind === "delete"
            ? "Delete this comment? This cannot be undone. Readers see that a comment was deleted."
            : pending.kind === "block"
              ? `Block ${pending.name}? They cannot comment through this link from this browser until you unblock them. They can still comment from another browser or another link. To stop everyone with this link, reset it.`
              : `Make ${pending.name}'s access independent of this link? This is permanent. Resetting or ending the link no longer affects their access. You can end their access here at any time.`}
        </p>
        <div className="flex justify-end gap-2">
          <SecondaryButton
            autoFocus
            disabled={ownerMutationBusy !== null}
            onClick={() => cancelOwnerConfirmation(pending)}
          >
            Cancel
          </SecondaryButton>
          <OwnerConfirm
            disabled={ownerMutationBusy !== null}
            aria-busy={ownerMutationBusy !== null}
            onClick={() => executeOwnerConfirmation(pending)}
          >
            {pending.kind === "delete"
              ? "Delete comment"
              : pending.kind === "block"
                ? "Block"
                : "Make independent"}
          </OwnerConfirm>
        </div>
      </div>
    );
  }

  function peopleOf(group: LinkGroup) {
    const displayedDependentIds = new Set(
      group.rows.flatMap((row) =>
        row.status === "active" ? row.dependents.map((dependent) => dependent.grantId) : [],
      ),
    );
    return {
      independent: independentGrants.filter(
        (grant) =>
          grant.shareId === group.shareId &&
          grant.recipientUserId !== null &&
          !displayedDependentIds.has(grant.grantId),
      ),
      linked: group.rows.flatMap((row) =>
        row.status === "active"
          ? row.dependents
              .filter((dependent) => dependent.recipientUserId !== null)
              .map((dependent) => ({ row, dependent }))
          : [],
      ),
    };
  }

  function refused(shareId: string, ...keys: (string | null)[]) {
    return ownerMutationError?.shareId === shareId &&
      keys.includes(ownerMutationError.actionKey) ? (
      <p role="alert" className="m-0 text-[12px] text-danger">
        dohc could not complete that change.
      </p>
    ) : null;
  }

  function renderPeople(group: LinkGroup) {
    const drawn = peopleOf(group);
    const independentPeople = props.people.answered(drawn.independent.map(personOfGrant));
    const linkedPeople = drawn.linked;
    if (linkedPeople.length === 0 && independentPeople.length === 0) return null;
    const scopeGeneration = linkScopeGeneration.current;
    return (
      <div
        key={group.shareId}
        data-testid={`share-people-${group.shareId}`}
        className="flex flex-col gap-1"
      >
        {linkedPeople.map(({ row, dependent }) => {
          const name = recipientOf(dependent);
          const [person] = props.people.answered([
            {
              shareId: group.shareId,
              grantId: dependent.grantId,
              name,
              email: dependent.recipientEmail,
              access: linkAccessOf(dependent.access),
              generation: dependent.generation,
            },
          ]);
          const removal: NamedRemoval = {
            shareId: group.shareId,
            grantId: dependent.grantId,
            name,
          };
          const promoteError = refused(group.shareId, `promote:${dependent.grantId}`);
          const removeError =
            ownerMutationError?.shareId === group.shareId &&
            ownerMutationError.actionKey === `revoke:${dependent.grantId}`
              ? ownerMutationError.message
              : undefined;
          return (
            <PersonAccessRow
              key={`${row.grantId}:${dependent.grantId}`}
              testId={`share-dependent-${dependent.grantId}`}
              workspaceId={props.workspaceId}
              target={props.target}
              person={person!}
              maxAccess={isShareAccess(row.access) ? row.access : undefined}
              detail="Via link"
              busy={ownerMutationBusy !== null}
              actions={[
                {
                  id: "promote",
                  label: "Make independent",
                  ...waits(ownerMutationBusy !== null),
                  onSelect: () =>
                    setOwnerConfirmation({
                      kind: "promote",
                      shareId: group.shareId,
                      grantId: dependent.grantId,
                      parentGrantId: row.grantId,
                      parentGeneration: row.generation,
                      name,
                    }),
                },
                {
                  id: "remove",
                  label: "Remove access",
                  danger: true,
                  testId: `share-remove-${dependent.grantId}`,
                  onSelect: () => endNamedAccess(removal),
                },
              ]}
              onAccessChanged={(changed) => {
                props.shareRemovals?.changed?.(props.workspaceId);
                if (!isCurrentLinkScope(scopeGeneration)) return;
                props.people.changed({ ...person!, ...changed });
                void refreshLinks(scopeGeneration);
              }}
            >
              {promoteError}
              {removeError ? (
                <PersonRemovalError
                  grantId={dependent.grantId}
                  busy={ownerMutationBusy !== null}
                  onRetry={() => endNamedAccess(removal)}
                >
                  {removeError}
                </PersonRemovalError>
              ) : null}
            </PersonAccessRow>
          );
        })}
        {independentPeople.map((person) => {
          const removal: NamedRemoval = {
            shareId: group.shareId,
            grantId: person.grantId,
            name: person.name,
          };
          const removeError =
            ownerMutationError?.shareId === group.shareId &&
            ownerMutationError.actionKey === `revoke:${person.grantId}`
              ? ownerMutationError.message
              : undefined;
          return (
            <PersonAccessRow
              key={person.grantId}
              testId={`share-independent-${person.grantId}`}
              workspaceId={props.workspaceId}
              target={props.target}
              person={person}
              busy={ownerMutationBusy !== null}
              actions={[
                {
                  id: "remove",
                  label: "Remove access",
                  danger: true,
                  testId: `share-remove-${person.grantId}`,
                  onSelect: () => endNamedAccess(removal),
                },
              ]}
              onAccessChanged={(changed) => {
                props.shareRemovals?.changed?.(props.workspaceId);
                if (!isCurrentLinkScope(scopeGeneration)) return;
                props.people.changed({ ...person, ...changed });
                void refreshLinks(scopeGeneration);
              }}
            >
              {removeError ? (
                <PersonRemovalError
                  grantId={person.grantId}
                  busy={ownerMutationBusy !== null}
                  onRetry={() => endNamedAccess(removal)}
                >
                  {removeError}
                </PersonRemovalError>
              ) : null}
            </PersonAccessRow>
          );
        })}
        {ownerConfirmation?.shareId === group.shareId && ownerConfirmation.kind === "promote"
          ? renderOwnerConfirmation(ownerConfirmation)
          : null}
      </div>
    );
  }

  function renderOwnerDiscussion(group: LinkGroup) {
    const ownerDiscussion = ownerDiscussionByShareId[group.shareId] ?? emptyOwnerDiscussion();
    const ownerDraftInvalid =
      ownerDiscussion.draft.length > 0 &&
      normalizeShareDiscussionBody(ownerDiscussion.draft) === null;
    const showOwnerAppendRetry = ownerDiscussion.appendError && !ownerDraftInvalid;
    const ownerDraftErrorId = `share-comment-body-error-${group.shareId}`;
    return (
      <div data-testid={`share-comments-${group.shareId}`} className="flex flex-col gap-3 pb-2">
        <div className="flex items-center justify-end gap-2">
          {ownerDiscussion.linkCommentsPaused ? (
            <p className="m-0 min-w-0 flex-1 text-[12px] leading-relaxed text-muted">Paused</p>
          ) : null}
          <SecondaryButton
            size="compact"
            disabled={ownerMutationBusy !== null}
            aria-busy={
              ownerMutationBusy?.shareId === group.shareId &&
              ownerMutationBusy.actionKey === "pause"
            }
            onClick={() =>
              void runOwnerMutation(
                group.shareId,
                "pause",
                () =>
                  ownerDiscussion.linkCommentsPaused
                    ? bridge().resumeRelayShareDiscussion({
                        workspaceId: props.workspaceId,
                        shareId: group.shareId,
                      })
                    : bridge().pauseRelayShareDiscussion({
                        workspaceId: props.workspaceId,
                        shareId: group.shareId,
                      }),
                "discussion",
              )
            }
          >
            {ownerDiscussion.linkCommentsPaused ? "Resume link comments" : "Pause link comments"}
          </SecondaryButton>
        </div>
        {refused(group.shareId, "pause")}

        {ownerDiscussion.loading ? (
          ownerDiscussion.loaded ? (
            <p role="status" className="m-0 text-[12px] text-muted">
              Loading comments…
            </p>
          ) : (
            <PendingState label="Loading comments…" />
          )
        ) : null}

        {ownerDiscussion.loadError ? (
          <div className="flex items-center justify-between gap-3">
            <p role="alert" className="m-0 text-[12px] text-danger">
              dohc could not load comments.
            </p>
            <SecondaryButton
              size="compact"
              disabled={ownerDiscussion.loading}
              onClick={() =>
                void refreshOwnerDiscussion(
                  group.shareId,
                  ownerDiscussion.failedReadCursor ?? undefined,
                )
              }
            >
              Try again
            </SecondaryButton>
          </div>
        ) : null}

        {ownerDiscussion.loaded &&
        !ownerDiscussion.loading &&
        ownerDiscussion.messages.length === 0 ? (
          <p className="m-0 text-[12px] text-muted">No comments yet.</p>
        ) : null}

        {ownerDiscussion.messages.length > 0 ? (
          <ol className="m-0 flex max-h-64 list-none flex-col overflow-y-auto p-0">
            {ownerDiscussion.messages.map((message) => {
              const linkAuthored = "moderation" in message;
              const deleteActionKey = `delete:${message.messageId}`;
              const principalActionKey = linkAuthored
                ? `principal:${message.moderation.linkPrincipalId}`
                : null;
              const items = [
                ...(!message.deleted
                  ? [
                      {
                        label: "Delete comment",
                        testId: `share-comment-delete-${message.messageId}`,
                        disabled: ownerMutationBusy !== null,
                        onSelect: () =>
                          setOwnerConfirmation({
                            kind: "delete",
                            shareId: group.shareId,
                            messageId: message.messageId,
                          }),
                      },
                    ]
                  : []),
                ...(linkAuthored
                  ? [
                      message.moderation.blocked
                        ? {
                            label: "Unblock",
                            disabled: ownerMutationBusy !== null,
                            onSelect: () =>
                              void runOwnerMutation(
                                group.shareId,
                                principalActionKey!,
                                () =>
                                  bridge().unblockRelayShareDiscussionPrincipal({
                                    workspaceId: props.workspaceId,
                                    shareId: group.shareId,
                                    principalId: message.moderation.linkPrincipalId,
                                  }),
                                "discussion",
                              ),
                          }
                        : {
                            label: "Block",
                            testId: `share-comment-block-${message.messageId}`,
                            disabled: ownerMutationBusy !== null,
                            onSelect: () =>
                              setOwnerConfirmation({
                                kind: "block",
                                shareId: group.shareId,
                                messageId: message.messageId,
                                principalId: message.moderation.linkPrincipalId,
                                name: message.author.displayName,
                              }),
                          },
                    ]
                  : []),
              ];
              return (
                <li
                  key={message.messageId}
                  data-testid={`share-comment-${message.messageId}`}
                  data-comment-message-id={message.messageId}
                  className="flex flex-col gap-1 border-t border-line py-2 first:border-t-0 first:pt-0"
                >
                  <div className="flex min-h-6 items-center gap-2 text-[12px]">
                    <span className="min-w-0 truncate font-medium text-ink">
                      {message.author.displayName}
                    </span>
                    {message.author.kind === "link" ? (
                      <span className="shrink-0 text-subtle">Unverified</span>
                    ) : null}
                    {linkAuthored && message.moderation.blocked ? (
                      <span className="shrink-0 text-subtle">Blocked</span>
                    ) : null}
                    <span className="flex-1" />
                    {items.map((item) => (
                      <SecondaryButton
                        key={item.label}
                        size="row"
                        data-testid={item.testId}
                        disabled={item.disabled}
                        onClick={item.onSelect}
                      >
                        {item.label}
                      </SecondaryButton>
                    ))}
                  </div>
                  <p
                    className={`m-0 whitespace-pre-wrap break-words text-[13px] leading-relaxed ${message.deleted ? "text-subtle" : "text-ink"}`}
                  >
                    {message.deleted ? "Comment deleted by the owner" : message.body}
                  </p>
                  {refused(group.shareId, deleteActionKey, principalActionKey)}
                </li>
              );
            })}
          </ol>
        ) : null}

        {ownerDiscussion.nextCursor !== null ? (
          <SecondaryButton
            size="compact"
            className="self-start"
            disabled={
              ownerDiscussion.loading ||
              ownerDiscussion.paging ||
              ownerDiscussion.reconciliationPending
            }
            onClick={() =>
              void refreshOwnerDiscussion(group.shareId, ownerDiscussion.nextCursor ?? undefined)
            }
          >
            Show more comments
          </SecondaryButton>
        ) : null}

        <div className="flex flex-col gap-2">
          <textarea
            aria-label="Add a comment"
            placeholder="Add a comment"
            value={ownerDiscussion.draft}
            disabled={ownerAppendBusy !== null}
            aria-invalid={ownerDraftInvalid || undefined}
            aria-describedby={ownerDraftInvalid ? ownerDraftErrorId : undefined}
            rows={2}
            onChange={(event) => {
              const draft = event.currentTarget.value.replaceAll("\u0000", "");
              updateOwnerDiscussion(group.shareId, (current) => ({
                ...current,
                draft,
                appendIntent: null,
                appendError: false,
              }));
            }}
            className="w-full resize-y rounded-lg border border-line bg-bg px-3 py-2 text-[13px] leading-relaxed text-ink placeholder:text-subtle aria-invalid:border-danger disabled:opacity-50"
          />
          {ownerDraftInvalid ? (
            <FieldError id={ownerDraftErrorId}>
              {commentLimitMessage(ownerDiscussion.draft)}
            </FieldError>
          ) : showOwnerAppendRetry ? (
            <p role="alert" className="m-0 text-[12px] text-danger">
              dohc could not post the comment.
            </p>
          ) : null}
          <div className="flex justify-end">
            <SecondaryButton
              size="compact"
              disabled={
                ownerAppendBusy !== null ||
                ownerDraftInvalid ||
                (!showOwnerAppendRetry && ownerDiscussion.draft.length === 0)
              }
              aria-busy={ownerAppendBusy === group.shareId}
              onClick={() => void appendOwnerComment(group.shareId, showOwnerAppendRetry)}
            >
              {showOwnerAppendRetry ? "Try again" : "Post"}
            </SecondaryButton>
          </div>
        </div>

        {ownerConfirmation?.shareId === group.shareId &&
        (ownerConfirmation.kind === "delete" || ownerConfirmation.kind === "block")
          ? renderOwnerConfirmation(ownerConfirmation)
          : null}
      </div>
    );
  }

  // A new link shows at once, before the list that holds it reads again.
  const mintedElsewhere =
    minted !== null &&
    !visibleLinks.some((row) => row.grantId === minted.grantId && row.status === "active");

  // One link shows. The first to show is the oldest working link, so a new
  // link never moves it, and it keeps its place while it works. When it stops
  // working, its share's oldest working link takes its place. Every other
  // link, of that share or of another share of this selection with its own
  // comments, waits under one line.
  const isWorking = (row: RelayShareLinkRow) =>
    row.status === "active" && rowMatchesTarget(row, props.target);
  const firstWorkingLink = (group: LinkGroup) =>
    group.rows
      .filter(isWorking)
      .sort(
        (left, right) =>
          left.createdAtMs - right.createdAtMs || left.grantId.localeCompare(right.grantId),
      )[0];
  const primaryGroup =
    visibleLinkGroups.find(
      (group) => group.shareId === shownShareId.current && group.rows.some(isWorking),
    ) ??
    visibleLinkGroups.reduce<LinkGroup | null>((oldest, group) => {
      const link = firstWorkingLink(group);
      if (!link) return oldest;
      const held = oldest ? firstWorkingLink(oldest)! : null;
      return held === null ||
        link.createdAtMs < held.createdAtMs ||
        (link.createdAtMs === held.createdAtMs && link.grantId < held.grantId)
        ? group
        : oldest;
    }, null);
  shownShareId.current = primaryGroup?.shareId ?? null;
  const primaryRow = primaryGroup
    ? (primaryGroup.rows.find((row) => row.grantId === shownGrantId.current && isWorking(row)) ??
      firstWorkingLink(primaryGroup)!)
    : null;
  shownGrantId.current = primaryRow?.grantId ?? null;
  // A share whose links all ended keeps its comments while people who joined
  // through it have access, so its first link stays to open them from.
  const openable = visibleLinkGroups.flatMap((group) => {
    const active = group.rows.filter(isActive);
    const rows =
      active.length > 0
        ? active
        : eligibleShareIds.has(group.shareId)
          ? group.rows.slice(0, 1)
          : [];
    return rows.map((row) => ({ group, row }));
  });
  const moreRows = openable.filter(({ row }) => row !== primaryRow && !undos.has(row.grantId));
  const ended = visibleLinks.flatMap((row) => {
    const undo = row.status === "active" ? undefined : undos.get(row.grantId);
    return undo ? [{ row, undo }] : [];
  });
  const newLinkNote = automationCheck.noteFor({ recipientEmail: null, access: "view" });
  const canCreate =
    primaryRow === null &&
    (linkBusy ||
      linkError !== null ||
      (linksReadOnce && !(mintedElsewhere && (linksLoading || linksError === null))));
  // With no link to show, the one just ended shares the line that makes another.
  const endedHere = canCreate ? ended.at(-1) : undefined;

  const page =
    pageGrantId === null ? undefined : openable.find(({ row }) => row.grantId === pageGrantId);
  const pageShareId = page?.group.shareId ?? null;
  // What a page holds stops with it: its comments stop reading, and a
  // question open on its link no longer holds the links that show.
  const hiddenComments = props.visible
    ? Object.entries(ownerDiscussionByShareId)
        .filter(([shareId, state]) => state.expanded && shareId !== pageShareId)
        .map(([shareId]) => shareId)
    : [];
  const hiddenQuestion =
    props.visible && confirmation !== null && confirmation.grantId !== page?.row.grantId;
  const pageGone = props.visible && pageGrantId !== null && page === undefined;
  useLayoutEffect(() => {
    for (const shareId of hiddenComments) toggleOwnerDiscussion(shareId);
    if (hiddenQuestion) setConfirmation(null);
    if (pageGone) {
      dropCheck();
      setPageGrantId(null);
      // A failure to make the new link still shows, on the sheet.
      setDraft(null);
      setDraftAccess("view");
    }
  });

  const ownerQuestion =
    ownerConfirmation !== null && (ownerConfirmation.kind === "promote") === (page === undefined)
      ? ownerConfirmation
      : null;
  // One level at a time. A level can't be left while its request runs, so
  // Escape closes Share then, as Close does.
  useEscapeStep(
    !props.visible || linkBusy || mutationBusy !== null
      ? null
      : ownerQuestion
        ? ownerMutationBusy === null
          ? () => cancelOwnerConfirmation(ownerQuestion)
          : null
        : !page
          ? null
          : confirmation
            ? () => cancelConfirmation(page.row)
            : draft
              ? cancelDraft
              : closePage,
  );

  const problems = (
    <>
      {linksError ? (
        <div className="flex items-center justify-between gap-3">
          <p role="alert" className="m-0 min-w-0 text-[12px] text-danger">
            {linksError}
          </p>
          <SecondaryButton size="compact" onClick={() => void refreshLinks()}>
            Try again
          </SecondaryButton>
        </div>
      ) : null}
      {lifecycleError ? (
        <p role="alert" className="m-0 text-[12px] leading-relaxed text-danger">
          {lifecycleError}
        </p>
      ) : null}
    </>
  );

  const groupsWithPeople = props.visible
    ? visibleLinkGroups.filter((group) => eligibleShareIds.has(group.shareId))
    : [];
  const peopleGroups = groupsWithPeople
    .map((group) => renderPeople(group))
    .filter((group) => group !== null);
  const peopleGrantIds = new Set(
    groupsWithPeople.flatMap((group) => {
      const drawn = peopleOf(group);
      return [
        ...drawn.independent.map((grant) => grant.grantId),
        ...drawn.linked.map(({ dependent }) => dependent.grantId),
      ];
    }),
  );

  return {
    content: props.visible ? (
      <section id="share-links" className="flex flex-col" aria-label="Anyone with the link">
        {/* Lines stand in only for links not yet shown; a refresh keeps the
            links on screen and says so. */}
        {linksLoading ? (
          visibleLinkGroups.length || linksReadOnce ? (
            <p role="status" className="sr-only">
              Loading links…
            </p>
          ) : (
            <PendingState label="Loading links…" className="py-2" />
          )
        ) : null}

        {page ? null : problems}
        {mintedElsewhere ? (
          <div data-testid="share-link-new">
            <ShareLinkRow linkUrlFor={minted.grantId}>
              <span className="min-w-0 flex-1 truncate text-[13px] text-ink">
                {primaryRow ? "New link" : "Anyone with the link"}
              </span>
              {accessBeyondView(minted.access)}
              <LinkCopy
                key={minted.url}
                url={minted.url}
                copied={mintCopied.current?.grantId === minted.grantId ? mintCopy : undefined}
              />
            </ShareLinkRow>
          </div>
        ) : null}

        {primaryRow ? renderLinkRow(primaryRow, true) : null}

        {ended.map(({ row, undo }) =>
          row === endedHere?.row ? null : (
            <ShareLinkRow key={row.grantId}>
              <span className="min-w-0 flex-1 truncate text-[13px] text-ink">Link ended</span>
              {undoButton(row, undo)}
            </ShareLinkRow>
          ),
        )}

        {canCreate ? (
          <>
            <ShareLinkRow>
              <span
                className="min-w-0 flex-1 truncate text-[13px] text-ink"
                title={`${canvasTarget ? `${FILES_ONLY} ` : ""}${newLinkReach(props.target)}`}
              >
                {endedHere ? "Link ended" : "Anyone with the link"}
              </span>
              {endedHere ? undoButton(endedHere.row, endedHere.undo) : null}
              {/* The dialog's one filled button is Share. */}
              <SecondaryButton
                data-testid="share-link-create"
                className="shrink-0"
                disabled={linkControlsBusy}
                onClick={() => void createLink("view")}
              >
                {createBusyWords ?? (newLinkNote?.warning ? "Create link anyway" : "Create link")}
              </SecondaryButton>
            </ShareLinkRow>
            <AutomationShareNote note={newLinkNote} />
          </>
        ) : null}
        {page ? null : linkErrorLine}

        {moreRows.length > 0 ? (
          <>
            <GhostButton
              className="-ml-2 self-start"
              data-testid="share-links-more"
              aria-expanded={moreOpen}
              aria-controls="share-links-more-list"
              onClick={() => setMoreOpen(!moreOpen)}
            >
              <ChevronRight
                size={13}
                aria-hidden
                className={`transition-transform duration-150 ${moreOpen ? "rotate-90" : ""}`}
              />
              {moreRows.length} more {moreRows.length === 1 ? "link" : "links"}
            </GhostButton>
            {moreOpen ? (
              <div id="share-links-more-list" className="flex flex-col">
                {moreRows.map(({ row }) => renderLinkRow(row, false))}
              </div>
            ) : null}
          </>
        ) : null}
      </section>
    ) : null,
    settings:
      props.visible && page
        ? {
            back: closePage,
            // Its answer shows on the page, so the page waits for it.
            busy: linkBusy || mutationBusy !== null,
            content: (
              <section
                data-testid="share-link-page"
                aria-label="Link settings"
                className="flex flex-col gap-3"
              >
                {problems}
                {renderPage(page.group, page.row)}
                {linkErrorLine}
              </section>
            ),
          }
        : null,
    people: peopleGroups.length > 0 ? <>{peopleGroups}</> : null,
    peopleGrantIds,
    // Changes when a link here is made or ends, or someone joins or leaves through one.
    linkHolders: links
      .map((row) => [row.grantId, row.status, ...row.dependents.map((d) => d.grantId)].join())
      .join(" "),
    leavePage: closePage,
    close: closeDialog,
  };
}
