import { classifyEngineFilePath } from "@dohc/security-contract/engine-path-floor";
import { prepareVisibilityPolicy } from "@dohc/security-contract/visibility-policy";
import {
  isCanvasBackground,
  isCanvasFile,
  isWorkCard,
  workReferences,
} from "@dohc/workspace-contracts/canvas";
import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import { isMain, widgetSource, type Card, type Layout, type WorkCard } from "../../canvasLayout";
import type { WorkspaceListingVisibility } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { nextPagePath, pageFileStem } from "../workbench/new-file-name";
import { canLinkInRoom } from "./CanvasRoom";
import { referenceFor, resolveCardsReporting } from "./canvasStore";
import { maxTakeParseLength } from "./canvasTakeLinks";
import { NoteUnavailable, readTakeNotes } from "./canvasTakeNotes";
import { insideFolders } from "./fileScope";
import { nextNote } from "./nextNote";
import { ownedPage } from "./timeLens";
import type { CanvasContext, Source } from "./types";

type Checkpoint = (cards: Card[], remaining: number) => void;
export type Round = {
  title: string;
  prepare(folder: string, checkpoint: Checkpoint): Promise<void>;
};
export type Choice = "carry" | "repeat" | "blank" | "linked" | "omit";
export type RoundItem = {
  key: string;
  source: Exclude<Source, { kind: "room" | "browser" }>;
  cards: WorkCard[];
  note?: { carry: string; repeat: string } | { error: string };
};

export type RoundSource = {
  ctx: CanvasContext;
  layout: Layout;
  visibility: WorkspaceListingVisibility;
  deletedFolders: ReadonlySet<string>;
};

export function nextTitle(ctx: Pick<CanvasContext, "title" | "canvasTitles">) {
  const used = new Set(Array.from(ctx.canvasTitles?.values() ?? [], (name) => name.toLowerCase()));
  const number = / · (\d{1,6})$/.exec(ctx.title);
  const stem = number ? ctx.title.slice(0, number.index) : ctx.title;
  for (let n = Number(number?.[1] ?? 1) + 1; ; n++) {
    const suffix = " · " + n;
    const title =
      stem
        .slice(0, 64 - suffix.length)
        .replace(/\p{Cs}/gu, "")
        .trimEnd() + suffix;
    if (!used.has(title.toLowerCase())) return title;
  }
}

export async function readRoundSources(
  { ctx, layout, visibility, deletedFolders }: RoundSource,
  signal: AbortSignal,
) {
  const { workspaceId } = ctx;
  const [{ channels }, { activeVersionId }, { sources, missed }] = await Promise.all([
    bridge().listChatChannels({ workspaceId, localOnly: true, omitFileThreads: true }),
    bridge().listWorkspaceVersions({ workspaceId }),
    resolveCardsReporting<Source>(
      workspaceId,
      [...new Set(workReferences(layout.cards))],
      new Map(),
      (open, version) => (isMain(version) ? widgetSource(open, version) : undefined),
    ),
  ]);
  signal.throwIfAborted();
  const room = channels.find((channel) => channel.id === ctx.channel.id);
  if (
    !ctx.directOpen ||
    ctx.openVersion ||
    activeVersionId !== "main" ||
    !room ||
    !canLinkInRoom(room) ||
    visibility.status !== "ready"
  )
    throw new NoteUnavailable("This needs a private local canvas in Main.");
  if (missed)
    throw new NoteUnavailable("Couldn’t check every widget. Refresh the preview to try again.");

  const policy = prepareVisibilityPolicy(visibility.rules, visibility.ignoresCase);
  const groups = new Map<string, RoundItem>();
  // Only saved work placements. Never consult live browser titles, private threads or decisions.
  for (const card of layout.cards) {
    if (!isWorkCard(card)) continue;
    const source = sources.get(card.reference);
    if (!source || source.kind === "room" || source.kind === "browser") continue;
    const { path } = source;
    const access = policy(path);
    if (
      access.visibility !== "visible" ||
      access.export !== "included" ||
      isSharedWithMePath(path) ||
      insideFolders(deletedFolders, path) ||
      classifyEngineFilePath(path).kind !== "tracked" ||
      (source.kind === "file" &&
        (isCanvasFile(path) ||
          isCanvasBackground(path) ||
          path.startsWith(".") ||
          path.includes("/.")))
    )
      continue;
    const key = source.kind === "file" ? "file:" + path : card.reference;
    const group = groups.get(key);
    if (group) group.cards.push(card);
    else groups.set(key, { key: card.reference, source, cards: [card] });
  }
  return [...groups.values()];
}

export async function readRound(
  input: RoundSource,
  signal: AbortSignal,
  choices?: ReadonlyMap<string, Choice>,
) {
  const { ctx } = input;
  const items = await readRoundSources(input, signal);
  // As in Compare, settle only the live page being read and verify its reference
  // again afterwards. Keep just the proposed text, never the original document.
  for (const item of items) {
    const { source } = item;
    if (source.kind !== "file" || !ownedPage(source.path)) continue;
    const choice = choices?.get(item.key) ?? "carry";
    if (choice !== "carry" && choice !== "repeat") continue;
    signal.throwIfAborted();
    const note = { ...item.cards[0]!, source };
    const result = await readTakeNotes(ctx, [note], signal).catch((error: unknown) => {
      signal.throwIfAborted();
      item.note = {
        error: error instanceof NoteUnavailable ? error.message : "Couldn’t read the latest edits.",
      };
    });
    if (!result) continue;
    if (!result.direct) throw new NoteUnavailable("This Room is no longer private.");
    const { text } = result.snapshots[0]!;
    try {
      item.note =
        text.length > maxTakeParseLength
          ? {
              error: `Preview reads up to ${maxTakeParseLength.toLocaleString()} UTF-16 units. This note has ${text.length.toLocaleString()}.`,
            }
          : { carry: nextNote(text), repeat: nextNote(text, "repeat") };
    } catch {
      item.note = { error: "Couldn’t preview this Markdown." };
    }
  }
  return items;
}

export function stillCurrent(
  items: RoundItem[],
  latest: RoundItem[],
  choices: ReadonlyMap<string, Choice>,
) {
  const now = new Map(latest.map((item) => [item.key, item]));
  if (now.size !== items.length) return false;
  return items.every((item) => {
    const choice = choiceFor(item, choices);
    const other = now.get(item.key);
    if (
      !other ||
      item.source.kind !== other.source.kind ||
      item.source.path !== other.source.path ||
      item.cards.length !== other.cards.length ||
      item.cards.some((card, i) => card.reference !== other.cards[i]?.reference)
    )
      return false;
    if (choice !== "carry" && choice !== "repeat") return true;
    if (!item.note || !("carry" in item.note) || !other.note || !("carry" in other.note))
      return false;
    return item.note[choice] === other.note[choice];
  });
}

export function choiceFor(item: RoundItem, choices: ReadonlyMap<string, Choice>): Choice {
  return choices.get(item.key) ?? (item.note ? "carry" : "linked");
}

export async function prepareRound(
  workspaceId: string,
  folder: string,
  layout: Layout,
  items: readonly RoundItem[],
  choices: ReadonlyMap<string, Choice>,
  signal: AbortSignal,
  checkpoint: Checkpoint,
): Promise<void> {
  const used = new Set<string>();
  const originals = new Set(workReferences(layout.cards));
  const placements = new Map<string, Card>();
  const notes: RoundItem[] = [];
  function place(card: WorkCard, reference: string, table = false) {
    const { bounds, z, sticky } = card;
    placements.set(card.id, {
      id: crypto.randomUUID(),
      reference,
      bounds,
      z,
      sticky,
      view: table ? card.view : undefined,
    });
  }
  for (const card of layout.cards) {
    if (isWorkCard(card) && card.reference === "room") place(card, "room");
  }
  for (const item of items) {
    const choice = choiceFor(item, choices);
    if (choice === "omit") continue;
    if (choice === "linked") {
      for (const card of item.cards) place(card, card.reference, item.source.kind === "table");
    } else notes.push(item);
  }
  // Recover even if the window closes between writes. Save only confirmed
  // references and approved links, in the original stacking order.
  function save(remaining: number) {
    checkpoint(
      layout.cards.flatMap((card) => placements.get(card.id) ?? []),
      remaining,
    );
  }
  save(notes.length);
  for (const [index, item] of notes.entries()) {
    const choice = choiceFor(item, choices);
    const initialText =
      choice === "blank"
        ? ""
        : item.note && "carry" in item.note && (choice === "carry" || choice === "repeat")
          ? item.note[choice]
          : undefined;
    if (initialText === undefined) throw Error("Review the note before creating it.");
    const stem = pageFileStem(fileDisplayName(item.source.path), bridge().platform);
    const relativePath = nextPagePath(folder, stem, used, bridge().platform);
    used.add(relativePath.toLowerCase());
    signal.throwIfAborted();
    await bridge().createWorkspaceFile({
      workspaceId,
      relativePath,
      expectedVersionId: "main",
      initialText,
      exclusive: true,
    });
    signal.throwIfAborted();
    const fresh = await referenceFor(workspaceId, { kind: "file", path: relativePath });
    signal.throwIfAborted();
    if (originals.has(fresh)) throw Error("Couldn’t confirm the new note’s identity.");
    originals.add(fresh);
    for (const card of item.cards) place(card, fresh);
    save(notes.length - index - 1);
  }
  signal.throwIfAborted();
}
