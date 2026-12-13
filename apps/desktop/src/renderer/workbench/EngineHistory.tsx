import { formatChatDay, formatChatTime, formatClock, formatDayClock } from "../time";
import { basenameOf, dirnameOf } from "../path";
import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import {
  ChevronDown,
  ChevronRight,
  Cloud,
  FileArchive,
  FilePen,
  Folder,
  Info,
  Keyboard,
  Layers,
  Lock,
  Merge,
  PenLine,
  Plug,
  RotateCcw,
  Search,
  TriangleAlert,
  X,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { EmptyState, SecondaryButton } from "../ui/controls";
import { middleClick } from "../ui/middleClick";
import { EMPTY_ART } from "./EmptyArt";
import { NameLine } from "../ui/NameLine";
import { ObjectGlyph } from "../ui/KindGlyph";
import { useCallback, useId, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { LegendList } from "@legendapp/list/react";
import { isCaptureRecoveryOrigin } from "@dohc/workspace-contracts/engine";
import {
  AGENT_RUN_UNDO_CORRELATION_PREFIX,
  REVERSE_AGENT_RUN_UNDO_CORRELATION_PREFIX,
  isReversibleRestoreBatchCorrelationId,
} from "@dohc/workspace-contracts/agent-run-undo";
import {
  HISTORY_MAX_SOURCES,
  type EngineMomentRecord,
  type SyncStatusResult,
  type TimelineEntry,
} from "../../ipc/bridgeContract";
import { chatAuthorLabel, usePersonalAgentNames } from "./chatMessages";
import { ChatAvatar, LinkMark } from "./ChatAvatar";
import { neutralPresentation } from "./actorPresentation";
import { isPersonalAgentId } from "./chosenColors";

interface EngineHistoryGroup {
  key: string;
  // A run lists one agent's edits to one file; a pass lists the files it
  // changed; a burst lists one source's quick edits to several files.
  run: boolean;
  burst?: true;
  summary: string;
  recordedAtMs: number;
  correlationId?: string;
  agentRunId?: string;
  moments: EngineMomentRecord[];
}

type VersionEntry = Extract<TimelineEntry, { kind: "version" }>;
type CollectionEntry = Extract<TimelineEntry, { kind: "collection" }>;

export type TimelineItem =
  | { kind: "files"; key: string; group: EngineHistoryGroup }
  | { kind: "version"; key: string; version: VersionEntry["version"] }
  | { kind: "collection"; key: string; entry: CollectionEntry };

// The Collections a timeline can name and open on their History, with each
// operation's label by its name. A Collection this computer cannot open has
// no `openHistory`.
export type HistoryCollections = ReadonlyMap<
  string,
  {
    name: string;
    operationLabels?: ReadonlyMap<string, string>;
    openHistory?: () => void;
  }
>;

// History still taking in recent changes. Nothing failed and the reader has
// nothing to do, so it offers no control: the next read replaces it.
export function HistoryUpdating(props: { testId: string; className?: string }) {
  return (
    <p
      role="status"
      data-testid={props.testId}
      className={`m-0 flex items-center gap-2 text-xs text-muted ${props.className ?? ""}`}
    >
      <span aria-hidden className={MARK_BOX}>
        <span className="size-2 animate-pulse rounded-full bg-accent" />
      </span>
      Adding recent changes to History…
    </p>
  );
}

// Whether main's status shows the Notices row "History paused": capture
// failed, and not because the store was refused, which has its own notice.
export function isHistoryPaused(syncStatus: SyncStatusResult | null | undefined): boolean {
  return syncStatus?.historyCaptureFailed === true && !syncStatus.engineStoreRefused;
}

// History stopped recording: main's status says capture failed, and the
// Notices row says why. Rereading doesn't end it, so it offers no control. It
// also heads a page read during the pause, which may be missing changes. Its
// dot sits in a row's icon slot, so the words start where the names do.
export function HistoryPaused(props: { testId: string; className?: string }) {
  return (
    <p
      role="status"
      data-testid={props.testId}
      className={`m-0 flex items-center gap-2 text-xs text-muted ${props.className ?? ""}`}
    >
      <span aria-hidden className={MARK_BOX}>
        <span className="size-2 rounded-full bg-warning" />
      </span>
      History paused
    </p>
  );
}

function writtenName(summary: string, path: string): { at: number; written: string } | null {
  for (const written of [path, basenameOf(path)]) {
    const at = summary.lastIndexOf(written);
    const end = at + written.length;
    if (
      at >= 0 &&
      (at === 0 || /[\s/]/u.test(summary[at - 1]!)) &&
      (end === summary.length || /[\s,;:)!?]/u.test(summary[end]!))
    ) {
      return { at, written };
    }
  }
  return null;
}

function writtenSummary(summary: string, path: string): string {
  const found = writtenName(summary, path);
  if (found === null) return summary;
  const folder = dirnameOf(found.written);
  return `${summary.slice(0, found.at)}${folder ? `${folder}/` : ""}${fileDisplayName(path)}${summary.slice(found.at + found.written.length)}`;
}

// The list label for one moment: its real engine summary when it has one,
// else calm product copy derived from the operation.
export function engineMomentSummary(
  moment: Pick<
    EngineMomentRecord,
    "summary" | "operation" | "path" | "contentKind" | "byteLength"
  > &
    Partial<Pick<EngineMomentRecord, "origin" | "correlationId">>,
): string {
  if (
    moment.origin === "restore" &&
    moment.correlationId?.startsWith(AGENT_RUN_UNDO_CORRELATION_PREFIX)
  ) {
    return "Undid agent run";
  }
  if (
    moment.origin === "restore" &&
    moment.correlationId?.startsWith(REVERSE_AGENT_RUN_UNDO_CORRELATION_PREFIX)
  ) {
    return "Undid restore";
  }
  if (moment.summary) return writtenSummary(moment.summary, moment.path);
  if (moment.operation === "rename") return `Renamed to ${fileDisplayName(moment.path)}`;
  if (moment.operation === "delete") return `Deleted ${fileDisplayName(moment.path)}`;
  if (moment.contentKind === "binary") {
    return `Updated ${fileDisplayName(moment.path)} (${moment.byteLength ?? 0} bytes)`;
  }
  return `Edited ${fileDisplayName(moment.path)}`;
}

function engineOperationLabel(moment: EngineMomentRecord): string {
  if (moment.operation === "delete") return "Deleted";
  if (moment.operation === "rename") return "Renamed";
  return "Changed";
}

// One human label for where a moment came from. Engine moments are
// actor-neutral by default (origin, not author).
export function engineOriginLabel(origin: EngineMomentRecord["origin"]): string {
  switch (origin) {
    case "local-file":
      // A file scan also picks up sources dohc just wrote, such as a new form.
      return "Changed on disk";
    case "restore":
      return "Restore";
    case "sync":
      return "Sync";
    case "api":
      return "dohc";
    case "ydoc":
      return "Edited in dohc";
    // Text capture kept when its file changed outside dohc, in the words
    // of its notice. Dismissing or restoring it leaves the same change.
    case "capture-recovery":
    case "capture-recovery-cleared":
      return "Text kept";
    // Text a change from elsewhere removed without having seen it.
    case "merge-removal":
    case "merge-removal-cleared":
      return "Text removed";
    default:
      return "Unknown source";
  }
}

// A moment authored by a dohc-tracked agent run displays as
// "the agent name" (the same formatting rule the chat rail uses via
// chatAuthorLabel), and one a Collection automation authored as the
// automation's name and its Collection. An Edit link's direct file write
// names the link and a short id for its holder; an app submission names the
// holder with the same short id, so it never reads like an Edit link's write. A
// restore names this computer's person who made it; their other edits read as a local file
// edit or a live edit. A live edit the relay admitted from an account or link
// holder names them. Everything else keeps its actor-neutral origin label.
export function engineMomentSourceLabel(moment: SourcedMoment): string {
  return sourceName(moment) ?? engineOriginLabel(moment.origin);
}

type SourcedMoment = Pick<
  EngineMomentRecord,
  | "origin"
  | "correlationId"
  | "agentAuthorName"
  | "personAuthorName"
  | "liveAuthorName"
  | "publicAuthor"
  | "linkAuthor"
  | "automationAuthor"
  | "namedAuthor"
  | "authorLabels"
  | "authors"
  | "authorPresentations"
>;

// Your personal agent's id when it made the moment, so its name and color come
// from your roster. Only main can say an author is yours. Anyone who can write
// to a workspace can claim an agent id, so a claim alone keeps its own name.
function personalAuthorId(
  moment: Pick<EngineMomentRecord, "authors" | "authorPresentations">,
): string | undefined {
  const author = moment.authors?.[0];
  return author?.kind === "agent" &&
    isPersonalAgentId(author.agentId) &&
    moment.authorPresentations?.[0]?.self === true
    ? author.agentId
    : undefined;
}

function isHeldChangeMoment(moment: SourcedMoment): boolean {
  return (
    moment.origin === "capture-recovery-cleared" &&
    (moment.correlationId?.startsWith("held-change:drop:") === true ||
      moment.correlationId?.startsWith("held-change:undo:") === true)
  );
}

function sourceName(moment: SourcedMoment): string | undefined {
  if (
    (moment.origin === "restore" || isHeldChangeMoment(moment)) &&
    moment.personAuthorName !== undefined
  )
    return moment.personAuthorName;
  if (moment.authorLabels) {
    const [first, second, third, ...rest] = moment.authorLabels;
    const shown = [first, second, third]
      .filter((label): label is string => label !== undefined)
      .join(", ");
    return rest.length ? `${shown} and ${rest.length} more` : shown;
  }
  if (moment.liveAuthorName) return moment.liveAuthorName;
  if (moment.publicAuthor)
    return `Link holder ${moment.publicAuthor.principalId.replace(/^public_/, "").slice(0, 8)}`;
  if (moment.linkAuthor) return `Edit link · holder ${moment.linkAuthor.principalId.slice(0, 8)}`;
  if (moment.automationAuthor) {
    const { name, collection } = moment.automationAuthor;
    return collection === undefined ? name : `${name} in ${collection}`;
  }
  if (moment.namedAuthor) return moment.namedAuthor.label;
  return moment.agentAuthorName !== undefined
    ? chatAuthorLabel({
        authorKind: "agent",
        authorDisplayName: moment.agentAuthorName,
        authorAgentId: personalAuthorId(moment),
      })
    : undefined;
}

// The group-level author: the shared agent author name when every moment in
// the group carries the same one from the same kind of agent, else undefined
// (mixed or neutral groups stay unlabeled — never a guessed attribution).
export function groupAgentAuthorName(
  moments: readonly Pick<EngineMomentRecord, "agentAuthorName" | "authorPresentations">[],
): string | undefined {
  const first = moments[0];
  if (first?.agentAuthorName === undefined) return undefined;
  return moments.every(
    (moment) =>
      moment.agentAuthorName === first.agentAuthorName &&
      connectedAuthor(moment, 0) === connectedAuthor(first, 0),
  )
    ? first.agentAuthorName
    : undefined;
}

function connectedAuthor(
  moment: Pick<EngineMomentRecord, "authorPresentations">,
  index: number,
): boolean {
  return moment.authorPresentations?.[index]?.connected === true;
}

// The one agent or person that made a moment, by their stable id. Two agents
// can share a name, so a name never joins two ids. Every connected agent is
// the unnamed agent, so the name each gave keeps them apart. Another account
// can claim your personal agent's id, so only your own agent's edits are self.
function soleAuthorKey(moment: EngineMomentRecord): string | undefined {
  const [author, ...others] = moment.authors ?? [];
  if (author === undefined || others.length > 0) return undefined;
  if (author.kind === "agent") {
    return `agent:${JSON.stringify([author.agentId, author.agentName ?? null, moment.authorPresentations?.[0]?.self === true])}`;
  }
  if (author.kind === "named") return `named:${author.userId}`;
  return author.kind === "human" ? `human:${author.humanId}` : undefined;
}

export function soleAgentRunId(
  moment: Pick<EngineMomentRecord, "origin" | "authors">,
): string | undefined {
  if (moment.origin === "restore" || isCaptureRecoveryOrigin(moment.origin)) return undefined;
  const [author, ...others] = moment.authors ?? [];
  if (author?.kind !== "agent" || others.length > 0) return undefined;
  return author.agentRunId;
}

export function reversibleRestoreBatchId(
  moment: Pick<EngineMomentRecord, "origin" | "correlationId">,
): string | undefined {
  if (moment.origin !== "restore") return undefined;
  return isReversibleRestoreBatchCorrelationId(moment.correlationId)
    ? moment.correlationId
    : undefined;
}

// An edit a run can hold. A restore and kept typing each keep a row of
// their own, so they are never folded out of sight.
function runEdit(moment: EngineMomentRecord): boolean {
  return (
    moment.operation === "write" &&
    moment.origin !== "restore" &&
    !isCaptureRecoveryOrigin(moment.origin)
  );
}

// Whether `older` continues the run `newer` is in: the same agent or person
// editing the same file, on the same day.
function continuesRun(newer: EngineMomentRecord, older: EngineMomentRecord): boolean {
  const author = soleAuthorKey(newer);
  return (
    author !== undefined &&
    author === soleAuthorKey(older) &&
    soleAgentRunId(newer) === soleAgentRunId(older) &&
    newer.path === older.path &&
    runEdit(newer) &&
    runEdit(older) &&
    dayKey(newer.recordedAtMs) === dayKey(older.recordedAtMs)
  );
}

const BURST_GAP_MS = 5 * 60_000;

function burstEdit(moment: EngineMomentRecord): boolean {
  return runEdit(moment) && !moment.summary && soleAgentRunId(moment) === undefined;
}

function unclaimed(moment: EngineMomentRecord): boolean {
  return (
    (moment.authors ?? []).every((author) => author.kind === "unattributed") &&
    engineMomentAuthorName(moment) === undefined
  );
}

function continuesBurst(newer: EngineMomentRecord, older: EngineMomentRecord): boolean {
  const author = soleAuthorKey(newer);
  return (
    burstEdit(newer) &&
    burstEdit(older) &&
    newer.path !== older.path &&
    (author === undefined
      ? unclaimed(newer) && unclaimed(older)
      : author === soleAuthorKey(older)) &&
    engineMomentSourceLabel(newer) === engineMomentSourceLabel(older) &&
    dayKey(newer.recordedAtMs) === dayKey(older.recordedAtMs)
  );
}

function continuesAgentRun(newer: EngineMomentRecord, older: EngineMomentRecord): boolean {
  const runId = soleAgentRunId(newer);
  const author = soleAuthorKey(newer);
  return (
    runId !== undefined &&
    author !== undefined &&
    runId === soleAgentRunId(older) &&
    author === soleAuthorKey(older) &&
    dayKey(newer.recordedAtMs) === dayKey(older.recordedAtMs)
  );
}

// When a change happened. Only a Collection change can be undated.
function ownTime(entry: TimelineEntry): number | null {
  if (entry.kind === "file") return entry.moment.recordedAtMs;
  if (entry.kind === "version") return entry.version.createdAtMs;
  return entry.change.recordedAtMs;
}

// Main merges each Collection's changes newest revision first. An undated
// change takes its neighbour's time to sort by, or sorts last and holds its
// Collection's older dated changes back behind it. A stable sort of every
// loaded page by each change's own time keeps main's order elsewhere, puts
// those dated changes under their own day, and puts undated changes last.
function byOwnTime(entries: readonly TimelineEntry[]): TimelineEntry[] {
  return [...entries].sort((a, b) => {
    const at = ownTime(a),
      bt = ownTime(b);
    if (at === bt) return 0;
    if (at === null) return 1;
    return bt === null ? -1 : bt - at;
  });
}

// Whether the file moment at `index` and the one after it are files of one pass.
function startsPassAt(entries: readonly TimelineEntry[], index: number): boolean {
  const entry = entries[index];
  const next = entries[index + 1];
  return (
    entry?.kind === "file" &&
    entry.moment.correlationId !== undefined &&
    next?.kind === "file" &&
    next.moment.correlationId === entry.moment.correlationId &&
    soleAgentRunId(next.moment) === soleAgentRunId(entry.moment)
  );
}

// Orders entries by their own time, then groups consecutive file moments that
// share a correlationId (one pass records its per-file moments contiguously on the
// capture chain). A version or Collection row between them ends the group.
// One agent's or person's consecutive edits to one file fold into a run,
// keyed by its oldest edit so a new edit on top keeps the row. Each edit may
// carry its own one-moment operation; a moment of a multi-file pass never
// joins a run. One source's quick edits to other files fold into a burst.
// Other moments stay single.
export function groupTimeline(loaded: readonly TimelineEntry[]): TimelineItem[] {
  const items: TimelineItem[] = [];
  const entries = byOwnTime(loaded);
  for (const [index, entry] of entries.entries()) {
    if (entry.kind === "version") {
      items.push({ kind: "version", key: `version:${entry.version.id}`, version: entry.version });
      continue;
    }
    if (entry.kind === "collection") {
      items.push({
        kind: "collection",
        key: `collection:${entry.datasetId}:${entry.change.revision}`,
        entry,
      });
      continue;
    }
    const { moment } = entry;
    const previous = items[items.length - 1];
    const runId = soleAgentRunId(moment);
    if (
      previous?.kind === "files" &&
      moment.correlationId !== undefined &&
      previous.group.correlationId === moment.correlationId &&
      previous.group.agentRunId === runId
    ) {
      previous.group.moments.push(moment);
      if (
        moment.origin === "restore" &&
        moment.correlationId.startsWith(AGENT_RUN_UNDO_CORRELATION_PREFIX)
      ) {
        previous.group.summary = "Undid agent run";
      } else if (
        moment.origin === "restore" &&
        moment.correlationId.startsWith(REVERSE_AGENT_RUN_UNDO_CORRELATION_PREFIX)
      ) {
        previous.group.summary = "Undid restore";
      } else if (previous.group.agentRunId !== undefined) {
        previous.group.summary = "Agent run";
      }
      continue;
    }
    const next = entries[index + 1];
    const startsPass = startsPassAt(entries, index);
    if (
      previous?.kind === "files" &&
      (previous.group.run || previous.group.moments.length === 1) &&
      !startsPass &&
      continuesRun(previous.group.moments[previous.group.moments.length - 1]!, moment)
    ) {
      previous.group.moments.push(moment);
      previous.group.run = true;
      if (previous.group.agentRunId !== undefined && runId !== previous.group.agentRunId) {
        delete previous.group.agentRunId;
      }
      previous.key = previous.group.key = moment.id;
      continue;
    }
    if (
      previous?.kind === "files" &&
      previous.group.agentRunId !== undefined &&
      previous.group.agentRunId === runId &&
      continuesAgentRun(previous.group.moments[previous.group.moments.length - 1]!, moment)
    ) {
      previous.group.moments.push(moment);
      previous.group.run = false;
      previous.group.summary = "Agent run";
      delete previous.group.correlationId;
      previous.key = previous.group.key = moment.id;
      continue;
    }
    if (
      previous?.kind === "files" &&
      (previous.group.burst === true ||
        (previous.group.moments.length === 1 && previous.group.agentRunId === undefined)) &&
      !startsPass &&
      !(
        next?.kind === "file" &&
        !startsPassAt(entries, index + 1) &&
        continuesRun(moment, next.moment)
      ) &&
      previous.group.moments[0]!.recordedAtMs - moment.recordedAtMs <= BURST_GAP_MS &&
      continuesBurst(previous.group.moments[previous.group.moments.length - 1]!, moment)
    ) {
      previous.group.moments.push(moment);
      previous.group.burst = true;
      previous.group.summary = "Edited";
      delete previous.group.correlationId;
      previous.key = previous.group.key = moment.id;
      continue;
    }
    items.push({
      kind: "files",
      key: moment.id,
      group: {
        key: moment.id,
        run: false,
        summary: engineMomentSummary(moment),
        recordedAtMs: moment.recordedAtMs,
        ...(moment.correlationId !== undefined ? { correlationId: moment.correlationId } : {}),
        ...(runId !== undefined ? { agentRunId: runId } : {}),
        moments: [moment],
      },
    });
  }
  return items;
}

export type MomentStep = { momentId: string; path: string };
export type MomentSteps = { older: MomentStep | null; newer: MomentStep | null };

// Each loaded change's nearest older and newer change to the same file, so
// the diff page can step through one file's History. One pass, newest first.
export function fileMomentSteps(entries: readonly TimelineEntry[]): Map<string, MomentSteps> {
  const steps = new Map<string, MomentSteps>();
  const newest = new Map<string, MomentStep>();
  for (const entry of entries) {
    if (entry.kind !== "file") continue;
    const step = { momentId: entry.moment.id, path: entry.moment.path };
    const newer = newest.get(step.path) ?? null;
    if (newer) steps.get(newer.momentId)!.older = step;
    steps.set(step.momentId, { older: null, newer });
    newest.set(step.path, step);
  }
  return steps;
}

function automationName(automation: NonNullable<CollectionEntry["change"]["automation"]>): string {
  return (
    automation.name ?? automation.automationId.slice(automation.automationId.lastIndexOf("#") + 1)
  );
}

// Main is where the workspace starts, not a version someone created.
export function versionMarkerTitle(version: VersionEntry["version"]): string {
  return version.kind === "main" ? "Workspace created" : `Created version ${version.name}`;
}

// A Collection change in the person's words. A rules change says so; a
// record change takes its operation's label when the Collection's
// definition names it, else the Collection it changed.
export function collectionChangeTitle(entry: CollectionEntry, label: string | undefined): string {
  if (entry.change.schema) return "Changed fields and rules";
  return label ?? `Changed ${entry.name}`;
}

// The agent that approved a Collection's rules, if one did.
function approvalAgentName(change: CollectionEntry["change"]): string | undefined {
  const agent = change.approvalAgent;
  return agent
    ? chatAuthorLabel({ authorKind: "agent", authorDisplayName: agent.label ?? "Agent" })
    : undefined;
}

function changeAuthor(change: CollectionEntry["change"]): string | undefined {
  const { by } = change;
  if (!by) return undefined;
  const author = by.person ? `${by.name} for ${by.person}` : by.name;
  return by.app ? `${author} via ${by.app}` : author;
}

function timelineSearchText(
  item: TimelineItem,
  labelOf: (entry: CollectionEntry) => string | undefined,
): string {
  if (item.kind === "version") return versionMarkerTitle(item.version).toLowerCase();
  if (item.kind === "collection") {
    const { name, change } = item.entry;
    return [
      collectionChangeTitle(item.entry, labelOf(item.entry)),
      name,
      change.operation,
      changeAuthor(change) ?? "",
      approvalAgentName(change) ?? "",
      change.automation ? automationName(change.automation) : "",
    ]
      .join("\n")
      .toLowerCase();
  }
  return [
    item.group.summary,
    ...item.group.moments.flatMap((moment) => [
      moment.path,
      engineMomentSummary(moment),
      momentAuthorLabel(moment),
      ...(moment.authorLabels ?? []),
    ]),
  ]
    .join("\n")
    .toLowerCase();
}

// Which day heading an item sits under. Undated Collection changes come
// last, under the one "Date unknown" heading.
function itemPlacement(item: TimelineItem): number | null {
  if (item.kind === "files") return item.group.recordedAtMs;
  if (item.kind === "version") return item.version.createdAtMs;
  return item.entry.change.recordedAtMs;
}

// The oldest item with a time. A page that follows it lists older dated
// changes, which sort in after it; undated ones stay last.
function oldestDated(items: readonly TimelineItem[]): TimelineItem | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (itemPlacement(items[index]!) !== null) return items[index];
  }
  return undefined;
}

function dayKey(recordedAtMs: number): string {
  const recordedAt = new Date(recordedAtMs);
  const month = String(recordedAt.getMonth() + 1).padStart(2, "0");
  const day = String(recordedAt.getDate()).padStart(2, "0");
  return `${recordedAt.getFullYear()}-${month}-${day}`;
}

// Today, Yesterday, then the date, as chat's day dividers say it.
function formatDay(recordedAtMs: number | null): { label: string; dateTime: string | null } {
  if (recordedAtMs === null) return { label: "Date unknown", dateTime: null };
  return {
    label: formatChatDay(recordedAtMs),
    dateTime: dayKey(recordedAtMs),
  };
}

// "Budget", "Budget and Guests", "Budget, Guests, Tasks and 2 more", or
// "2 Collections" when this computer knows none of their names.
export function collectionListPhrase(names: readonly string[], total: number): string {
  const shown = names.slice(0, 3);
  const rest = total - shown.length;
  if (shown.length === 0) return `${total} Collection${total === 1 ? "" : "s"}`;
  if (rest > 0) return `${shown.join(", ")} and ${rest} more`;
  return shown.length === 1 ? shown[0]! : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
}

// What a partial timeline's warning row shows; its sentence is the tooltip.
function missingSourcesShort(
  unavailable: readonly { datasetId: string }[],
  nameOf: (datasetId: string) => string | undefined,
): string | null {
  const names = unavailable.flatMap((source) => nameOf(source.datasetId) ?? []);
  return unavailable.length
    ? `dohc could not load ${collectionListPhrase(names, unavailable.length)}.`
    : null;
}

export function missingSourcesWords(
  unavailable: readonly { datasetId: string }[],
  omitted: number,
  nameOf: (datasetId: string) => string | undefined,
): { unavailable: string | null; omitted: string | null } {
  const names = unavailable.flatMap((source) => nameOf(source.datasetId) ?? []);
  return {
    unavailable: unavailable.length
      ? `dohc could not load changes from ${collectionListPhrase(names, unavailable.length)}.`
      : null,
    omitted:
      omitted > 0
        ? `History includes ${countFormat.format(HISTORY_MAX_SOURCES)} of ${countFormat.format(HISTORY_MAX_SOURCES + omitted)} Collections. For another Collection, open it and choose History.`
        : null,
  };
}

export const MARK_BOX = "grid size-[18px] shrink-0 place-items-center";
const ROW_BASE = `flex w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-[13px] leading-5 transition-colors dohc-focus-row`;
const ROW = `${ROW_BASE} h-8`;
const WHEN = "shrink-0 pl-2 text-[12px] tabular-nums text-subtle @max-[17.5rem]:sr-only";
const LINE = "flex min-w-0 flex-1 items-center gap-2 text-muted";
const ONE_LINE = `flex h-7 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-[13px] transition-colors dohc-focus-row`;
const rowTone = (selected: boolean) =>
  selected ? "bg-selected text-ink font-medium" : "text-muted hover:bg-hover hover:text-ink";
const countFormat = new Intl.NumberFormat();

// A count of what has loaded: "3,029", or "49+" read as "49 or more" while
// earlier changes remain.
function LoadedCount(props: { count: number; more?: boolean; noun: string }) {
  const count = countFormat.format(props.count);
  if (!props.more)
    return (
      <span className="tabular-nums">
        {count} {props.noun}
      </span>
    );
  return (
    <span className="tabular-nums">
      <span aria-hidden>
        {count}+ {props.noun}
      </span>
      <span className="sr-only">
        {count} or more {props.noun}
      </span>
    </span>
  );
}

// Who made a change, as chats draw them: an agent's square, a person's face,
// an automation's mark, a share link's ring. A change with no one author,
// or several, draws the caller's `fallback`.
// A change as a face and a name credit it. A change's diff page reads it
// without its place in the list.
type CreditedMoment = Omit<EngineMomentRecord, "momentOrder">;

export function MomentAuthor(props: { moment: CreditedMoment; fallback: ReactNode }) {
  const { moment } = props;
  const presentation = moment.authorPresentations?.[0] ?? neutralPresentation;
  if (moment.agentAuthorName !== undefined) {
    const personal = personalAuthorId(moment);
    return personal === undefined ? (
      <ChatAvatar
        presentation={presentation}
        name={moment.agentAuthorName}
        kind="agent"
        size="strip"
      />
    ) : (
      <ChatAvatar
        presentation={{ ...presentation, agentId: personal }}
        name={chatAuthorLabel({
          authorKind: "agent",
          authorDisplayName: moment.agentAuthorName,
          authorAgentId: personal,
        })}
        kind="agent"
        size="strip"
      />
    );
  }
  if (moment.automationAuthor)
    return (
      <ChatAvatar
        presentation={presentation}
        name={moment.automationAuthor.name}
        kind="automation"
        size="strip"
      />
    );
  const person =
    moment.namedAuthor?.label ??
    moment.personAuthorName ??
    (moment.authors?.[0]?.kind === "human" ? moment.liveAuthorName : undefined);
  if (person !== undefined)
    return <ChatAvatar presentation={presentation} name={person} kind="human" size="strip" />;
  if (moment.publicAuthor || moment.linkAuthor || moment.liveAuthorName !== undefined)
    return <LinkMark />;
  return <>{props.fallback}</>;
}

// Where a change with no one author came from, as a mark the size of an
// avatar. Its title names the origin; an unknown origin is a dot.
const ORIGIN_MARKS: Partial<Record<EngineMomentRecord["origin"], LucideIcon>> = {
  "local-file": FilePen,
  ydoc: PenLine,
  sync: Cloud,
  restore: RotateCcw,
  "capture-recovery": Keyboard,
  "capture-recovery-cleared": Keyboard,
  "merge-removal": Merge,
  "merge-removal-cleared": Merge,
};

export function OriginMark(props: { moment: CreditedMoment }) {
  const Icon = ORIGIN_MARKS[props.moment.origin];
  return (
    <span
      aria-hidden
      title={engineMomentSourceLabel(props.moment)}
      className={`${MARK_BOX} text-subtle`}
    >
      {Icon ? (
        <Icon size={14} strokeWidth={1.9} />
      ) : (
        <span className="size-1 rounded-full bg-subtle" />
      )}
    </span>
  );
}

// What a change did, in one file's History, where the file goes without
// saying: its own summary, else its operation.
export function fileMomentSummary(
  moment: Pick<EngineMomentRecord, "summary" | "operation" | "path">,
): string {
  if (moment.summary) return writtenSummary(moment.summary, moment.path);
  if (moment.operation === "rename") return `Renamed to ${fileDisplayName(moment.path)}`;
  return moment.operation === "delete" ? "Deleted" : "Edited";
}

// Who a row names beside its face. A change by this computer's person shows
// their face, so it names them too, unless it holds kept typing, which says
// so instead. Everyone else is named as History sources name them.
function momentAuthorLabel(moment: CreditedMoment): string {
  return engineMomentAuthorName(moment) ?? engineOriginLabel(moment.origin);
}

/** The name a History row gives whoever made a change, or undefined when the row says only where it came from. */
export function engineMomentAuthorName(moment: SourcedMoment): string | undefined {
  return (
    (isCaptureRecoveryOrigin(moment.origin) && !isHeldChangeMoment(moment)
      ? undefined
      : moment.personAuthorName) ?? sourceName(moment)
  );
}

function authorWords(
  kind: "agent" | "connected agent" | "automation" | undefined,
  label: string,
): string {
  if (kind === "connected agent")
    return label === "Agent" ? "Connected agent" : `Connected agent ${label}`;
  if (kind === "agent") return label === "Agent" ? label : `Agent ${label}`;
  return kind === "automation" ? `Automation ${label}` : label;
}

function agentOrAutomation(
  kind: string | undefined,
  connected: boolean,
): "agent" | "connected agent" | "automation" | undefined {
  if (kind === "agent") return connected ? "connected agent" : "agent";
  return kind === "automation" ? kind : undefined;
}

// What a screen reader hears after a change's name: what it did, who made
// it, and when. Several authors are each named by their own kind, in the
// order the change recorded them.
export function momentDescription(moment: EngineMomentRecord): string {
  const who = moment.authorLabels
    ? moment.authorLabels
        .map((label, index) =>
          authorWords(
            agentOrAutomation(moment.authors?.[index]?.kind, connectedAuthor(moment, index)),
            label,
          ),
        )
        .join(", ")
    : authorWords(
        moment.agentAuthorName !== undefined
          ? agentOrAutomation("agent", connectedAuthor(moment, 0))
          : moment.automationAuthor
            ? "automation"
            : undefined,
        momentAuthorLabel(moment),
      );
  return `${engineMomentSummary(moment)}, ${who}, ${formatChatTime(moment.recordedAtMs).label}`;
}

// Who made a change, beside their face. The face carries an agent's hue, so
// the name stays in the line's ink; an automation says what it is to a
// screen reader.
export function MomentName(props: {
  moment: CreditedMoment;
  testId?: string;
  className?: string;
  title?: string;
  style?: CSSProperties;
}) {
  const { moment } = props;
  return (
    <span
      data-testid={props.testId ?? "engine-moment-source"}
      title={props.title}
      style={props.style}
      className={`min-w-0 truncate ${props.className ?? ""}`}
    >
      {moment.automationAuthor ? <span className="sr-only">Automation </span> : null}
      {momentAuthorLabel(moment)}
    </span>
  );
}

function ContentMark(props: { moment: EngineMomentRecord }) {
  if (props.moment.protected) {
    return (
      <Lock
        size={12}
        aria-hidden
        data-testid="engine-moment-lock"
        className="shrink-0 text-subtle"
      />
    );
  }
  return props.moment.contentKind === "binary" ? (
    <FileArchive
      size={12}
      aria-hidden
      data-testid="engine-moment-binary"
      className="shrink-0 text-subtle"
    />
  ) : null;
}

// Origins whose label already says what happened, such as "Changed on disk".
const ACTION_ORIGINS = new Set<EngineMomentRecord["origin"]>([
  "local-file",
  "ydoc",
  "restore",
  "capture-recovery",
  "capture-recovery-cleared",
  "merge-removal",
  "merge-removal-cleared",
]);

// What changed, in one file's History, where the file goes without saying.
// A bare "Edited" goes unsaid after a name that already says it.
function FileMomentWhat(props: { moment: EngineMomentRecord }) {
  const { moment } = props;
  const saysIt =
    !moment.summary &&
    moment.operation === "write" &&
    ACTION_ORIGINS.has(moment.origin) &&
    momentAuthorLabel(moment) === engineOriginLabel(moment.origin);
  return saysIt ? null : <span className="min-w-0 truncate">{fileMomentSummary(moment)}</span>;
}

// Keep room for the filename and for each part of a Collection change.
const LEAD_FLOOR: CSSProperties = { minWidth: "calc-size(max-content, min(size, 48px, 50%))" };
const PART_FLOOR: CSSProperties = { minWidth: "calc-size(max-content, min(size, 48px, 25%))" };
const COLLECTION_FLOOR: CSSProperties = {
  minWidth: "calc-size(max-content, min(size, 72px, 35%))",
};
// How soon a part gives way. A line shares its shortfall by each part's width
// times its factor and rounds each share to 1/64 px, so each step is a
// million times the next: the part that should hold rounds to no loss.
const GIVES_FIRST = "shrink-[1000000000000000000]";
const GIVES_SECOND = "shrink-[1000000000000]";
const GIVES_THIRD = "shrink-[1000000]";

// A summary that names the file, around its name: the words before it cut at
// their end, down to their floor; the name cuts in its middle and keeps its
// extension, in the ink a name takes; what follows it gives way first.
function NamedSummary(props: { summary: string; name: string }) {
  const at = props.summary.lastIndexOf(props.name);
  const before = props.summary.slice(0, at);
  const after = props.summary.slice(at + props.name.length);
  return (
    <span data-testid="engine-moment-summary" className="flex min-w-0">
      {before ? (
        <span
          className={`min-w-0 ${GIVES_THIRD} overflow-hidden text-ellipsis whitespace-pre`}
          style={LEAD_FLOOR}
        >
          {before}
        </span>
      ) : null}
      <NameLine name={props.name} className="text-ink" />
      {after ? (
        <span className={`min-w-0 ${GIVES_SECOND} overflow-hidden text-ellipsis whitespace-pre`}>
          {after}
        </span>
      ) : null}
    </span>
  );
}

// Keep the target readable even when the author or folder has a long name.
function WorkspaceMomentLine(props: {
  moment: EngineMomentRecord;
  fileOnly?: boolean;
  time: ReactNode;
}) {
  const { moment } = props;
  const name = fileDisplayName(moment.path);
  const summary =
    props.fileOnly || (!moment.summary && moment.operation === "write")
      ? null
      : engineMomentSummary(moment);
  const named =
    summary !== null &&
    summary.includes(name) &&
    (!moment.summary || writtenName(moment.summary, moment.path) !== null)
      ? name
      : null;
  const folder = summary === null ? dirnameOf(moment.path) : "";
  return (
    <span data-testid="engine-moment-line" className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="flex min-w-0 items-center gap-1.5 font-medium text-ink">
        {named !== null && summary !== null ? (
          <NamedSummary summary={summary} name={named} />
        ) : (
          <NameLine name={name} className="text-ink" />
        )}
        <ContentMark moment={moment} />
        {summary !== null && named === null ? (
          <span
            data-testid="engine-moment-summary"
            className={`min-w-0 ${GIVES_SECOND} truncate text-[12px] font-normal text-subtle @max-[14rem]:sr-only`}
          >
            {summary}
          </span>
        ) : null}
      </span>
      <span className="flex min-w-0 items-center gap-1.5 text-[12px] leading-4 text-muted">
        <MomentName moment={moment} title={momentAuthorLabel(moment)} style={LEAD_FLOOR} />
        {folder ? (
          <span data-testid="engine-moment-folder" className="min-w-0 truncate text-subtle">
            {folder}
          </span>
        ) : null}
        {props.time}
      </span>
    </span>
  );
}

// Words a control's description reads, kept out of the page: a referenced
// hidden element still describes, and nothing reads it twice.
function HiddenWords(props: { id: string; children: string }) {
  return (
    <span id={props.id} hidden>
      {props.children}
    </span>
  );
}

const HOLDS_OPEN = "Includes the open change";

// One change, in the workspace's History or in one file's. Selecting it
// opens that change. The states page and About render it too. A run's head
// carries `fold`: its count opens the run's earlier edits, and `holdsOpen`
// marks a collapsed run whose open change is one of them.
export function HistoryRow(props: {
  moment: EngineMomentRecord;
  // One file's History leaves the file's name out and dates each row.
  context: "workspace" | "file";
  // A file in a multi-file pass or a burst, or an earlier edit in a run.
  nested?: "pass" | "burst" | "run";
  selected?: boolean;
  fold?: {
    count: number;
    more?: boolean;
    expanded: boolean;
    holdsOpen?: boolean;
    onToggle: () => void;
  };
  onOpen: (momentId: string, filePath: string) => void;
}) {
  const { moment, nested, fold } = props;
  const selected = props.selected === true;
  const recordedAt = formatChatTime(moment.recordedAtMs);
  // The row's name says what it opens; the change itself is its description.
  const descriptionId = useId();
  const holdsOpenId = useId();
  const time = (className: string) => (
    <time
      data-testid="engine-moment-recorded-at"
      dateTime={recordedAt.iso}
      title={recordedAt.label}
      className={className}
    >
      {/* The workspace's History heads each day; one file's dates each row. */}
      {props.context === "file"
        ? formatDayClock(moment.recordedAtMs)
        : formatClock(moment.recordedAtMs)}
    </time>
  );
  const shared = {
    type: "button",
    "aria-describedby": descriptionId,
    "aria-current": selected ? "true" : undefined,
    "data-testid": "engine-moment-open",
    "data-moment-id": moment.id,
    "data-moment-path": moment.path,
    title: `Open diff for ${moment.path}`,
    "aria-label": `Open diff for ${moment.path}`,
    onClick: () => props.onOpen(moment.id, moment.path),
    ...middleClick(() => props.onOpen(moment.id, moment.path)),
  } as const;
  const description = <HiddenWords id={descriptionId}>{momentDescription(moment)}</HiddenWords>;
  if (nested) {
    return (
      <>
        <button {...shared} className={`${ONE_LINE} ${rowTone(selected)}`}>
          {nested !== "run" ? (
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <span className="min-w-0 max-w-[70%] shrink-0 truncate text-ink">
                {fileDisplayName(moment.path)}
              </span>
              <span className="min-w-0 truncate text-[12px] text-subtle">
                {dirnameOf(moment.path)}
              </span>
            </span>
          ) : (
            // An earlier edit in a run says what it did and when; the head
            // already names who made them all.
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <span className="min-w-0 truncate text-muted">{fileMomentSummary(moment)}</span>
            </span>
          )}
          <ContentMark moment={moment} />
          {/* A pass's files share their group's time. Most passes change
              files, so only a rename or a delete says what it did. */}
          {nested !== "run" && moment.operation !== "write" ? (
            <span className="shrink-0 text-[12px] text-subtle">{engineOperationLabel(moment)}</span>
          ) : null}
          {nested === "pass" ? null : time(WHEN)}
        </button>
        {description}
      </>
    );
  }
  const workspace = props.context === "workspace";
  const open = (
    <button
      {...shared}
      className={`${workspace ? `${ROW_BASE} h-12` : ROW} ${fold ? "flex-1" : rowTone(selected)}`}
    >
      {workspace ? (
        <>
          <span className="grid size-7 shrink-0 place-items-center rounded-full bg-bg text-muted ring-1 ring-line @max-[12rem]:size-5">
            <MomentAuthor moment={moment} fallback={<OriginMark moment={moment} />} />
          </span>
          <WorkspaceMomentLine
            moment={moment}
            fileOnly={fold !== undefined && fold.count > 1}
            time={time("ml-auto shrink-0 tabular-nums text-subtle @max-[14rem]:sr-only")}
          />
        </>
      ) : (
        <>
          <MomentAuthor moment={moment} fallback={<OriginMark moment={moment} />} />
          <span className={LINE}>
            <MomentName moment={moment} style={LEAD_FLOOR} />
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <FileMomentWhat moment={moment} />
              <ContentMark moment={moment} />
            </span>
          </span>
          {time(WHEN)}
        </>
      )}
    </button>
  );
  if (!fold)
    return (
      <>
        {open}
        {description}
      </>
    );
  // A collapsed run holding the open change takes the selected ink; the
  // change keeps aria-current for itself, and the count says where it is.
  const holdsOpen = fold.holdsOpen === true;
  const noun = fold.count === 1 && !fold.more ? "change" : "changes";
  const countWords = `${countFormat.format(fold.count)}${fold.more ? " or more" : ""} ${noun}`;
  const Chevron = fold.expanded ? ChevronDown : ChevronRight;
  return (
    <div
      className={`flex items-center rounded-md transition-colors ${rowTone(selected || holdsOpen)}`}
    >
      {open}
      <button
        type="button"
        data-testid="engine-moment-run-toggle"
        aria-expanded={fold.expanded}
        aria-label={countWords}
        aria-describedby={holdsOpen ? holdsOpenId : undefined}
        title={countWords}
        onClick={fold.onToggle}
        className={`mr-1 flex h-7 shrink-0 items-center gap-1 rounded-md px-1 text-[12px] text-subtle hover:bg-hover hover:text-ink focus-visible:-outline-offset-2`}
      >
        <span className="tabular-nums">
          {countFormat.format(fold.count)}
          {fold.more ? "+" : ""}
          <span className="sr-only"> {noun}</span>
        </span>
        <Chevron size={12} aria-hidden />
      </button>
      {description}
      {holdsOpen ? <HiddenWords id={holdsOpenId}>{HOLDS_OPEN}</HiddenWords> : null}
    </div>
  );
}

// One author's run of edits to one file: its newest edit, with the count that
// lists the earlier ones under it.
function RunRow(props: {
  group: EngineHistoryGroup;
  more: boolean;
  expanded: boolean;
  onToggle: () => void;
  openMomentId: string | null;
  onOpenMoment: (momentId: string, filePath: string) => void;
  onUndoAgentRun?: (agentRunId: string, agentName: string | null) => void;
}) {
  const [newest, ...earlier] = props.group.moments;
  const holdsOpen = !props.expanded && earlier.some((moment) => moment.id === props.openMomentId);
  const agentAuthorName = groupAgentAuthorName(props.group.moments);
  const resolvedAgentName =
    agentAuthorName !== undefined
      ? chatAuthorLabel({
          authorKind: "agent",
          authorDisplayName: agentAuthorName,
          authorAgentId: personalAuthorId(props.group.moments[0] ?? {}),
        })
      : null;
  return (
    <div data-testid="engine-moment-run">
      <HistoryRow
        moment={newest!}
        context="workspace"
        selected={newest!.id === props.openMomentId}
        fold={{
          count: props.group.moments.length,
          more: props.more,
          expanded: props.expanded,
          holdsOpen,
          onToggle: props.onToggle,
        }}
        onOpen={props.onOpenMoment}
      />
      {props.expanded ? (
        <div data-testid="engine-moment-run-earlier" className="ml-4 border-l border-line pl-1">
          {props.group.agentRunId !== undefined && props.onUndoAgentRun ? (
            <div className="flex items-center px-2 py-1">
              <SecondaryButton
                size="row"
                data-testid="engine-moment-undo-run"
                onClick={() => props.onUndoAgentRun!(props.group.agentRunId!, resolvedAgentName)}
              >
                <RotateCcw size={12} strokeWidth={1.9} aria-hidden />
                Undo run…
              </SecondaryButton>
            </div>
          ) : null}
          {earlier.map((moment) => (
            <HistoryRow
              key={moment.id}
              moment={moment}
              context="workspace"
              nested="run"
              selected={moment.id === props.openMomentId}
              onOpen={props.onOpenMoment}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

// A pass over many files, such as Changed while dohc was closed: what it
// did, then how many files, opening in place to list them.
function GroupRow(props: {
  group: EngineHistoryGroup;
  more: boolean;
  expanded: boolean;
  onToggle: () => void;
  openMomentId: string | null;
  onOpenMoment: (momentId: string, filePath: string) => void;
  onUndoAgentRun?: (agentRunId: string, agentName: string | null) => void;
  onUndoRestoreBatch?: (correlationId: string) => void;
}) {
  const { group } = props;
  const { expanded } = props;
  const recordedAt = formatChatTime(group.recordedAtMs);
  // Uniform agent authorship surfaces on the group row itself; mixed or
  // neutral groups show no author (never a guess).
  const agentAuthorName = groupAgentAuthorName(group.moments);
  const resolvedAgentName =
    agentAuthorName !== undefined
      ? chatAuthorLabel({
          authorKind: "agent",
          authorDisplayName: agentAuthorName,
          authorAgentId: personalAuthorId(group.moments[0] ?? {}),
        })
      : null;
  const groupConnected =
    agentAuthorName !== undefined && group.moments.every((moment) => connectedAuthor(moment, 0));
  const byPath = group.agentRunId !== undefined || group.burst === true;
  const fileCount = byPath
    ? new Set(group.moments.map((moment) => moment.path)).size
    : group.moments.length;
  const fileNoun = byPath && fileCount === 1 ? "file" : "files";
  const burstAuthor =
    group.burst && resolvedAgentName === null
      ? engineMomentAuthorName(group.moments[0]!)
      : undefined;
  const folders = new Set(group.moments.map((moment) => dirnameOf(moment.path)));
  const burstFolder = group.burst && folders.size === 1 ? [...folders][0] : "";
  const Chevron = expanded ? ChevronDown : ChevronRight;
  // A collapsed pass holding the open change says so, as a run does.
  const holdsOpen = !expanded && group.moments.some((moment) => moment.id === props.openMomentId);
  const holdsOpenId = useId();
  return (
    <div data-testid="engine-moment-group">
      <button
        type="button"
        data-testid="engine-moment-group-toggle"
        aria-expanded={expanded}
        aria-describedby={holdsOpen ? holdsOpenId : undefined}
        onClick={props.onToggle}
        className={`${ROW} ${rowTone(holdsOpen)}`}
      >
        <span className={`${MARK_BOX} text-subtle`}>
          <Chevron size={14} aria-hidden />
        </span>
        <span className={LINE}>
          {resolvedAgentName !== null ? (
            <span
              data-testid="engine-moment-group-source"
              className="inline-flex min-w-0 max-w-[45%] shrink-0 items-center gap-1"
            >
              {groupConnected ? (
                <span data-agent-mark="connected" className="inline-flex shrink-0 text-subtle">
                  <Plug size={12} strokeWidth={1.9} aria-hidden />
                  <span className="sr-only">Connected agent </span>
                </span>
              ) : null}
              <span className="min-w-0 truncate">{resolvedAgentName}</span>
            </span>
          ) : null}
          {group.burst ? (
            <>
              {burstAuthor !== undefined ? (
                <span className="min-w-0 truncate">{burstAuthor}</span>
              ) : null}
              <span className="shrink-0 text-ink">
                {burstAuthor === undefined && resolvedAgentName === null
                  ? engineOriginLabel(group.moments[0]!.origin)
                  : "Edited"}
              </span>
              <span className="shrink-0 text-subtle">
                <LoadedCount count={fileCount} more={props.more} noun={fileNoun} />
              </span>
              {burstFolder ? (
                <span className="min-w-0 truncate text-subtle">{burstFolder}</span>
              ) : null}
            </>
          ) : (
            <>
              <span className="min-w-0 truncate">{group.summary}</span>
              <span className="shrink-0 text-subtle">
                <LoadedCount count={fileCount} more={props.more} noun={fileNoun} />
              </span>
            </>
          )}
        </span>
        <time dateTime={recordedAt.iso} title={recordedAt.label} className={WHEN}>
          {formatClock(group.recordedAtMs)}
        </time>
      </button>
      {holdsOpen ? <HiddenWords id={holdsOpenId}>{HOLDS_OPEN}</HiddenWords> : null}
      {expanded ? (
        <div data-testid="engine-moment-group-files" className="ml-4 border-l border-line pl-1">
          {group.agentRunId !== undefined && props.onUndoAgentRun ? (
            <div className="flex items-center px-2 py-1">
              <SecondaryButton
                size="row"
                data-testid="engine-moment-undo-run"
                onClick={() => props.onUndoAgentRun!(group.agentRunId!, resolvedAgentName)}
              >
                <RotateCcw size={12} strokeWidth={1.9} aria-hidden />
                Undo run…
              </SecondaryButton>
            </div>
          ) : group.correlationId !== undefined &&
            group.moments[0] !== undefined &&
            reversibleRestoreBatchId(group.moments[0]) !== undefined &&
            props.onUndoRestoreBatch ? (
            <div className="flex items-center px-2 py-1">
              <SecondaryButton
                size="row"
                data-testid="engine-moment-undo-restore-batch"
                onClick={() => props.onUndoRestoreBatch!(group.correlationId!)}
              >
                <RotateCcw size={12} strokeWidth={1.9} aria-hidden />
                Undo restore batch…
              </SecondaryButton>
            </div>
          ) : null}
          {group.moments.map((moment) => (
            <HistoryRow
              key={moment.id}
              moment={moment}
              context="workspace"
              nested={group.burst ? "burst" : "pass"}
              selected={moment.id === props.openMomentId}
              onOpen={props.onOpenMoment}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

// Version markers separate changes and do not open a diff.
function VersionMarkerRow(props: { version: VersionEntry["version"] }) {
  const createdAt = formatChatTime(props.version.createdAtMs);
  return (
    <div className={`${ROW_BASE} min-h-10`}>
      <span className="grid size-7 shrink-0 place-items-center rounded-full bg-hue-teal/10 text-hue-teal @max-[12rem]:size-5">
        <Layers size={14} aria-hidden />
      </span>
      <span className={LINE}>
        <span className="min-w-0 truncate @max-[12rem]:whitespace-normal @max-[12rem]:wrap-anywhere">
          {props.version.kind === "main" ? (
            versionMarkerTitle(props.version)
          ) : (
            <>
              Created version <span className="text-ink">{props.version.name}</span>
            </>
          )}
        </span>
      </span>
      <time dateTime={createdAt.iso} title={createdAt.label} className={WHEN}>
        {formatClock(props.version.createdAtMs)}
      </time>
    </div>
  );
}

function CollectionChangeRow(props: {
  entry: CollectionEntry;
  label?: string;
  openHistory?: () => void;
}) {
  const { name, change } = props.entry;
  const agent = approvalAgentName(change);
  const author = changeAuthor(change);
  const title = collectionChangeTitle(props.entry, props.label);
  // Only a record change with no label names its Collection in its title,
  // and only it needs its operation's own name to say which change it was.
  const unlabelled = !change.schema && props.label === undefined;
  // The row's name says what it opens, so the change is its description:
  // the line as it reads, then when, as a file's change says it.
  const descriptionId = useId();
  const description = [
    title,
    author,
    agent === undefined ? undefined : authorWords("agent", agent),
    change.automation ? authorWords("automation", automationName(change.automation)) : undefined,
    unlabelled ? change.operation : name,
    change.recordedAtMs === null ? undefined : formatChatTime(change.recordedAtMs).label,
  ]
    .filter((part) => part !== undefined)
    .join(", ");
  // An undated change sits under the Date unknown heading, so it is one
  // line with no time.
  const frame = change.recordedAtMs === null ? ONE_LINE : ROW;
  const body = (
    <>
      <span className={`${MARK_BOX} text-subtle`}>
        <ObjectGlyph kind="collection" size={14} />
      </span>
      {/* An undated row is one line, and this takes all of it beside the mark. */}
      <span data-testid="history-collection-line" className={`${LINE} overflow-hidden`}>
        {author && (
          <span
            className={`min-w-0 ${GIVES_SECOND} truncate text-ink`}
            style={PART_FLOOR}
            title={author}
          >
            {author}
          </span>
        )}
        <span
          data-testid="history-collection-title"
          className={`min-w-0 ${GIVES_THIRD} truncate`}
          style={PART_FLOOR}
        >
          {title}
        </span>
        {agent !== undefined ? (
          <span
            data-testid="history-collection-agent"
            className={`min-w-0 ${GIVES_SECOND} truncate`}
            style={PART_FLOOR}
          >
            {agent}
          </span>
        ) : null}
        {change.automation ? (
          <span
            className={`inline-flex min-w-0 ${GIVES_SECOND} items-center gap-1`}
            style={PART_FLOOR}
          >
            <Zap size={12} strokeWidth={1.9} aria-hidden className="shrink-0" />
            <span className="sr-only">Automation </span>
            <span className="truncate">{automationName(change.automation)}</span>
          </span>
        ) : null}
        {unlabelled ? (
          <span
            data-testid="history-collection-operation"
            className={`min-w-0 ${GIVES_FIRST} truncate text-subtle`}
          >
            {change.operation}
          </span>
        ) : (
          <span
            data-testid="history-collection-name"
            className="min-w-0 truncate text-subtle"
            style={COLLECTION_FLOOR}
          >
            {name}
          </span>
        )}
      </span>
      {change.recordedAtMs === null ? null : (
        <time
          dateTime={formatChatTime(change.recordedAtMs).iso}
          title={formatChatTime(change.recordedAtMs).label}
          className={WHEN}
        >
          {formatClock(change.recordedAtMs)}
        </time>
      )}
    </>
  );
  return props.openHistory ? (
    <>
      <button
        type="button"
        data-testid="history-collection-open"
        aria-describedby={descriptionId}
        aria-label={`Open Collection History for ${name}`}
        title={author ? description : `Open Collection History for ${name}`}
        onClick={props.openHistory}
        className={`${frame} text-muted hover:bg-hover`}
      >
        {body}
      </button>
      <HiddenWords id={descriptionId}>{description}</HiddenWords>
    </>
  ) : (
    <div className={frame}>{body}</div>
  );
}

function HistorySourcesNotice(props: {
  words: ReturnType<typeof missingSourcesWords>;
  short: string | null;
  onRetry: () => void;
}) {
  const { words, short } = props;
  return (
    <div data-testid="history-sources-notice" className="flex shrink-0 flex-col gap-1 px-1 pb-1">
      {words.unavailable ? (
        <p
          title={words.unavailable}
          className="m-0 flex min-w-0 items-start gap-2 px-2 py-1 text-[12px] leading-4 text-ink"
        >
          {/* The mark and the words' first line center on Try again. */}
          <span aria-hidden className="flex h-6 shrink-0 items-center">
            <span className={MARK_BOX}>
              <TriangleAlert size={12} className="text-warning" />
            </span>
          </span>
          <span
            aria-hidden
            data-testid="history-sources-unavailable-words"
            className="min-w-0 flex-1 break-words py-1"
          >
            {short}
          </span>
          <span data-testid="history-sources-unavailable" className="sr-only">
            {words.unavailable}
          </span>
          <SecondaryButton
            size="row"
            data-testid="history-sources-retry"
            onClick={props.onRetry}
            className="shrink-0"
          >
            Try again
          </SecondaryButton>
        </p>
      ) : null}
      {words.omitted ? (
        <p
          data-testid="history-sources-limit"
          className="m-0 flex min-w-0 items-start gap-2 rounded-md bg-panel-2 px-2 py-1.5 text-[12px] leading-4 text-muted"
        >
          {/* The mark centers on the first line. */}
          <span aria-hidden className="flex h-4 shrink-0 items-center">
            <span className={MARK_BOX}>
              <Info size={12} className="text-subtle" />
            </span>
          </span>
          <span data-testid="history-sources-omitted" className="min-w-0 flex-1 break-words">
            {words.omitted}
          </span>
        </p>
      ) : null}
    </div>
  );
}

export type HistoryScope = {
  pathPrefix: string;
  label?: string;
};

function HistoryScopeBar(props: { scope: HistoryScope; onClear?: () => void }) {
  const title = props.scope.label ?? props.scope.pathPrefix;
  return (
    <div
      data-testid="history-scope-bar"
      className="flex shrink-0 items-center gap-1.5 px-2 pb-1 text-[12px] text-muted"
    >
      <Folder size={12} aria-hidden className="shrink-0 text-subtle" />
      <span
        data-testid="history-scope-label"
        title={props.scope.pathPrefix}
        className="min-w-0 flex-1 truncate font-medium text-ink"
      >
        {title}
      </span>
      {props.onClear ? (
        <button
          type="button"
          data-testid="history-scope-clear"
          aria-label="Show all history"
          title="Show all history"
          onClick={props.onClear}
          className="dohc-focus-row grid size-5 shrink-0 cursor-pointer place-items-center rounded-md text-subtle hover:bg-hover hover:text-ink"
        >
          <X size={12} aria-hidden />
        </button>
      ) : null}
    </div>
  );
}

// The timeline body (side panel History view and the history tab render
// this over the same root-owned page state).
export function EngineHistoryView(props: {
  entries: TimelineEntry[];
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  onOpenMoment: (momentId: string, filePath: string) => void;
  // The change open in the focused editor group, marked as selected.
  openMomentId?: string | null;
  unavailableSources?: readonly { datasetId: string }[];
  omittedSources?: number;
  collections?: HistoryCollections;
  onRetry?: () => void;
  onUndoAgentRun?: (agentRunId: string, agentName: string | null) => void;
  onUndoRestoreBatch?: (correlationId: string) => void;
  // History stopped recording, so this page may be missing changes.
  paused?: boolean;
  // Active App/folder scope filter, if narrowed from Explorer or an App tab.
  scope?: HistoryScope | null;
  onClearScope?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(new Set());
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const normalizedQuery = query.trim().toLowerCase();
  const { collections, entries } = props;
  const items = useMemo(() => groupTimeline(props.entries), [props.entries]);
  // While earlier changes remain, the oldest dated row may continue on the
  // next page, so its count is only a lower bound. Undated changes list
  // after it.
  const moreKey = props.hasMore ? (oldestDated(items)?.key ?? null) : null;
  const labelOf = useCallback(
    (entry: CollectionEntry) =>
      collections?.get(entry.datasetId)?.operationLabels?.get(entry.change.operation),
    [collections],
  );
  const filteredItems = useMemo(
    () =>
      normalizedQuery
        ? items.filter((item) => timelineSearchText(item, labelOf).includes(normalizedQuery))
        : items,
    [items, normalizedQuery, labelOf],
  );
  const rows = useMemo(() => {
    const result: Array<
      | { key: string; day: ReturnType<typeof formatDay>; item?: never }
      | { key: string; item: TimelineItem; day?: never }
    > = [];
    let previousDay: string | null | undefined;
    for (const item of filteredItems) {
      const day = formatDay(itemPlacement(item));
      if (previousDay !== day.dateTime) result.push({ key: `day:${item.key}`, day });
      result.push({ key: item.key, item });
      previousDay = day.dateTime;
    }
    return result;
  }, [filteredItems]);
  const [words, shortWords] = useMemo(() => {
    const nameOf = (datasetId: string) =>
      collections?.get(datasetId)?.name ??
      entries.find(
        (entry): entry is CollectionEntry =>
          entry.kind === "collection" && entry.datasetId === datasetId,
      )?.name;
    const unavailable = props.unavailableSources ?? [];
    const omitted = props.omittedSources ?? 0;
    return [
      missingSourcesWords(unavailable, omitted, nameOf),
      missingSourcesShort(unavailable, nameOf),
    ] as const;
  }, [props.unavailableSources, props.omittedSources, collections, entries]);
  const retry = props.onRetry ?? (() => undefined);
  const stickyHeaderIndices = useMemo(
    () => rows.flatMap((row, index) => (row.day ? [index] : [])),
    [rows],
  );
  const focusedIndex = rows.findIndex((row) => row.key === focusedKey);
  // Retain the adjacent groups too, so Tab can leave a row after it scrolls away.
  const retainedKeys =
    focusedIndex < 0
      ? []
      : rows.slice(Math.max(0, focusedIndex - 2), focusedIndex + 3).map((row) => row.key);
  const headerItemCount = 0;
  const listItemCount = headerItemCount + rows.length + (props.hasMore ? 1 : 0);
  const openMomentId = props.openMomentId ?? null;
  // Personal agents' names come from the roster, so a rename repaints the rows.
  const personalNames = usePersonalAgentNames();
  const rowPresentation = useMemo(
    () => ({
      expandedGroups,
      headerItemCount,
      listItemCount,
      onOpenMoment: props.onOpenMoment,
      onUndoAgentRun: props.onUndoAgentRun,
      onUndoRestoreBatch: props.onUndoRestoreBatch,
      collections,
      openMomentId,
      moreKey,
      personalNames,
    }),
    [
      expandedGroups,
      headerItemCount,
      listItemCount,
      props.onOpenMoment,
      props.onUndoAgentRun,
      props.onUndoRestoreBatch,
      collections,
      openMomentId,
      moreKey,
      personalNames,
    ],
  );
  const toggleGroup = (key: string) =>
    setExpandedGroups((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const partial = words.unavailable !== null || words.omitted !== null;

  // A known page with no rows. The caller renders this view only when it
  // has a page: "No changes yet." states something about the workspace,
  // and a read still in flight or a read that failed may not state it.
  // Neither may a page that is missing Collections, or one read while
  // History is paused: their changes are unknown, not absent.
  if (props.entries.length === 0 && !props.hasMore) {
    // With no rows, the Collections that did not load are all the page can
    // show, so it takes History's failed state, as when its rules can't be
    // read: the danger mark, the words, then Try again. Collections left out
    // by the limit failed nothing, so alone they take the plain mark and no
    // button.
    if (partial) {
      return (
        <EmptyState
          data-testid="history-collections-unavailable"
          icon={words.unavailable ? TriangleAlert : Info}
          tone={words.unavailable ? "danger" : "ghost"}
          title={
            words.unavailable ? (
              <>
                {words.unavailable}
                {words.omitted ? (
                  <span className="mt-1 block text-[12px] text-subtle">{words.omitted}</span>
                ) : null}
              </>
            ) : (
              words.omitted
            )
          }
        >
          {props.paused ? <HistoryPaused testId="history-paused" /> : null}
          {words.unavailable ? (
            <SecondaryButton data-testid="history-sources-retry" onClick={retry}>
              Try again
            </SecondaryButton>
          ) : null}
        </EmptyState>
      );
    }
    if (props.paused) {
      return (
        <div className="flex min-h-0 flex-1 flex-col">
          {props.scope ? (
            <HistoryScopeBar scope={props.scope} onClear={props.onClearScope} />
          ) : null}
          <div className="flex flex-1 items-center justify-center px-4">
            <HistoryPaused testId="history-paused" />
          </div>
        </div>
      );
    }
    if (props.scope) {
      const scopeTitle = props.scope.label ?? props.scope.pathPrefix;
      return (
        <div className="flex min-h-0 flex-1 flex-col">
          <HistoryScopeBar scope={props.scope} onClear={props.onClearScope} />
          <EmptyState
            data-testid="engine-history-empty-scope"
            picture={EMPTY_ART.history}
            title={`No changes in ${scopeTitle} yet.`}
          >
            {props.onClearScope ? (
              <SecondaryButton
                size="compact"
                data-testid="history-scope-show-all"
                onClick={props.onClearScope}
              >
                Show all history
              </SecondaryButton>
            ) : null}
          </EmptyState>
        </div>
      );
    }
    return <EmptyState picture={EMPTY_ART.history} title="No changes yet." />;
  }

  return (
    <>
      {props.scope ? <HistoryScopeBar scope={props.scope} onClear={props.onClearScope} /> : null}
      <div className="relative shrink-0 px-2.5 pt-3 pb-1">
        <span
          aria-hidden
          className={`${MARK_BOX} pointer-events-none absolute left-[19px] top-[19px] text-subtle`}
        >
          <Search size={14} />
        </span>
        <input
          type="search"
          data-testid="engine-history-search"
          aria-label="Search history"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search"
          className="h-8 w-full min-w-0 rounded-lg border border-line bg-bg pl-8 pr-8 text-[13px] text-ink transition-colors placeholder:text-subtle focus:border-ink [&::-webkit-search-cancel-button]:hidden"
        />
        {query.length > 0 ? (
          <button
            type="button"
            aria-label="Clear history search"
            title="Clear history search"
            onClick={() => setQuery("")}
            className="absolute right-3.5 top-[18px] grid size-5 place-items-center rounded-md text-subtle hover:bg-hover hover:text-ink"
          >
            <X size={12} aria-hidden />
          </button>
        ) : null}
      </div>
      {partial ? <HistorySourcesNotice words={words} short={shortWords} onRetry={retry} /> : null}
      {props.paused ? (
        <HistoryPaused testId="history-paused" className="h-7 shrink-0 px-3" />
      ) : null}
      {normalizedQuery.length > 0 && filteredItems.length === 0 ? (
        <EmptyState
          data-testid="engine-history-empty-search"
          icon={Search}
          title={`No changes match "${query.trim()}".`}
        >
          <div className="flex flex-wrap items-center justify-center gap-2">
            <SecondaryButton size="compact" onClick={() => setQuery("")}>
              Clear search
            </SecondaryButton>
            {props.hasMore ? (
              <SecondaryButton
                size="compact"
                data-testid="engine-history-load-more"
                disabled={props.loadingMore}
                onClick={props.onLoadMore}
              >
                {props.loadingMore ? "Loading…" : "Load older"}
              </SecondaryButton>
            ) : null}
          </div>
        </EmptyState>
      ) : (
        <LegendList
          role="list"
          data-testid="engine-history-list"
          // `isolate` keeps the sticky day headings' z-index inside History,
          // under any overlay.
          className="@container isolate m-0 min-h-0 flex-1 list-none p-0"
          data={rows}
          keyExtractor={(row) => row.key}
          estimatedItemSize={48}
          getItemType={(row) => (row.day ? "day" : row.item.kind)}
          stickyHeaderIndices={stickyHeaderIndices}
          recycleItems={false}
          alwaysRender={{ keys: retainedKeys }}
          onFocusCapture={(event) =>
            setFocusedKey(
              (event.target as HTMLElement).closest<HTMLElement>("[data-history-key]")?.dataset
                .historyKey ?? null,
            )
          }
          onBlurCapture={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null))
              setFocusedKey(null);
          }}
          extraData={rowPresentation}
          renderItem={({ item, index }) =>
            item.day ? (
              <li
                role="listitem"
                aria-posinset={headerItemCount + index + 1}
                aria-setsize={listItemCount}
                // The day's label sits over its first row, on the panel, so a
                // stuck label covers the rows that scroll under it.
                className="flex h-9 items-center gap-3 bg-panel px-3 after:h-px after:flex-1 after:bg-line"
              >
                {item.day.dateTime === null ? (
                  <span
                    data-testid="engine-history-day-heading"
                    className="text-[12px] font-medium text-muted"
                  >
                    {item.day.label}
                  </span>
                ) : (
                  <time
                    data-testid="engine-history-day-heading"
                    dateTime={item.day.dateTime}
                    className="text-[12px] font-medium text-muted"
                  >
                    {item.day.label}
                  </time>
                )}
              </li>
            ) : (
              <li
                role="listitem"
                aria-posinset={headerItemCount + index + 1}
                aria-setsize={listItemCount}
                data-testid={
                  item.item.kind === "files"
                    ? "engine-moment"
                    : item.item.kind === "version"
                      ? "history-version"
                      : "history-collection-change"
                }
                data-history-key={item.key}
                className="px-1"
              >
                {item.item.kind === "version" ? (
                  <VersionMarkerRow version={item.item.version} />
                ) : item.item.kind === "collection" ? (
                  <CollectionChangeRow
                    entry={item.item.entry}
                    label={labelOf(item.item.entry)}
                    openHistory={collections?.get(item.item.entry.datasetId)?.openHistory}
                  />
                ) : item.item.group.moments.length > 1 ||
                  (item.item.group.agentRunId !== undefined && props.onUndoAgentRun) ? (
                  item.item.group.run || item.item.group.moments.length === 1 ? (
                    <RunRow
                      group={item.item.group}
                      more={item.key === moreKey}
                      expanded={expandedGroups.has(item.key)}
                      onToggle={() => toggleGroup(item.key)}
                      openMomentId={openMomentId}
                      onOpenMoment={props.onOpenMoment}
                      onUndoAgentRun={props.onUndoAgentRun}
                    />
                  ) : (
                    <GroupRow
                      group={item.item.group}
                      more={item.key === moreKey}
                      expanded={expandedGroups.has(item.key)}
                      onToggle={() => toggleGroup(item.key)}
                      openMomentId={openMomentId}
                      onOpenMoment={props.onOpenMoment}
                      onUndoAgentRun={props.onUndoAgentRun}
                      onUndoRestoreBatch={props.onUndoRestoreBatch}
                    />
                  )
                ) : (
                  <HistoryRow
                    moment={item.item.group.moments[0]}
                    context="workspace"
                    selected={item.item.group.moments[0].id === openMomentId}
                    onOpen={props.onOpenMoment}
                  />
                )}
              </li>
            )
          }
          ListFooterComponent={
            props.hasMore ? (
              <li
                role="listitem"
                aria-posinset={listItemCount}
                aria-setsize={listItemCount}
                className="px-1 pb-1"
              >
                <button
                  type="button"
                  data-testid="engine-history-load-more"
                  disabled={props.loadingMore}
                  onClick={props.onLoadMore}
                  className="dohc-focus-row block h-8 w-full cursor-pointer rounded-md px-2 text-center text-[12px] text-muted hover:bg-hover hover:text-ink disabled:cursor-wait disabled:opacity-60"
                >
                  {props.loadingMore ? "Loading…" : "Show earlier changes"}
                </button>
              </li>
            ) : null
          }
        />
      )}
    </>
  );
}
