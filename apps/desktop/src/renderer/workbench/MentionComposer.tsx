import {
  AtSign,
  ChevronLeft,
  FileText,
  Hash,
  ListChecks,
  LoaderCircle,
  Paperclip,
  Plus,
  type LucideIcon,
} from "lucide-react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type DragEvent,
  type ReactNode,
  type Ref,
} from "react";
import {
  chatMentionTokens,
  normalizeHandle,
  activeMentionQuery,
  applyMentionCompletion,
  extractChatFileReferences,
  formatChatFileReferenceToken,
  formatChatWorkReferenceToken,
  extractChatWorkReferenceTokens,
  matchMentionCandidates,
  type MentionCandidate,
} from "@dohc/workspace-contracts/chat-mentions";
import {
  agentRosterPickIsPresent,
  mapAgentRosterPick,
  type AgentAddressedOffer,
  type AgentRosterPick,
} from "../offers/agentAddressed";
import {
  CHAT_FILE_REFERENCES_MAX,
  type WorkspaceHeadingRecord,
  type CurrentWorkTarget,
} from "../../ipc/bridgeContract";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { useDraftHasTarget } from "./workReferences";
import { AgentOffer } from "./AgentOffer";
import { ChatAvatar } from "./ChatAvatar";
import { neutralPresentation, ownAgentPresentation } from "./actorPresentation";
import { ComposerSendButton } from "./ComposerSendButton";
import { ComposerPoll } from "./ComposerPoll";
import {
  activeCatalogQuery,
  NEW_POLL,
  openPollChoices,
  pollChoicesToSend,
  type ComposerPollDraft,
} from "./chatPoll";
import { PendingState } from "../ui/PendingState";
import { Menu, type MenuItem } from "../ui/Menu";
import {
  MENU_ACTIVE_OPTION,
  MENU_DETAIL,
  MENU_EDGE_PX,
  MENU_ENTER,
  MENU_FRAME,
  MENU_GAP_PX,
  MENU_ICON,
  MENU_LABEL,
  MENU_ROW,
  MENU_ROW_TONE,
  MENU_SECTION,
  MENU_SHORTCUT,
  MENU_TITLE,
  menuEnterFrom,
  movedPointer,
  revealMenuRow,
} from "../ui/Menu";
import { isComposingKey, isOptionReturn, isSendKey } from "../ui/keys";
import { dragCarriesFiles } from "../editor/imagePaste";
import { refuse } from "../reducedMotion";
import { useToastsAbove } from "./toastClearance";
import type { TextDraft } from "./textDraft";
import { ComposerFiles } from "./ComposerFiles";
import { useShownWorkspaceId, useWorkspaceSession } from "../workspace/workspaceSession";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { bridge } from "../bridge";
import { chatFileLook, chatFolderWords } from "./chatFileLook";
import { joinComposerDraft, splitComposerDraft } from "@dohc/workspace-contracts/chat-draft";

// What a control outside the composer can ask of it. Neither sends.
export interface MentionComposerHandle {
  focus(options?: FocusOptions): void;
  // Focuses with the caret after the draft, to carry on writing it.
  focusEnd(): void;
  // Adds @handle for a candidate to the end of the draft, as if picked from
  // the @ menu, and puts the caret after it.
  mention(candidateId: string): void;
}

export type AddMessageFiles = ((
  link: (paths: readonly string[]) => number,
  files?: readonly File[],
  // Hears that dohc turned a file down, now or when the person tries again.
  onRefused?: () => void,
  retry?: () => void,
) => Promise<void>) & {
  // The workspace folder copies go into, "" for the top one. With it the box
  // shows Attach files and says where a copy goes before it copies anything.
  readonly into?: string;
  readonly destination?: string;
};

export interface FileMentionCandidate {
  path: string;
  label: string;
  // Where this workspace keeps the file, when that differs from the link's path.
  readPath?: string;
}

export type CatalogRowId = "poll" | "mention" | "file";

// What a / at the start of a word offers. A row's key shows only where that
// key works in the composer.
const CATALOG: readonly {
  id: CatalogRowId;
  label: string;
  icon: LucideIcon;
  keyHint?: string;
  words: readonly string[];
}[] = [
  { id: "poll", label: "Poll", icon: ListChecks, keyHint: "/poll", words: ["poll"] },
  {
    id: "mention",
    label: "Person or agent",
    icon: AtSign,
    keyHint: "@",
    words: ["person", "agent", "mention"],
  },
  { id: "file", label: "File or heading", icon: FileText, words: ["file", "heading"] },
];

export function matchCatalogRows(
  query: string,
  available: (id: CatalogRowId) => boolean,
): CatalogRowId[] {
  const needle = query.toLocaleLowerCase();
  return CATALOG.filter(
    (row) => available(row.id) && row.words.some((word) => word.startsWith(needle)),
  ).map((row) => row.id);
}

function MenuOption({
  active,
  onPick,
  ...button
}: ComponentProps<"button"> & { active: boolean; onPick: () => void }) {
  return (
    <button
      {...button}
      type="button"
      role="option"
      aria-selected={active}
      data-active={active || undefined}
      tabIndex={-1}
      // Keep the textarea focused while repositioning its caret.
      onMouseDown={(event) => {
        event.preventDefault();
        onPick();
      }}
      className={OPTION_CLASS}
    />
  );
}

// The catalog's rows. The textarea keeps focus, so a row is picked on mouse
// down and the active row draws the outline Enter acts on.
export function ComposerCatalogOptions(props: {
  listboxId: string;
  testIdPrefix: string;
  rows: readonly CatalogRowId[];
  highlight: number;
  onPick: (id: CatalogRowId) => void;
  onHover: (index: number) => (event: { movementX: number; movementY: number }) => void;
}) {
  return (
    <>
      {props.rows.map((id, index) => {
        const row = CATALOG.find((entry) => entry.id === id)!;
        const Icon = row.icon;
        return (
          <li key={id} role="presentation">
            <MenuOption
              id={`${props.listboxId}-catalog-${id}`}
              active={index === props.highlight}
              data-testid={`${props.testIdPrefix}-catalog-option`}
              data-row={id}
              onPick={() => props.onPick(id)}
              onMouseMove={props.onHover(index)}
            >
              <span className={`${MENU_ICON} text-subtle`}>
                <Icon size={14} aria-hidden />
              </span>
              <span className={MENU_LABEL}>{row.label}</span>
              {row.keyHint ? <kbd className={MENU_SHORTCUT}>{row.keyHint}</kbd> : null}
            </MenuOption>
          </li>
        );
      })}
    </>
  );
}

const OPTION_CLASS = `${MENU_ROW} ${MENU_ACTIVE_OPTION} ${MENU_ROW_TONE.rest} data-active:text-ink`;

function menuQueryAt(value: string, caret: number): boolean {
  return activeMentionQuery(value, caret) !== null || activeCatalogQuery(value, caret) !== null;
}

const BAR_BUTTON =
  "grid size-7 shrink-0 place-items-center rounded-md text-muted hover:bg-hover hover:text-ink disabled:opacity-40";
const COMPOSER_INSET = {
  stream: "mx-5 mb-4 mt-1",
  thread: "mx-4 mb-4 mt-1",
  narrow: "mx-3 mb-3 mt-1",
} as const;

export type CurrentTabReference =
  | { path: string; label: string }
  | {
      label: string;
      scope: string;
      target: CurrentWorkTarget;
      make(): Promise<string>;
      failed(error: unknown, retry: () => void): void;
    };
export const CurrentTabReferenceContext = createContext<CurrentTabReference | null>(null);

function RoomHeadings({
  workspaceId,
  path,
  onLoaded,
}: {
  workspaceId: string;
  path: string;
  onLoaded: (headings: readonly WorkspaceHeadingRecord[]) => void;
}) {
  const { value, error } = useWorkspaceQuery(useWorkspaceSession(), {
    key: path,
    load: async () => (await bridge().listWorkspaceHeadings({ workspaceId, path })).headings,
  });
  useEffect(() => {
    if (value !== undefined || error !== null) onLoaded(value ?? []);
  }, [value, error, onLoaded]);
  return null;
}

export function MentionComposer(props: {
  testIdPrefix: string;
  composerId: string;
  value: string;
  // A send is in flight. A slow one shows on the send control.
  sending: boolean;
  // The composer cannot send yet for another reason, such as loading.
  disabled?: boolean;
  // Disables only Send (not typing), e.g. while attachments are still uploading.
  sendDisabled?: boolean;
  placeholder: string;
  sendLabel: string;
  candidates: readonly MentionCandidate[];
  // A composer with no one to mention, such as a direct message's, offers no Mention button.
  noMentions?: boolean;
  fileCandidates?: readonly FileMentionCandidate[];
  loadFileHeadings?: (path: string) => Promise<readonly WorkspaceHeadingRecord[]>;
  onAddFiles?: AddMessageFiles;
  backgroundDraft?: TextDraft;
  onChange: (value: string) => void;
  onSend: () => void;
  onRosterPick?: (pick: AgentRosterPick | null) => void;
  rosterScope?: string;
  // What sending to the picked agent does. The parent derives it from the
  // pick it was told about.
  agentOffer?: AgentAddressedOffer | null;
  // Bars on a stream composer's top edge, such as Replying to.
  above?: ReactNode;
  agentPicker?: ReactNode;
  replyAgentId?: string;
  pickedAgentId?: string;
  agentActions?: MenuItem[];
  // Where a chat's box sits: under a stream, in a thread's panel, or in a
  // narrow pane. Each keeps its own margins.
  inset?: "stream" | "thread" | "narrow";
  // The box sits at the bottom of its view, so toasts stay above it.
  pinned?: boolean;
  onEscape?: () => void;
  // Decision resolution is the one composer mode where an empty submit is a
  // meaningful action: the caller records the literal fallback "Resolved ✓".
  allowEmptySend?: boolean;
  // A poll drafted in this message; the message is its question. A removed
  // poll stays closed with its choices. Only a surface that shows a posted
  // poll's choices passes onPollChange.
  poll?: ComposerPollDraft | null;
  onPollChange?: (poll: ComposerPollDraft | null) => void;
  handle?: Ref<MentionComposerHandle>;
}) {
  const currentTab = useContext(CurrentTabReferenceContext);
  const available = props.fileCandidates !== undefined ? currentTab : null;
  const pollDraft = props.onPollChange ? (props.poll ?? null) : null;
  const poll = openPollChoices(pollDraft);
  const draft = useMemo(() => splitComposerDraft(props.value), [props.value]);
  const linked = useDraftHasTarget(
    draft.files,
    available && "target" in available ? available.target : undefined,
  );
  const currentTabReference = linked ? null : available;
  const text = draft.text;
  const changeText = useCallback(
    (next: string) => props.onChange(joinComposerDraft(next, draft.files)),
    [props.onChange, draft.files],
  );
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const rosterPick = useRef<AgentRosterPick | null>(null);
  const beforeInput = useRef<{ from: number; to: number } | null>(null);
  useEffect(() => {
    const pick = rosterPick.current;
    if (!pick) return;
    if (agentRosterPickIsPresent(pick, text)) return;
    rosterPick.current = null;
    props.onRosterPick?.(null);
  }, [text, props.onRosterPick]);
  useEffect(() => {
    const pick = rosterPick.current;
    if (
      !pick ||
      props.candidates.some(
        (candidate) =>
          candidate.id === pick.candidate.id && candidate.handle === pick.candidate.handle,
      )
    )
      return;
    rosterPick.current = null;
    props.onRosterPick?.(null);
  }, [props.candidates, props.onRosterPick]);
  useEffect(
    () => () => {
      rosterPick.current = null;
      props.onRosterPick?.(null);
    },
    [props.composerId, props.rosterScope],
  );
  const [caret, setCaret] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const workspaceId = useShownWorkspaceId();
  const [fileStage, setFileStage] = useState<{
    path: string;
    label: string;
    room?: { workspaceId: string; path: string; start: number; query: string };
    headings: readonly WorkspaceHeadingRecord[];
    loading: boolean;
  } | null>(null);
  const fileRequest = useRef(0);
  const [addingFiles, setAdding] = useState(0);
  const imports = props.backgroundDraft?.imports;
  const importing = useSyncExternalStore(
    props.backgroundDraft?.subscribe ?? (() => () => {}),
    imports?.pending ?? (() => false),
  );
  const [linking, setLinking] = useState(false);
  const adding = addingFiles + Number(linking || importing);
  const workRequest = useRef(0);
  const workScope = available && "scope" in available ? available.scope : null;
  useLayoutEffect(() => {
    setLinking(false);
    return () => {
      workRequest.current += 1;
    };
  }, [workScope, props.composerId, props.sending, props.disabled]);
  const [dropping, setDropping] = useState(false);
  const [attachOpen, setAttachOpen] = useState(false);
  const addRequest = useRef(0);
  const latest = useRef(props);
  latest.current = props;
  const sendNow = () => {
    addRequest.current += 1;
    workRequest.current += 1;
    latest.current.onSend();
  };
  const currentFileLoader = useRef(props.loadFileHeadings);
  currentFileLoader.current = props.loadFileHeadings;
  // When we complete a mention we must reposition the caret after React commits
  // the new value; this holds the pending caret target for the layout effect.
  const pendingCaret = useRef<number | null>(null);
  const focusEnd = () => {
    const node = textareaRef.current;
    if (!node) return;
    node.focus();
    node.setSelectionRange(node.value.length, node.value.length);
    setCaret(node.value.length);
  };
  useImperativeHandle(
    props.handle,
    () => ({
      focus: (options) => textareaRef.current?.focus(options),
      focusEnd,
      mention: (candidateId) => {
        const candidate = props.candidates.find((value) => value.id === candidateId);
        const pick = rosterPick.current;
        const node = textareaRef.current;
        if (!candidate) {
          node?.focus();
          return;
        }
        // Already mentioned: the caret goes back to the end, as on the first press.
        if (pick?.candidate.id === candidateId && agentRosterPickIsPresent(pick, text)) {
          focusEnd();
          return;
        }
        // A mention glued to a word is not a mention; give it its own word.
        const draft = text.length > 0 && !/\s$/u.test(text) ? `${text} ` : text;
        const from = draft.length;
        const value = `${draft}@${candidate.handle} `;
        pendingCaret.current = value.length;
        const next = !props.onRosterPick
          ? null
          : candidate.kind === "agent"
            ? { candidate, from, to: from + 1 + candidate.handle.length }
            : rosterPick.current;
        rosterPick.current = next;
        changeText(value);
        props.onRosterPick?.(next);
      },
    }),
    [props.candidates, text, changeText, props.onRosterPick],
  );
  const highlightFileOnOpen = useRef(false);
  // Only the slash menu promises headings. Direct @ completions and Link a file
  // in a Room still insert the whole file in one step.
  const headingAt = useRef<number | null>(null);
  const pollRef = useRef<HTMLFieldSetElement | null>(null);
  const focusPollOnOpen = useRef(false);

  const active = useMemo(
    () => (menuOpen ? activeMentionQuery(text, caret) : null),
    [caret, menuOpen, text],
  );
  // The heading list belongs to the @ query that opened it. Typing or
  // moving to another mention retires its read before Enter can use it.
  useLayoutEffect(() => {
    const room = fileStage?.room;
    if (room && (!active || room.start !== active.start || room.query !== active.query)) {
      setFileStage(null);
      setHighlight(0);
    }
  }, [active, fileStage]);
  const catalogQuery = useMemo(
    () => (menuOpen && !active ? activeCatalogQuery(text, caret) : null),
    [active, caret, menuOpen, text],
  );
  const hasFiles = (props.fileCandidates?.length ?? 0) > 0;
  const offersPoll = props.onPollChange !== undefined;
  const catalogRows = useMemo(
    () =>
      catalogQuery
        ? matchCatalogRows(catalogQuery.query, (id) =>
            id === "poll" ? offersPoll : id === "file" ? hasFiles : true,
          )
        : [],
    [catalogQuery, hasFiles, offersPoll],
  );
  const matches = useMemo(
    () => (active ? matchMentionCandidates(active.query, props.candidates) : []),
    [active, props.candidates],
  );
  const fileMatches = useMemo(() => {
    if (!active) return [];
    const needle = active.query.trim().toLocaleLowerCase();
    const files = [];
    for (const candidate of props.fileCandidates ?? []) {
      if (
        needle.length === 0 ||
        candidate.label.toLocaleLowerCase().includes(needle) ||
        candidate.path.toLocaleLowerCase().includes(needle)
      ) {
        files.push(candidate);
        if (files.length === 6) break;
      }
    }
    return files;
  }, [active, props.fileCandidates]);
  // Rooms normally use the link path directly. Check once per list instead of
  // searching it for every attachment on every keystroke.
  const hasAttachments = workspaceId !== null && draft.files.some((file) => "path" in file);
  const attachmentCandidates = useMemo(
    () =>
      hasAttachments && props.fileCandidates?.some((candidate) => candidate.readPath !== undefined)
        ? props.fileCandidates
        : undefined,
    [hasAttachments, props.fileCandidates],
  );
  const menuLength = fileStage
    ? fileStage.headings.length + 1
    : catalogQuery
      ? catalogRows.length
      : matches.length + fileMatches.length;
  const showMenu =
    fileStage !== null || ((active !== null || catalogQuery !== null) && menuLength > 0);

  const menuRef = useRef<HTMLUListElement | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const stackRef = useRef<HTMLDivElement | null>(null);
  const aboveRef = useRef<HTMLDivElement | null>(null);
  const [menuPosition, setMenuPosition] = useState<{
    left: number;
    top?: number;
    bottom?: number;
    maxHeight: number;
    placement: "above" | "below";
  }>({ left: 0, bottom: 0, maxHeight: 192, placement: "above" });
  // The menu floats off the whole composer, above it unless only below has
  // room, so it never covers the text, the toolbar, or a bar stacked on top.
  // Measured on open, when the composer or window resizes, and when the
  // list's rows change, not per key.
  const placeMenu = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    if (!showMenu) return;
    const menu = menuRef.current;
    const form = formRef.current;
    menu?.showPopover?.();
    if (!menu || !form) return;
    const stack = stackRef.current ?? form;
    const position = () => {
      const frame = form.getBoundingClientRect();
      const aboveTop = aboveRef.current?.firstElementChild?.getBoundingClientRect().top;
      const top = aboveTop !== undefined ? Math.min(frame.top, aboveTop) : frame.top;
      const above = top - MENU_GAP_PX - MENU_EDGE_PX;
      const below = window.innerHeight - frame.bottom - MENU_GAP_PX - MENU_EDGE_PX;
      const height = Math.min(192, menu.scrollHeight + 2);
      const down = height > above && below > above;
      const width = Math.min(256, window.innerWidth - 16);
      const left = Math.max(
        MENU_EDGE_PX,
        Math.min(frame.left, window.innerWidth - MENU_EDGE_PX - width),
      );
      const maxHeight = Math.max(0, Math.min(192, down ? below : above));
      setMenuPosition(
        down
          ? { left, top: frame.bottom + MENU_GAP_PX, maxHeight, placement: "below" }
          : { left, bottom: window.innerHeight - top + MENU_GAP_PX, maxHeight, placement: "above" },
      );
    };
    const scrolled = (event: Event) => {
      if (event.target !== menu) position();
    };
    const resized = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(position);
    resized?.observe(stack);
    position();
    placeMenu.current = position;
    window.addEventListener("resize", position);
    document.addEventListener("scroll", scrolled, true);
    return () => {
      placeMenu.current = null;
      resized?.disconnect();
      window.removeEventListener("resize", position);
      document.removeEventListener("scroll", scrolled, true);
    };
  }, [showMenu]);
  // A filtered or loaded list has a new height, so it may fit the other side.
  const fileLoading = fileStage?.loading ?? false;
  useLayoutEffect(() => {
    placeMenu.current?.();
  }, [menuLength, fileLoading]);

  useLayoutEffect(() => {
    if (pendingCaret.current !== null) return;
    if (headingAt.current !== active?.start) headingAt.current = null;
    if (!highlightFileOnOpen.current || !active) return;
    highlightFileOnOpen.current = false;
    setHighlight(fileMatches.length > 0 ? matches.length : 0);
  }, [active, fileMatches.length, matches.length]);

  useLayoutEffect(() => {
    if (pendingCaret.current === null) return;
    const target = pendingCaret.current;
    pendingCaret.current = null;
    const node = textareaRef.current;
    if (node) {
      node.focus();
      node.setSelectionRange(target, target);
      setCaret(target);
    }
  }, [props.value]);

  // After the caret effect, so a poll opened over a question takes focus
  // from the textarea that effect focused.
  useLayoutEffect(() => {
    if (!focusPollOnOpen.current || !poll) return;
    focusPollOnOpen.current = false;
    pollRef.current?.querySelector("input")?.focus();
  }, [poll]);

  useLayoutEffect(() => {
    // The loader is scoped to the active workspace. A response started with
    // the previous callback must never populate the next workspace's menu.
    fileRequest.current += 1;
    headingAt.current = null;
    setFileStage(null);
    setHighlight(0);
  }, [props.loadFileHeadings, workspaceId]);

  const syncCaret = () => {
    const node = textareaRef.current;
    if (node) setCaret(node.selectionStart ?? 0);
  };

  const openMenuFromCaret = () => {
    const node = textareaRef.current;
    const nextCaret = node?.selectionStart ?? 0;
    setCaret(nextCaret);
    setHighlight(0);
    setMenuOpen(true);
  };

  const replaceText = (
    from: number,
    to: number,
    insert: string,
    caretAfter = from + insert.length,
  ) => {
    pendingCaret.current = caretAfter;
    const pick = rosterPick.current;
    const next = mapAgentRosterPick(pick, { from, to, insertedLength: insert.length });
    rosterPick.current = next;
    const value = text.slice(0, from) + insert + text.slice(to);
    changeText(value);
    if (pick !== next) props.onRosterPick?.(next);
    return value;
  };

  const complete = (candidate: MentionCandidate) => {
    const current = activeMentionQuery(text, caret);
    if (!current) return;
    const result = applyMentionCompletion(text, current, candidate);
    pendingCaret.current = result.caret;
    setMenuOpen(false);
    const pick = !props.onRosterPick
      ? null
      : candidate.kind === "agent"
        ? { candidate, from: current.start, to: result.caret - 1 }
        : mapAgentRosterPick(rosterPick.current, {
            from: current.start,
            to: current.start + 1 + current.query.length,
            insertedLength: result.caret - current.start,
          });
    rosterPick.current = pick;
    changeText(result.value);
    props.onRosterPick?.(pick);
  };

  const completeFile = (reference: { path: string; headingAnchor?: string }) => {
    const current = activeMentionQuery(text, caret);
    if (!current) return;
    const token = `${formatChatFileReferenceToken(reference)} `;
    const end = current.start + 1 + current.query.length;
    setFileStage(null);
    setMenuOpen(false);
    replaceText(
      current.start,
      rosterPick.current?.from === end + 1 && text[end] === " " ? end + 1 : end,
      token,
    );
  };

  const currentTabLimitReached =
    workScope === null && extractChatFileReferences(props.value).length >= CHAT_FILE_REFERENCES_MAX;
  const linkCurrentWork = async (work: Extract<CurrentTabReference, { scope: string }>) => {
    const request = ++workRequest.current;
    setLinking(true);
    try {
      const reference = await work.make();
      if (request !== workRequest.current) return;
      const { value, onChange } = latest.current;
      if (!extractChatWorkReferenceTokens(value).some((token) => token.reference === reference)) {
        const current = splitComposerDraft(value);
        onChange(
          joinComposerDraft(current.text, [
            ...current.files,
            { text: formatChatWorkReferenceToken(reference) },
          ]),
        );
      }
      textareaRef.current?.focus();
    } catch (error) {
      if (request === workRequest.current)
        work.failed(error, () => {
          if (request === workRequest.current) void linkCurrentWork(work);
        });
    } finally {
      if (request === workRequest.current) setLinking(false);
    }
  };
  const insertCurrentTab = (reference: CurrentTabReference) => {
    if (currentTabLimitReached || adding > 0) return;
    if ("scope" in reference) {
      void linkCurrentWork(reference);
      return;
    }
    const separator = text && !/\s$/.test(text) ? " " : "";
    const next = `${text}${separator}${formatChatFileReferenceToken(reference)} `;
    pendingCaret.current = next.length;
    setFileStage(null);
    setMenuOpen(false);
    changeText(next);
  };

  const chooseFile = (candidate: FileMentionCandidate) => {
    const { path, label } = candidate;
    const load = props.loadFileHeadings;
    const readPath = candidate.readPath ?? path;
    const request = ++fileRequest.current;
    setHighlight(0);
    if (props.backgroundDraft && !load) {
      if (
        !active ||
        headingAt.current !== active.start ||
        !workspaceId ||
        fileKindForPath(readPath).displayKind !== "markdown"
      ) {
        completeFile({ path });
        return;
      }
      setFileStage({
        path,
        label,
        headings: [],
        loading: true,
        room: { workspaceId, path: readPath, ...active },
      });
      return;
    }
    setFileStage({ path, label, headings: [], loading: !!load });
    if (!load) return;
    void load(readPath)
      .catch(() => [])
      .then((headings) => {
        if (request !== fileRequest.current || load !== currentFileLoader.current) return;
        setFileStage({ path, label, headings, loading: false });
      });
  };

  // Removing a poll keeps its choices, and opening one brings them back, or
  // starts two empty ones. Focus goes to the first choice when the message
  // already holds the question, and otherwise stays on the question.
  const togglePoll = (question: string) => {
    if (!props.onPollChange) return;
    if (poll) {
      props.onPollChange({ choices: poll, open: false });
      return;
    }
    focusPollOnOpen.current = question.trim().length > 0;
    props.onPollChange({ choices: pollDraft?.choices ?? NEW_POLL, open: true });
  };

  const pickCatalogRow = (id: CatalogRowId) => {
    const current = activeCatalogQuery(text, caret);
    if (!current) return;
    const end = current.start + 1 + current.query.length;
    setHighlight(0);
    if (id === "poll") {
      setMenuOpen(false);
      const question = replaceText(current.start, end, "");
      if (!poll) togglePoll(question);
      return;
    }
    // The other rows are the @ menu: the / becomes an @ and the menu stays
    // open on the roster, or on the files for File or heading.
    headingAt.current = id === "file" ? current.start : null;
    highlightFileOnOpen.current = id === "file";
    replaceText(current.start, end, "@");
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // IME guard first: Enter during composition confirms the composed
    // characters — it must never accept a mention candidate or send, even
    // when the mention menu is open. Let the browser handle the keystroke.
    if (isComposingKey(event)) return;
    if (showMenu) {
      if (isOptionReturn(event)) {
        // ⌥↩ starts a new line here too, so it closes the menu and leaves
        // the key to the textarea.
        fileRequest.current += 1;
        setFileStage(null);
        setMenuOpen(false);
        return;
      }
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setHighlight((value) => (value + 1) % menuLength);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setHighlight((value) => (value - 1 + menuLength) % menuLength);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const index = Math.min(highlight, menuLength - 1);
        if (fileStage) {
          if (index === 0) completeFile({ path: fileStage.path });
          else {
            const heading = fileStage.headings[index - 1];
            if (heading) completeFile({ path: fileStage.path, headingAnchor: heading.anchor });
          }
        } else if (catalogQuery) {
          const row = catalogRows[index];
          if (row) pickCatalogRow(row);
        } else if (index < matches.length) {
          const candidate = matches[index];
          if (candidate) complete(candidate);
        } else {
          const candidate = fileMatches[index - matches.length];
          if (candidate) chooseFile(candidate);
        }
        return;
      }
      if (event.key === "Escape") {
        // Close the menu first; a second Escape reaches the parent (back-out).
        event.stopPropagation();
        fileRequest.current += 1;
        if (fileStage) {
          setFileStage(null);
          setHighlight(0);
          return;
        }
        setMenuOpen(false);
        return;
      }
    }
    // Matches the shared ChatComposer contract.
    if (isSendKey(event)) {
      event.preventDefault();
      if (adding === 0 && !latest.current.sendDisabled && !event.repeat) sendNow();
      return;
    }
    if (event.key === "Escape" && props.onEscape) {
      event.stopPropagation();
      props.onEscape();
    }
  };

  const listboxId = `${props.composerId}-mentions`;
  const boundedHighlight = Math.min(highlight, Math.max(0, menuLength - 1));
  // The textarea keeps focus, so only the list scrolls to show the option
  // the keys moved to.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (showMenu && menu) revealMenuRow(menu, menu.querySelector<HTMLElement>("[data-active]"));
  }, [showMenu, boundedHighlight, fileStage]);
  // Only a pointer that moves picks the active option, so a list that opens
  // or scrolls under a still pointer keeps the keys' choice.
  const hover = (index: number) => (event: { movementX: number; movementY: number }) => {
    if (movedPointer(event) && index !== boundedHighlight) setHighlight(index);
  };
  const { placement: menuPlacement, ...menuBox } = menuPosition;
  const activeDescendant = !showMenu
    ? undefined
    : fileStage
      ? `${listboxId}-file-section-${boundedHighlight}`
      : catalogQuery
        ? `${listboxId}-catalog-${catalogRows[boundedHighlight]}`
        : boundedHighlight < matches.length
          ? `${listboxId}-${matches[boundedHighlight]?.id}`
          : `${listboxId}-file-${boundedHighlight - matches.length}`;

  const startMention = () => {
    const node = textareaRef.current;
    if (!node) return;
    const at = node.selectionStart ?? text.length;
    // A trigger glued to a word is not a mention. Give it its own word.
    const trigger = at > 0 && !/\s/u.test(text[at - 1]!) ? " @" : "@";
    const separator = at === rosterPick.current?.from ? " " : "";
    replaceText(at, at, trigger + separator, at + trigger.length);
    openMenuFromCaret();
  };

  useEffect(
    () => () => {
      addRequest.current += 1;
      setAdding(0);
    },
    [props.composerId, props.onAddFiles],
  );

  const linkFiles = (request: number) => (paths: readonly string[]) => {
    const closed = request !== addRequest.current;
    if (closed && !props.backgroundDraft) return 0;
    const value = props.backgroundDraft?.get() ?? latest.current.value;
    const onChange = props.backgroundDraft?.set ?? latest.current.onChange;
    const room = CHAT_FILE_REFERENCES_MAX - extractChatFileReferences(value).length;
    const linked = paths.slice(0, Math.max(0, room));
    if (linked.length === 0) return paths.length;
    const current = splitComposerDraft(value);
    const added = linked.map((path) => ({ text: formatChatFileReferenceToken({ path }) }));
    if (!closed) textareaRef.current?.focus();
    onChange(joinComposerDraft(current.text, [...current.files, ...added]));
    return paths.length - linked.length;
  };

  const removeFile = (index: number) => {
    props.onChange(
      joinComposerDraft(
        text,
        draft.files.filter((_, at) => at !== index),
      ),
    );
    textareaRef.current?.focus();
  };

  const addFiles = (files?: readonly File[]) => {
    const add = props.onAddFiles;
    if (!add) return;
    const request = addRequest.current;
    const refused = () => {
      if (request === addRequest.current) refuse(formRef.current);
    };
    if (imports) {
      const attempt = () => {
        const finish = imports.begin();
        void add(linkFiles(request), files, refused, attempt).then(finish, finish);
      };
      attempt();
      return;
    }
    const done = () => {
      if (request === addRequest.current) setAdding((count) => count - 1);
    };
    setAdding((count) => count + 1);
    void add(linkFiles(request), files, refused).then(done, done);
  };

  const acceptFileDrag = (event: DragEvent<HTMLFormElement>) => {
    if (!props.onAddFiles || !dragCarriesFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setDropping(true);
  };

  useToastsAbove(formRef, props.pinned === true);
  const locked = props.sending || props.disabled === true;
  const empty = !props.allowEmptySend && props.value.trim().length === 0;
  // A poll sends once it has a question and two choices the engine accepts.
  const pollUnready =
    poll !== null && (props.value.trim().length === 0 || pollChoicesToSend(poll) === null);
  const sendDisabled =
    props.disabled === true || props.sendDisabled === true || empty || pollUnready || adding > 0;
  const pollBlock =
    poll !== null && props.onPollChange ? (
      <ComposerPoll
        rootRef={pollRef}
        testIdPrefix={props.testIdPrefix}
        choices={poll}
        disabled={locked}
        onChange={(choices) => props.onPollChange?.({ choices, open: true })}
        onRemove={() => {
          props.onPollChange?.({ choices: poll, open: false });
          textareaRef.current?.focus();
        }}
        onFocusQuestion={() => textareaRef.current?.focus()}
      />
    ) : null;
  // Where a chat's copies go, when the box knows: then Attach files sits on
  // the bar and says so before the picker opens, and a drop says so on hover.
  const attachInto = props.onAddFiles?.into;
  const destination =
    props.onAddFiles?.destination ??
    (attachInto === undefined ? null : chatFolderWords(attachInto));
  const room = props.backgroundDraft !== undefined;
  const handles = room
    ? new Set(chatMentionTokens(text).map((token) => normalizeHandle(token.handle)))
    : null;
  const addressed = handles
    ? props.candidates.filter(
        (candidate) =>
          candidate.kind === "agent" &&
          candidate.id !== "agent:" + props.pickedAgentId &&
          (candidate.id === "agent:" + props.replyAgentId ||
            handles.has(normalizeHandle(candidate.handle))),
      )
    : [];
  const combine = room && destination !== null;
  const addItems: MenuItem[] = [
    ...(props.agentActions ?? []),
    ...(room && !props.noMentions && props.candidates.length
      ? [
          {
            id: "mention-agent",
            label: "Mention an agent",
            icon: <AtSign size={14} aria-hidden />,
            onSelect: () => {
              textareaRef.current?.focus();
              startMention();
            },
          },
        ]
      : []),
    ...(props.onAddFiles && destination === null
      ? [
          {
            id: "add-files",
            label: "Add files",
            icon: <Paperclip size={14} aria-hidden />,
            testId: `${props.testIdPrefix}-add-files`,
            onSelect: () => addFiles(),
          },
        ]
      : []),
    ...(hasFiles
      ? [
          {
            id: "file",
            label: props.backgroundDraft ? "Link a file" : "Attach a page",
            icon: <FileText size={14} aria-hidden />,
            testId: `${props.testIdPrefix}-attach-page`,
            onSelect: () => {
              textareaRef.current?.focus();
              highlightFileOnOpen.current = true;
              startMention();
            },
          },
        ]
      : []),
    ...(offersPoll
      ? [
          {
            id: "poll",
            label: poll ? "Remove poll" : "Start a poll",
            icon: <ListChecks size={14} aria-hidden />,
            testId: `${props.testIdPrefix}-poll-toggle`,
            onSelect: () => {
              textareaRef.current?.focus();
              togglePoll(text);
            },
          },
        ]
      : []),
  ];
  const form = (
    <form
      ref={formRef}
      className={`relative flex shrink-0 flex-col overflow-hidden rounded-xl border border-ink/20 bg-bg transition-colors duration-75 focus-within:border-accent data-dropping:border-accent! ${COMPOSER_INSET[props.inset ?? "stream"]}`}
      data-dropping={dropping || undefined}
      onSubmit={(event) => {
        event.preventDefault();
        if (adding === 0 && !props.sendDisabled) sendNow();
      }}
      onDragEnter={acceptFileDrag}
      onDragOver={acceptFileDrag}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false);
      }}
      onDrop={(event) => {
        setDropping(false);
        const files = Array.from(event.dataTransfer.files);
        if (!props.onAddFiles || files.length === 0) return;
        event.preventDefault();
        addFiles(files);
      }}
    >
      {props.above || currentTabReference ? (
        <div ref={aboveRef}>
          {props.above}
          {currentTabReference ? (
            <div className="px-2 pt-2">
              <button
                type="button"
                aria-label={`Reference ${currentTabReference.label}`}
                title={currentTabReference.label}
                disabled={locked || currentTabLimitReached || adding > 0}
                className="inline-flex h-6 max-w-full items-center gap-1 rounded-full bg-panel-2 px-2 text-xs text-muted hover:bg-hover hover:text-ink disabled:opacity-40"
                onClick={() => insertCurrentTab(currentTabReference)}
              >
                <span aria-hidden>+</span>
                <span className="truncate">{currentTabReference.label}</span>
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
      {showMenu ? (
        <ul
          ref={menuRef}
          popover="manual"
          style={{ margin: 0, inset: "auto", ...menuBox, ...menuEnterFrom(menuPlacement) }}
          id={listboxId}
          data-testid={`${props.testIdPrefix}-${!fileStage && catalogQuery ? "catalog" : "mention-menu"}`}
          role="listbox"
          aria-label={
            fileStage
              ? `Mention ${fileStage.label}`
              : catalogQuery
                ? "Add to message"
                : "Mention a person, agent, or file"
          }
          className={`${MENU_FRAME} ${MENU_ENTER} fixed z-50 w-64 max-w-[calc(100vw-16px)]`}
        >
          {!fileStage && catalogQuery ? (
            <ComposerCatalogOptions
              listboxId={listboxId}
              testIdPrefix={props.testIdPrefix}
              rows={catalogRows}
              highlight={boundedHighlight}
              onPick={pickCatalogRow}
              onHover={hover}
            />
          ) : fileStage ? (
            <>
              <li role="presentation" className="mb-0.5 border-b border-line pb-0.5">
                <button
                  type="button"
                  data-testid={`${props.testIdPrefix}-file-stage-back`}
                  tabIndex={-1}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    fileRequest.current += 1;
                    setFileStage(null);
                    setHighlight(0);
                  }}
                  className="flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-left text-[12px] font-medium text-muted transition-colors hover:bg-hover hover:text-ink"
                >
                  <ChevronLeft size={13} aria-hidden className="shrink-0" />
                  <span className="min-w-0 truncate">{fileStage.label}</span>
                </button>
              </li>
              <li role="presentation">
                <MenuOption
                  id={`${listboxId}-file-section-0`}
                  active={boundedHighlight === 0}
                  data-testid={`${props.testIdPrefix}-file-mention-whole`}
                  onPick={() => completeFile({ path: fileStage.path })}
                  onMouseMove={hover(0)}
                >
                  <span className={`${MENU_ICON} text-subtle`}>
                    <FileText size={14} aria-hidden />
                  </span>
                  <span className={MENU_TITLE}>Whole file</span>
                  <span className={MENU_DETAIL}>{fileStage.path}</span>
                </MenuOption>
              </li>
              {fileStage.loading ? (
                <li role="presentation" className="px-2 py-1.5">
                  {fileStage.room && fileStage.room.workspaceId === workspaceId && (
                    <RoomHeadings
                      {...fileStage.room}
                      onLoaded={(headings) =>
                        setFileStage((current) =>
                          current === fileStage
                            ? { ...current, headings, loading: false }
                            : current,
                        )
                      }
                    />
                  )}
                  <PendingState label="Loading headings…" />
                </li>
              ) : null}
              {fileStage.headings.map((heading, headingIndex) => {
                const index = headingIndex + 1;
                return (
                  <li key={`${heading.anchor}:${heading.occurrence}`} role="presentation">
                    <MenuOption
                      id={`${listboxId}-file-section-${index}`}
                      active={boundedHighlight === index}
                      data-testid={`${props.testIdPrefix}-file-mention-heading`}
                      onPick={() =>
                        completeFile({ path: fileStage.path, headingAnchor: heading.anchor })
                      }
                      onMouseMove={hover(index)}
                      style={{ paddingLeft: `${8 + (heading.level - 1) * 8}px` }}
                    >
                      <span className={`${MENU_ICON} text-subtle`}>
                        <Hash size={14} aria-hidden />
                      </span>
                      <span className={MENU_LABEL}>{heading.text}</span>
                    </MenuOption>
                  </li>
                );
              })}
            </>
          ) : (
            <>
              {matches.length > 0 && fileMatches.length > 0 ? (
                <li role="presentation" className={MENU_SECTION}>
                  People &amp; agents
                </li>
              ) : null}
              {matches.map((candidate, index) => (
                <li key={`mention:${candidate.id}`} role="presentation">
                  <MenuOption
                    id={`${listboxId}-${candidate.id}`}
                    active={index === boundedHighlight}
                    data-testid={`${props.testIdPrefix}-mention-option`}
                    data-candidate-id={candidate.id}
                    onPick={() => complete(candidate)}
                    onMouseMove={hover(index)}
                  >
                    <ChatAvatar
                      size="strip"
                      name={candidate.label}
                      kind={candidate.kind === "agent" ? "agent" : "human"}
                      presentation={
                        candidate.kind === "agent" ? ownAgentPresentation : neutralPresentation
                      }
                    />
                    <span className={MENU_TITLE}>
                      <span className="sr-only">@</span>
                      {candidate.handle}
                    </span>
                    {(candidate.description ?? candidate.label).toLocaleLowerCase() ===
                    candidate.handle.toLocaleLowerCase() ? null : (
                      <span className={MENU_DETAIL}>
                        {candidate.description ?? candidate.label}
                      </span>
                    )}
                  </MenuOption>
                </li>
              ))}
              {matches.length > 0 && fileMatches.length > 0 ? (
                <li role="presentation" className={`${MENU_SECTION} mt-1`}>
                  Files
                </li>
              ) : null}
              {fileMatches.map((candidate, fileIndex) => {
                const index = matches.length + fileIndex;
                return (
                  <li key={`file:${candidate.path}`} role="presentation">
                    <MenuOption
                      id={`${listboxId}-file-${fileIndex}`}
                      active={index === boundedHighlight}
                      data-testid={`${props.testIdPrefix}-file-mention-option`}
                      data-path={candidate.path}
                      onPick={() => chooseFile(candidate)}
                      onMouseMove={hover(index)}
                    >
                      <span className={`${MENU_ICON} text-subtle`}>
                        <FileText size={14} aria-hidden />
                      </span>
                      <span className={MENU_TITLE}>{candidate.label}</span>
                      <span className={MENU_DETAIL}>{candidate.path}</span>
                    </MenuOption>
                  </li>
                );
              })}
            </>
          )}
        </ul>
      ) : null}

      {dropping && destination !== null ? (
        <div
          aria-hidden
          data-testid={`${props.testIdPrefix}-drop-hint`}
          className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-0.5 rounded-[inherit] bg-bg/90 px-4 text-center"
        >
          <span className="flex items-center gap-1.5 text-[13px] font-medium text-ink">
            <Paperclip size={14} aria-hidden className="text-accent" />
            Drop to save a copy in {destination}
          </span>
          <span className="text-[12px] text-muted">
            Anyone who can open that folder can see it.
          </span>
        </div>
      ) : null}
      {draft.files.length > 0 ? (
        <ComposerFiles
          testIdPrefix={props.testIdPrefix}
          files={draft.files}
          readPath={(path) =>
            attachmentCandidates?.find((candidate) => candidate.path === path)?.readPath ?? path
          }
          disabled={locked}
          onRemove={removeFile}
          className="px-3 pt-2.5"
        />
      ) : null}
      {props.backgroundDraft &&
        draft.files.some((file) => "path" in file && chatFileLook(file.path) === "video") && (
          <p className="px-3 pt-1 text-xs text-muted">
            A video attaches as a file. Some agents can’t watch it.
          </p>
        )}
      <label className="sr-only" htmlFor={props.composerId}>
        Message
      </label>
      {addressed.length > 0 && (
        <p className="px-3 pt-2 text-xs text-muted">
          Asking {addressed.map((a) => a.label).join(", ")} in Room
        </p>
      )}
      <textarea
        ref={textareaRef}
        id={props.composerId}
        data-testid={`${props.testIdPrefix}-composer`}
        value={text}
        disabled={locked}
        rows={1}
        // While a poll is open the message is its question.
        placeholder={poll ? "Ask a question" : props.placeholder}
        role="combobox"
        aria-expanded={showMenu}
        aria-controls={showMenu ? listboxId : undefined}
        aria-activedescendant={activeDescendant}
        aria-autocomplete="list"
        onBeforeInput={() => {
          if (!rosterPick.current) return;
          const node = textareaRef.current;
          beforeInput.current = node ? { from: node.selectionStart, to: node.selectionEnd } : null;
        }}
        onChange={(event) => {
          const nextValue = event.target.value;
          const nextCaret = event.target.selectionStart ?? nextValue.length;
          const pick = rosterPick.current;
          if (pick) {
            const delta = nextValue.length - text.length;
            const range = beforeInput.current;
            const edit =
              range && (range.from !== range.to || delta >= 0)
                ? { ...range, insertedLength: delta + range.to - range.from }
                : delta >= 0
                  ? { from: nextCaret - delta, to: nextCaret - delta, insertedLength: delta }
                  : { from: nextCaret, to: nextCaret - delta, insertedLength: 0 };
            const next = mapAgentRosterPick(pick, edit);
            rosterPick.current = next;
            if (next !== pick) props.onRosterPick?.(next);
          }
          beforeInput.current = null;
          setCaret(nextCaret);
          setMenuOpen(menuQueryAt(nextValue, nextCaret));
          setHighlight(0);
          changeText(nextValue);
        }}
        onPaste={(event) => {
          const files = Array.from(event.clipboardData.files);
          if (!props.onAddFiles || files.length === 0) return;
          if (event.clipboardData.getData("text/plain") !== "") return;
          event.preventDefault();
          addFiles(files);
        }}
        onKeyDown={onKeyDown}
        onKeyUp={syncCaret}
        onClick={() => {
          syncCaret();
          const node = textareaRef.current;
          setMenuOpen(node ? menuQueryAt(node.value, node.selectionStart ?? 0) : false);
        }}
        onBlur={() => {
          fileRequest.current += 1;
          setMenuOpen(false);
          setFileStage(null);
        }}
        className="field-sizing-content block max-h-60 min-h-[34px] w-full resize-none bg-transparent px-3 pb-0.5 pt-2.5 text-[14px] leading-[22px] text-ink outline-none placeholder:text-subtle focus:shadow-none!"
      />
      {adding > 0 ? (
        <div
          role="status"
          data-testid={`${props.testIdPrefix}-adding-files`}
          className="flex items-center gap-1.5 px-3 pt-1 text-[12px] text-muted"
        >
          <LoaderCircle size={12} aria-hidden className="animate-spin" />
          {linking
            ? "Adding link…"
            : destination !== null
              ? `Saving copies in ${destination}…`
              : "Adding files"}
        </div>
      ) : null}
      {pollBlock}
      <div data-composer-actions className="flex items-center gap-0.5 px-2 pb-2 pt-1">
        {room ? null : props.agentPicker}
        {addItems.length && !combine ? (
          <Menu
            label="Add"
            topLayer
            open={addOpen}
            onOpenChange={setAddOpen}
            width={176}
            align="start"
            items={addItems}
            trigger={(trigger) => (
              <button
                {...trigger}
                type="button"
                data-testid={`${props.testIdPrefix}-add`}
                aria-label="Add"
                title="Add"
                disabled={locked}
                className={BAR_BUTTON}
              >
                <Plus size={16} strokeWidth={1.9} aria-hidden />
              </button>
            )}
          />
        ) : null}
        {destination !== null ? (
          <Menu
            label={combine ? "Add to message" : "Attach files"}
            menuTestId="canvas-attachment-menu"
            topLayer
            open={attachOpen}
            onOpenChange={setAttachOpen}
            width={248}
            align="start"
            items={[
              {
                id: "choose",
                label: combine ? "Attach files…" : "Choose files…",
                icon: <Paperclip size={14} aria-hidden />,
                description: `Saves a copy in ${destination}`,
                testId: `${props.testIdPrefix}-attach-choose`,
                onSelect: () => addFiles(),
              },
              ...(combine ? addItems : []),
            ]}
            trigger={(trigger) => (
              <button
                {...trigger}
                type="button"
                data-testid={`${props.testIdPrefix}-attach`}
                aria-label={combine ? "Add to message" : "Attach files"}
                aria-description={`Saves a copy in ${destination}`}
                title={combine ? "Add to message" : "Attach files"}
                data-room-add={combine || undefined}
                disabled={locked || adding > 0}
                className={BAR_BUTTON}
              >
                {combine ? (
                  <Plus size={17} strokeWidth={1.9} aria-hidden />
                ) : (
                  <Paperclip size={16} strokeWidth={1.9} aria-hidden />
                )}
              </button>
            )}
          >
            <p
              data-testid={`${props.testIdPrefix}-attach-note`}
              className="border-t border-line px-2 pb-1 pt-1.5 text-[12px] leading-[17px] text-muted"
            >
              Anyone who can open {destination} can see the copy. You can also drop or paste files
              here.
            </p>
          </Menu>
        ) : null}
        {room ? props.agentPicker : null}
        {props.noMentions || room ? null : (
          <button
            type="button"
            aria-label="Mention"
            title="Mention a person or agent"
            tabIndex={-1}
            disabled={locked}
            onMouseDown={(event) => {
              // Insert "@" and open the roster without stealing textarea focus.
              event.preventDefault();
              startMention();
            }}
            className={BAR_BUTTON}
          >
            <AtSign size={16} strokeWidth={1.9} aria-hidden />
          </button>
        )}
        {props.agentOffer ? <AgentOffer offer={props.agentOffer} /> : <span className="flex-1" />}
        <ComposerSendButton
          testId={`${props.testIdPrefix}-send`}
          label={props.sendLabel}
          sending={props.sending}
          disabled={sendDisabled}
        />
      </div>
    </form>
  );
  return (
    <div ref={stackRef} className="@container/composer relative shrink-0">
      {form}
    </div>
  );
}
