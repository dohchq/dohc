import { isWorkCard, workReferences, type Card } from "@dohc/workspace-contracts/canvas";
import { truncateName } from "@dohc/workspace-contracts/names";
import { bridge } from "../bridge";
import { sha256 } from "../sha256";
import { nextPagePath, pageFileStem } from "../workbench/new-file-name";
import { referenceFor } from "./canvasStore";
import { canTakeNotes } from "./canvasTakesModel";
import { NoteUnavailable, readTakeNotes, type Snapshot } from "./canvasTakeNotes";
import { readRoundSources, type Round, type RoundItem, type RoundSource } from "./nextRound";
import { placement, planRehearsalStorage } from "./rehearsalCheckpoint";
import type { Rehearsal } from "./rehearsalLink";
import {
  draftView,
  planSheet,
  readSheet,
  SheetUnavailable,
  sheetDigest,
  writeSheet,
  type ListNames,
  type Sheet,
} from "./rehearsalLists";
import { changeLabel, type RowPair } from "./rehearsalModel";
import { checkRehearsalRows, rehearsalRows, saveRehearsalRows } from "./rehearsalStorage";
import { ownedPage } from "./timeLens";

type Material = { kind: "note"; note: Snapshot } | { kind: "list"; sheet: Sheet };

export type Piece = {
  item: RoundItem;
  name: string;
  digest: string;
  material: Material;
};

export type Side = {
  pieces: Piece[];
  placed: Set<string>;
  skipped: number;
  problems: string[];
};

export function sideKey({ ctx, layout, visibility, deletedFolders }: RoundSource) {
  return JSON.stringify([
    ctx.workspaceId,
    ctx.versionEpoch,
    ctx.channel.id,
    ctx.directOpen,
    layout.id,
    layout.title,
    layout.cards.map((card) => [
      card.id,
      card.reference,
      card.bounds,
      card.z,
      card.sticky,
      isWorkCard(card) && card.view,
    ]),
    visibility,
    [...deletedFolders],
  ]);
}

export async function readSide(input: RoundSource, signal: AbortSignal, wanted?: Set<string>) {
  const { ctx, layout } = input;
  const pieces: Piece[] = [];
  const problems: string[] = [];
  const items = await readRoundSources(input, signal);
  let skipped = layout.cards.filter((card) => card.reference !== "room").length;
  for (const item of items) {
    signal.throwIfAborted();
    if (wanted && !wanted.has(item.key)) continue;
    const { source, cards } = item;
    try {
      if (source.kind === "file" && ownedPage(source.path)) {
        const notes = [{ ...cards[0]!, source }];
        if (!canTakeNotes(notes)) continue;
        const result = await readTakeNotes(ctx, notes, signal);
        if (!result.direct) throw new NoteUnavailable("The Room is no longer private.");
        const note = result.snapshots[0]!;
        pieces.push({
          item,
          name: note.title,
          material: { kind: "note", note },
          digest: await sha256(note.text),
        });
      } else if (
        source.kind === "table" &&
        source.recordId === undefined &&
        !source.path.split("/").some((segment) => segment.startsWith("."))
      ) {
        const sheet = await readSheet(ctx.workspaceId, source, signal);
        pieces.push({
          item,
          name: sheet.name,
          material: { kind: "list", sheet },
          digest: await sheetDigest(sheet),
        });
      } else continue;
      skipped -= cards.length;
    } catch (error) {
      signal.throwIfAborted();
      problems.push(
        error instanceof NoteUnavailable || error instanceof SheetUnavailable
          ? error.message
          : source.kind === "table"
            ? "Couldn’t read a list’s latest rows. Refresh to try again."
            : "Couldn’t read a note’s latest edits.",
      );
    }
  }
  signal.throwIfAborted();
  // One long list can span many reads. Recheck the Room, Main, export rules
  // and every address before exposing the result or starting a copy.
  if (pieces.length) {
    const { visibility } = await bridge().listWorkspaceFiles({ workspaceId: ctx.workspaceId });
    signal.throwIfAborted();
    const latest = await readRoundSources({ ...input, visibility }, signal);
    const byKey = new Map(latest.map((item) => [item.key, item.source]));
    if (
      pieces.some(({ item }) => JSON.stringify(item.source) !== JSON.stringify(byKey.get(item.key)))
    )
      throw new NoteUnavailable("A source moved or became unavailable. Refresh to check again.");
  }
  return { pieces, placed: new Set(workReferences(layout.cards)), skipped, problems };
}

export function stillReviewed(chosen: Piece[], latest: Side) {
  const now = new Map(latest.pieces.map((piece) => [piece.item.key, piece]));
  return chosen.every(({ item, name, material, digest }) => {
    const other = now.get(item.key);
    if (
      !other ||
      name !== other.name ||
      digest !== other.digest ||
      JSON.stringify(item.source) !== JSON.stringify(other.item.source) ||
      JSON.stringify(item.cards) !== JSON.stringify(other.item.cards)
    )
      return false;
    if (material.kind === "note") return other.material.kind === "note";
    return (
      other.material.kind === "list" &&
      other.material.sheet.revisionSha256 === material.sheet.revisionSha256
    );
  });
}

export function listTitles(pieces: Piece[], title: string, taken: ListNames["taken"]) {
  const names = new Map<string, string>();
  const used = new Set<string>();
  for (const piece of pieces) {
    if (piece.material.kind !== "list") continue;
    const base = pageFileStem(
      truncateName(piece.name, 60) + " · " + truncateName(title.trim(), 48),
      bridge().platform,
      "Draft list",
    );
    let name = base;
    for (let n = 2; taken(name) || used.has(name.toLowerCase()); n++) name = base + " " + n;
    used.add(name.toLowerCase());
    names.set(piece.item.key, name);
  }
  return names;
}

export async function rehearsalRound(
  input: RoundSource,
  chosen: Piece[],
  title: string,
  names: Map<string, string>,
  lists: ListNames,
  signal: AbortSignal,
): Promise<Round> {
  const { layout, ctx } = input;
  const { workspaceId } = ctx;
  // Probe storage only here. Once createCanvas makes the folder its first
  // checkpoint must precede any further database work.
  await checkRehearsalRows(chosen, signal);
  signal.throwIfAborted();
  const start = planRehearsalStorage(workspaceId, layout.id, title, chosen);
  const jobs = chosen.map(({ item, name, material, digest }) => {
    const list =
      material.kind === "list"
        ? planSheet(workspaceId, names.get(item.key)!, material.sheet, lists.taken)
        : undefined;
    const cards = item.cards.map((card) => ({
      card,
      view: list && draftView(card.view, list.fields),
    }));
    return {
      item,
      digest,
      name,
      list,
      cards,
      note: material.kind === "note" ? material.note : undefined,
    };
  });
  return {
    title,
    async prepare(folder, checkpoint) {
      const draftId = folder.slice("canvas-".length);
      const { remember, release } = start(draftId, checkpoint);
      const used = new Set<string>();
      const references = new Set(workReferences(layout.cards));
      const placed = new Map<string, Card>();
      remember([], jobs.length);
      try {
        for (const [index, job] of jobs.entries()) {
          signal.throwIfAborted();
          let fresh: string;
          let rows: RowPair[] | undefined;
          if (job.list) {
            const copy = await writeSheet(job.list, lists.make, signal);
            signal.throwIfAborted();
            rows = copy.pairs;
            fresh = await referenceFor(workspaceId, copy.source);
          } else {
            const platform = bridge().platform;
            const relativePath = nextPagePath(
              folder,
              pageFileStem(job.name, platform),
              used,
              platform,
            );
            used.add(relativePath.toLowerCase());
            const file = await bridge().createWorkspaceFile({
              workspaceId,
              relativePath,
              expectedVersionId: "main",
              exclusive: true,
              initialText: job.note!.text,
            });
            signal.throwIfAborted();
            if (file.path !== relativePath) throw Error("Couldn’t confirm the new note.");
            fresh = await referenceFor(workspaceId, { kind: "file", path: relativePath });
          }
          signal.throwIfAborted();
          if (references.has(fresh)) throw Error("Couldn’t confirm a separate copy.");
          references.add(fresh);
          for (const { card, view } of job.cards) placed.set(card.id, placement(card, fresh, view));
          const pair = { from: job.item.key, to: fresh, base: job.digest, rowCount: rows?.length };
          remember(
            layout.cards.flatMap((card) => placed.get(card.id) ?? []),
            jobs.length - index - 1,
            pair,
          );
          if (rows) await saveRehearsalRows(workspaceId, draftId, layout.id, pair, rows);
          signal.throwIfAborted();
        }
      } finally {
        release();
      }
    },
  };
}

export async function compareRehearsal(
  source: RoundSource,
  draft: RoundSource,
  book: Rehearsal,
  signal: AbortSignal,
) {
  // Bookmarks only pair work that still resolves on both private canvases.
  // Never use stored references or names to open a file or a list.
  signal.throwIfAborted();
  if (
    source.ctx.workspaceId !== draft.ctx.workspaceId ||
    source.layout.id !== book.origin ||
    source.layout.id === draft.layout.id
  )
    throw new NoteUnavailable("Open this draft and its original in the same home.");
  const [left, right] = await Promise.all([
    readSide(source, signal, new Set(book.pairs.map((p) => p.from))),
    readSide(draft, signal, new Set(book.pairs.map((p) => p.to))),
  ]);
  const originals = new Map(left.pieces.map((piece) => [piece.item.key, piece]));
  const drafts = new Map(right.pieces.map((piece) => [piece.item.key, piece]));
  const pairs = await Promise.all(
    book.pairs.map(async (pair) => {
      const a = originals.get(pair.from);
      const b = drafts.get(pair.to);
      if (!a || !b || a.material.kind !== b.material.kind || pair.from === pair.to)
        return { a, b, status: "Unavailable" as const };
      let digest = b.digest;
      let rows: RowPair[] | undefined;
      if (b.material.kind === "list") {
        if (
          a.material.kind !== "list" ||
          a.material.sheet.standardColumns !== b.material.sheet.standardColumns ||
          JSON.stringify(a.material.sheet.columns) !== JSON.stringify(b.material.sheet.columns)
        )
          return { a, b, status: "Fields differ" as const };
        rows = await rehearsalRows(draft.ctx.workspaceId, draft.layout.id, book.origin, pair);
        signal.throwIfAborted();
        if (!rows) return { a, b, status: "Unavailable" as const };
        digest = await sheetDigest(b.material.sheet, rows);
      }
      return { a, b, status: changeLabel(a.digest, digest, pair.base), rows };
    }),
  );
  return { pairs, left, right };
}
