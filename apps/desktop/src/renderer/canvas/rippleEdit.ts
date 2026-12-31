import { liveDocumentKindForPath } from "@dohc/workspace-contracts/live-documents";
import {
  documentEditUpdate,
  documentMarkdownOf,
  getDohcProseMirrorSchema,
  yDocToArtifactMarkdown,
} from "@dohc/ydoc-projection";
import { createBodyReader } from "@dohc/ydoc-projection/body-sequence-reading";
import {
  BODY_CONTAINERS_FIELD,
  BODY_SEQUENCE_FIELD,
  declareBodySequence,
} from "@dohc/ydoc-projection/body-sequence-yjs";
import { leadingFrontmatter } from "@dohc/ydoc-projection/frontmatter";
import { isLossyDocument, isLossyMarkdown } from "@dohc/ydoc-projection/lossy-markdown";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import * as Y from "yjs";
import { bridge } from "../bridge";
import {
  engineDocRequestKey,
  retainEngineDocLease,
  type EngineDocLease,
} from "../collab/engineDocLease";
import { openVersionOf, reopenKeyOf } from "../documentVersionKey";
import {
  checkReview,
  editLimit,
  prosePlaces,
  readSaved,
  ReviewProblem,
  type MatchedNote,
  type Note,
  type Ripple,
} from "./rippleNotes";
import { singleEdit, type Wording } from "./rippleWords";
import type { CanvasContext } from "./types";

const stale = "A note changed or has unsaved edits. Nothing changed here. Check again.";
const manual = "Couldn’t isolate this wording safely. Edit this note directly.";
const originalChanged = "The original note changed or is unavailable. Check again.";

class ReviewUnavailable extends ReviewProblem {
  readonly scope = "review";
}

function retain(ctx: CanvasContext, note: Note) {
  const input = {
    workspaceId: ctx.workspaceId,
    path: note.page.source.path,
    enabled: true,
    reopenKey: ctx.versionEpoch,
    retryKey: 0,
  };
  return retainEngineDocLease(input, engineDocRequestKey(input), false);
}

function ready(lease: EngineDocLease, signal: AbortSignal) {
  if (lease.getSnapshot().outcome) return;
  return new Promise<void>((resolve, reject) => {
    const stop = lease.subscribe(() => {
      if (!lease.getSnapshot().outcome) return;
      stop();
      signal.removeEventListener("abort", abort);
      resolve();
    });
    function abort() {
      stop();
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

function current(lease: EngineDocLease, note: Note, role: "source" | "target") {
  const { outcome, saveState, changedOutside, deletion, permanentFailure, readOnlyTransition } =
    lease.getSnapshot();
  if (
    outcome?.kind !== "bound" ||
    outcome.versionId !== "main" ||
    outcome.objectId !== note.objectId ||
    outcome.headSha256 !== note.hash ||
    changedOutside ||
    deletion ||
    permanentFailure ||
    readOnlyTransition ||
    lease.unsavedEditsPending() ||
    (saveState.kind !== "unknown" && saveState.kind !== "saved-here") ||
    outcome.doc.isDestroyed ||
    yDocToArtifactMarkdown(outcome.doc) !== note.text ||
    (role === "target" && isLossyDocument(outcome.doc, note.hash))
  ) {
    if (role === "source") throw new ReviewUnavailable(originalChanged);
    throw new ReviewProblem(stale);
  }
  return outcome;
}

function editorBody(doc: Y.Doc) {
  return createBodyReader(
    getDohcProseMirrorSchema(),
    doc.getText(BODY_SEQUENCE_FIELD),
    doc.getMap(BODY_CONTAINERS_FIELD),
  ).reading().doc;
}

// Exact Markdown bytes alone don't say which marks the editor shows.
// Follow the one changed branch in the two actual editor documents.
function changedProse(before: ProseMirrorNode, after: ProseMirrorNode): boolean {
  if (!before.sameMarkup(after) || before.childCount !== after.childCount) return false;
  if (before.isText)
    return before.marks.every((mark) =>
      ["bold", "italic", "underline", "highlight"].includes(mark.type.name),
    );
  if (before.isTextblock && !["paragraph", "heading"].includes(before.type.name)) return false;
  let changed = false;
  for (let i = 0; i < before.childCount; i++) {
    const a = before.child(i);
    const b = after.child(i);
    if (a.eq(b)) continue;
    if (changed || !changedProse(a, b)) return false;
    changed = true;
  }
  return changed;
}

function reverse({ before, after }: Wording) {
  return { before: after, after: before };
}

function updateFor(state: Uint8Array, markdown: string, offset: number, wording: Wording) {
  const body = leadingFrontmatter(markdown)?.text.length ?? 0;
  const edit = singleEdit(markdown, offset, wording, body);
  if (!edit) throw new ReviewProblem(manual);
  const update = documentEditUpdate(state, edit, { keepBlocks: true });
  if (!update) throw new ReviewProblem(manual);
  return update;
}

// The saved artifact can differ from the editing representation. Require a
// dry run to reproduce every other character, including the final newline.
export function previewUpdate(
  doc: Y.Doc,
  text: string,
  at: number,
  wording: Wording,
  undo = false,
) {
  const limit = editLimit(text, wording);
  if (limit) throw new ReviewProblem(limit);
  const markdown = documentMarkdownOf(doc);
  if (markdown !== text.replaceAll("\r\n", "\n") || !prosePlaces(text, wording.before).includes(at))
    throw new ReviewProblem(manual);
  // The editor searches LF text, including any context needed to distinguish
  // duplicates. Compare the saved artifact against the original file spelling.
  const offset = text.slice(0, at).replaceAll("\r\n", "\n").length;
  const expected = text.slice(0, at) + wording.after + text.slice(at + wording.before.length);
  const state = Y.encodeStateAsUpdate(doc);
  const update = updateFor(state, markdown, offset, wording);
  const trial = new Y.Doc();
  try {
    declareBodySequence(trial);
    Y.applyUpdate(trial, state);
    Y.applyUpdate(trial, update);
    const original = editorBody(doc);
    if (
      yDocToArtifactMarkdown(trial) !== expected ||
      !prosePlaces(expected, wording.after).includes(at) ||
      !changedProse(original, editorBody(trial))
    )
      throw new ReviewProblem(manual);
    // The new wording may be unique even when the old wording needed
    // context. Recompute Undo on the edited copy, using the same writer.
    if (!undo) {
      const next = documentMarkdownOf(trial);
      if (next !== expected.replaceAll("\r\n", "\n") || isLossyMarkdown(expected))
        throw new ReviewProblem(manual);
      const back = updateFor(Y.encodeStateAsUpdate(trial), next, offset, reverse(wording));
      Y.applyUpdate(trial, back);
      if (yDocToArtifactMarkdown(trial) !== text || !original.eq(editorBody(trial)))
        throw new ReviewProblem(manual);
    }
    return { update, expected };
  } finally {
    trial.destroy();
  }
}

export async function changeOne(
  ctx: CanvasContext,
  change: Ripple,
  source: Note,
  target: MatchedNote,
  index: number,
  signal: AbortSignal,
  saving: () => void,
): Promise<MatchedNote> {
  const place = target.places[index]!;
  const undo = place.decision === "changed";
  const wording = undo ? reverse(change.wording) : change.wording;
  if (!undo && target.manual) throw new ReviewProblem(target.manual);
  if (
    place.decision === "kept" ||
    source.objectId === target.objectId ||
    [source, target].some((n) => liveDocumentKindForPath(n.page.source.path) !== "richdoc") ||
    isLossyMarkdown(target.text)
  )
    throw new ReviewProblem(manual);

  const { workspaceId } = ctx;
  const check = async () => {
    try {
      await checkReview(ctx, change, [target.page], signal);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ReviewProblem) throw new ReviewUnavailable(error.message);
      // A missing target and a lost private canvas can both fail the same
      // check. Recheck without the target only to choose which error to show.
      try {
        await checkReview(ctx, change, [], signal);
      } catch {
        signal.throwIfAborted();
        throw new ReviewUnavailable("Couldn’t verify the original save or private canvas.");
      }
      throw new ReviewProblem("Couldn’t verify this note. It may have moved.");
    }
  };
  const stillMain = () => {
    signal.throwIfAborted();
    if (openVersionOf(workspaceId) !== "main" || ctx.versionEpoch !== reopenKeyOf(workspaceId))
      throw new ReviewUnavailable("Main changed. Check the saved notes again.");
  };
  const unchanged = async (note: Note) => {
    const saved = await readSaved(workspaceId, note.page, signal);
    if (saved.hash !== note.hash || saved.text !== note.text) throw new ReviewProblem(stale);
  };
  stillMain();
  await check();
  stillMain();
  const original = retain(ctx, source);
  let editing: EngineDocLease | undefined;
  let submitted = false;
  try {
    editing = retain(ctx, target);
    await Promise.all([ready(original, signal), ready(editing, signal)]);
    stillMain();
    await Promise.all([
      check(),
      unchanged(source).catch(() => {
        signal.throwIfAborted();
        throw new ReviewUnavailable(originalChanged);
      }),
      unchanged(target),
    ]);
    // No await between checking both live documents and the single update.
    stillMain();
    current(original, source, "source");
    const bound = current(editing, target, "target");
    const { update, expected } = previewUpdate(bound.doc, target.text, place.at, wording, undo);
    saving();
    submitted = true;
    Y.applyUpdate(bound.doc, update, "time-lens");
    await bound.flushPendingLocalUpdates();
    stillMain();
    const result = await bridge().retryEngineYDocSave({
      workspaceId,
      path: target.page.source.path,
    });
    if (result !== "settled") throw new ReviewProblem(stale);
    stillMain();
    const saved = await readSaved(workspaceId, target.page, signal);
    // Carry only the verified identity. The old row can have a refusal
    // from a different occurrence, which a successful Undo resolves.
    const next = { ...saved, objectId: target.objectId };
    if (saved.text !== expected || current(editing, next, "target").doc !== bound.doc)
      throw new ReviewProblem(stale);
    const delta = wording.after.length - wording.before.length;
    const places: MatchedNote["places"] = target.places.map((p, i) =>
      i === index
        ? { at: p.at, decision: undo ? undefined : "changed" }
        : { ...p, at: p.at > place.at ? p.at + delta : p.at },
    );
    // The next change may be too large even when this one fit. Undo is
    // checked against its own result and can make space available again.
    const remaining = places.some((p) => p.decision !== "changed");
    return {
      ...next,
      places,
      manual: remaining ? editLimit(next.text, change.wording) : undefined,
    };
  } catch (error) {
    if (submitted)
      throw new ReviewUnavailable(
        "Edit sent, but the save isn’t confirmed. Check the note before retrying.",
      );
    throw error instanceof ReviewProblem ? error : new ReviewProblem(manual);
  } finally {
    editing?.release();
    original.release();
  }
}
