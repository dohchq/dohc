import { isCanvasFolder } from "@dohc/workspace-contracts/canvas";
import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { truncateName } from "@dohc/workspace-contracts/names";
import { leadingFrontmatter } from "@dohc/ydoc-projection/frontmatter";
import { isMain } from "../../canvasLayout";
import { isPathTaken } from "../../ipc/errorWords";
import { WORKSPACE_TEXT_EDITOR_MAX_BYTES } from "../../workspaces/workspaceTextLimits";
import { bridge } from "../bridge";
import { basenameOf, dirnameOf } from "../path";
import { editorHoldsDraft } from "../pendingEditorDrafts";
import { nextPagePath, pageFileStem } from "../workbench/new-file-name";
import { canvasFolderLabel } from "./canvasPages";
import type { TakeNote } from "./canvasTakesModel";
import type { CanvasContext } from "./types";

export class NoteUnavailable extends Error {}

function sourceFolder(ctx: CanvasContext, path: string) {
  const folder = dirnameOf(path);
  const root = folder.split("/", 1)[0]!;
  if (root === ctx.folder) return ctx.title + folder.slice(root.length);
  const label = canvasFolderLabel(folder, ctx.canvasTitles);
  if (label) return label;
  return isCanvasFolder(root) ? "Another canvas" + folder.slice(root.length) : folder || "Home";
}

function describeNotes(ctx: CanvasContext, notes: readonly TakeNote[]) {
  const sources = notes.map(({ source: { path } }) => ({
    path,
    title: fileDisplayName(path),
    folder: sourceFolder(ctx, path),
    moved: dirnameOf(path) !== ctx.folder,
  }));
  return sources.map((source, index) => {
    const other = sources[1 - index];
    const { title, folder, path } = source;
    let detail = other?.title === title ? folder : undefined;
    if (detail && detail === other?.folder) {
      // Two extensions can share a stem. When even canvas titles match,
      // distinguish by position without revealing the hidden folder ids.
      if (basenameOf(path) !== basenameOf(other.path)) detail += " / " + basenameOf(path);
      else {
        const vertical = notes[0]!.bounds.x === notes[1]!.bounds.x;
        detail += " · " + (vertical ? ["Upper", "Lower"] : ["Left", "Right"])[index];
      }
    }
    return { ...source, detail, label: detail ? title + " · " + detail : title };
  });
}

async function readNote(
  workspaceId: string,
  source: ReturnType<typeof describeNotes>[number],
  signal: AbortSignal,
) {
  const { path, label } = source;
  const file = { workspaceId, path };
  const unsaved = new NoteUnavailable(
    "Save or recover the edits in “" + label + "” before trying again.",
  );
  // Flush just this editor, then ask the engine to settle its Y.Doc. A closed
  // note has no session to settle. Never fall back to disk on a failed save.
  if (await editorHoldsDraft({ ...file, save: true })) throw unsaved;
  signal.throwIfAborted();
  await bridge().retryEngineYDocSave(file);
  signal.throwIfAborted();
  const read = await bridge().readWorkspaceText({
    workspaceId,
    relativePath: path,
    expectedVersionId: "main",
  });
  signal.throwIfAborted();
  if (read.truncated)
    throw new NoteUnavailable(
      "Only part of “" +
        label +
        "” was read. The editor reads up to " +
        WORKSPACE_TEXT_EDITOR_MAX_BYTES.toLocaleString() +
        " bytes.",
    );
  if (read.notUtf8) throw new NoteUnavailable("Save “" + label + "” as UTF-8 first.");
  if (await editorHoldsDraft({ ...file, save: false })) throw unsaved;
  return { ...source, text: read.text };
}

export type Snapshot = Awaited<ReturnType<typeof readNote>>;

export function sections({ text }: Snapshot) {
  const properties = leadingFrontmatter(text)?.text ?? "";
  return { properties, body: text.slice(properties.length) };
}

export async function readTakeNotes(
  ctx: CanvasContext,
  notes: readonly TakeNote[],
  signal: AbortSignal,
) {
  const { workspaceId } = ctx;
  const snapshots = await Promise.all(
    describeNotes(ctx, notes).map((source) => readNote(workspaceId, source, signal)),
  );
  signal.throwIfAborted();
  // A warm widget can keep its old path through a failed lookup. It must
  // still point at the same file before we show or copy anything from it.
  const references = notes.flatMap(({ reference }) => (reference ? [reference] : []));
  if (references.length) {
    const { links } = await bridge().describeWorkReferences({ workspaceId, references });
    signal.throwIfAborted();
    for (const { source, reference } of notes) {
      const link = links.find((view) => view.reference === reference);
      if (link?.open?.to !== "file" || link.open.path !== source.path || !isMain(link.versionId))
        throw new NoteUnavailable("A note moved or became unavailable. Select it again.");
    }
  }
  // Only a private local canvas gets a one-click copy. As with Paste, check
  // the current Room even when its layout hasn't changed. Compare uses the
  // same answer to say who can see the result before the person creates it.
  let direct = false;
  if (ctx.directOpen) {
    const result = await bridge()
      .listChatChannels({ workspaceId, localOnly: true, omitFileThreads: true })
      .catch(() => null);
    const room = result?.channels.find((channel) => channel.id === ctx.channel.id);
    direct = room?.fileLinks?.kind === "any" && !room.roomShared;
  }
  return { snapshots, direct };
}

// Keep provenance in the filename. No extra lines in the document, hidden
// pointers, workspace paths or Room details. A copy of Take 2 becomes Take 3.
export function takePaths(ctx: CanvasContext, snapshots: Snapshot[], destination = ctx.folder) {
  const [a, b] = snapshots.map(({ title }) => title.replace(/ · Take \d+$/, "") || title);
  const base =
    b && b !== a ? truncateName(a!, 104) + " + " + truncateName(b, 104) : truncateName(a!, 216);
  const platform = bridge().platform;
  const stem = pageFileStem(base, platform) + (b ? " · Mix" : " · Take");
  const used = new Set([...ctx.files, ...snapshots].map((file) => file.path.toLowerCase()));
  for (const folder of ctx.folders) used.add(folder.toLowerCase());
  // The original counts as the first take.
  if (!b) used.add(((destination ? destination + "/" : "") + stem + ".md").toLowerCase());
  return {
    next: () => nextPagePath(destination, stem, used, platform),
    taken: (path: string) => used.add(path.toLowerCase()),
  };
}

export async function saveTake(
  ctx: CanvasContext,
  snapshots: Snapshot[],
  initialText: string,
  signal: AbortSignal,
  destination = ctx.folder,
) {
  const paths = takePaths(ctx, snapshots, destination);
  for (;;) {
    signal.throwIfAborted();
    const relativePath = paths.next();
    try {
      const file = await bridge().createWorkspaceFile({
        workspaceId: ctx.workspaceId,
        expectedVersionId: "main",
        relativePath,
        initialText,
        exclusive: true,
      });
      return file.path;
    } catch (error) {
      if (!isPathTaken(error)) throw error;
      paths.taken(relativePath);
    }
  }
}
