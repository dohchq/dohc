import { prepareVisibilityPolicy } from "@dohc/security-contract/visibility-policy";
import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { isMain } from "../../canvasLayout";
import type { HistoryCursor, ListWorkspaceFilesResult } from "../../ipc/bridgeContract";
import {
  WYSIWYG_MARKDOWN_THRESHOLD_BYTES,
  utf8ByteLength,
} from "../../workspaces/workspaceTextLimits";
import { bridge } from "../bridge";
import { basenameOf, dirnameOf } from "../path";
import { editorHoldsDraft } from "../pendingEditorDrafts";
import { fittedPageName, pageFileStem } from "../workbench/new-file-name";
import type { Project } from "./copyForProject";
import { listCopyMoments } from "./copyHistory";
import {
  CopyProblem,
  readReceipt,
  receipt,
  receiptHeader,
  type Action,
  type Book,
} from "./copyReceipt";

export type Note = Project & { objectId: string };

export function bookPath({ folder, path }: Pick<Note, "folder" | "path">) {
  const { platform } = bridge();
  const stem = pageFileStem("Copies of " + fileDisplayName(path), platform);
  return folder + "/" + fittedPageName(stem, platform);
}

const unavailable = new CopyProblem("Reopen this note on its private canvas in Main.");
const unsaved = new CopyProblem("Save or recover the edits to this note before copying.");

async function settle({ workspaceId, path }: Note, signal: AbortSignal) {
  const file = { workspaceId, path };
  signal.throwIfAborted();
  if (await editorHoldsDraft({ ...file, save: true })) throw unsaved;
  signal.throwIfAborted();
  const saved = await bridge().retryEngineYDocSave(file);
  signal.throwIfAborted();
  if (saved === "closed") throw new CopyProblem("Reopen this note to check the latest edit.");
  if (await editorHoldsDraft({ ...file, save: false })) throw unsaved;
  signal.throwIfAborted();
}

// Only use names from this page's Main history. The Markdown link is evidence
// for a match, never a path to open. No other note's history or text is searched.
async function previousNames(note: Note, signal: AbortSignal) {
  const paths = new Set<string>();
  let cursor: HistoryCursor | undefined;
  // One metadata page can hold 50 saves. Cover the 4,096-save recovery window.
  const pages = Math.ceil(4096 / 50);
  for (let i = 0; i < pages; i++) {
    const page = await listCopyMoments(bridge(), note, signal, cursor);
    if ("status" in page || page.activeVersionId !== "main")
      throw new CopyProblem("Couldn’t check earlier names in History. Check again in Main.");
    for (const m of page.moments) {
      if (
        m.objectId === note.objectId &&
        m.versionId === "main" &&
        !m.protected &&
        !m.fromOutsideFolder &&
        m.contentKind !== "binary" &&
        m.path !== note.path
      )
        paths.add(m.path);
    }
    if (!page.nextCursor) return { paths };
    cursor = page.nextCursor;
  }
  return {
    paths,
    notice: `Checked the latest ${pages} History pages. More remain. Check Files for an earlier receipt.`,
  };
}

// A warm card can still show a replaced file. The Room can also become
// shared without the layout changing. Check again for every click.
async function checkNote(note: Note, signal: AbortSignal) {
  const { workspaceId, path, reference } = note;
  const [rooms, refs, versions, source] = await Promise.all([
    bridge().listChatChannels({ workspaceId, localOnly: true, omitFileThreads: true }),
    bridge().describeWorkReferences({ workspaceId, references: [reference] }),
    bridge().listWorkspaceVersions({ workspaceId }),
    bridge().listFileChats({ workspaceId, path }),
  ]);
  signal.throwIfAborted();
  const room = rooms.channels.find((c) => c.id === note.room);
  const link = refs.links.find((item) => item.reference === reference);
  if (
    room?.fileLinks?.kind !== "any" ||
    room.roomShared ||
    versions.activeVersionId !== "main" ||
    link?.open?.to !== "file" ||
    !isMain(link.versionId) ||
    link.open.path !== path ||
    !("fileObjectId" in source) ||
    source.fileObjectId !== note.objectId
  )
    throw unavailable;
  return rooms.channels;
}

function visibilityOf({ visibility }: ListWorkspaceFilesResult) {
  if (visibility.status !== "ready") throw unavailable;
  return prepareVisibilityPolicy(visibility.rules, visibility.ignoresCase);
}

async function findBook(note: Note, signal: AbortSignal): Promise<Book> {
  const { workspaceId, path, folder } = note;
  const target = bookPath(note);
  const [listing] = await Promise.all([
    bridge().listWorkspaceFiles({ workspaceId, filePath: target }),
    checkNote(note, signal),
  ]);
  signal.throwIfAborted();
  const policy = visibilityOf(listing);
  if (policy(path).visibility !== "visible" || policy(target).visibility !== "visible")
    throw unavailable;

  const exists = async (filePath: string) => {
    const result = await bridge().listWorkspaceFiles({ workspaceId, filePath });
    signal.throwIfAborted();
    const latest = visibilityOf(result);
    if (latest(path).visibility !== "visible" || latest(filePath).visibility !== "visible")
      throw unavailable;
    return result.files.some((f) => f.path === filePath);
  };
  const read = async (relativePath: string) => {
    if (await editorHoldsDraft({ workspaceId, path: relativePath, save: false }))
      throw new CopyProblem("Save or recover your edits to the receipt first.");
    signal.throwIfAborted();
    if (relativePath === target && !listing.files.some((f) => f.path === target)) return;
    const file = await bridge().readWorkspaceText({
      workspaceId,
      relativePath,
      expectedVersionId: "main",
    });
    signal.throwIfAborted();
    if (file.truncated || file.notUtf8)
      throw new CopyProblem("The receipt couldn’t be read in full. Check it in Files.");
    return { path: relativePath, hash: file.contentHash, text: file.text };
  };
  const direct = await read(target);
  if (direct?.text.startsWith(receiptHeader(note)))
    return { path: target, hash: direct.hash, copies: readReceipt(note, direct.text) };

  const { paths, notice } = await previousNames(note, signal);
  // A long lookup must not use the Room's pre-pagination permissions.
  const rooms = await checkNote(note, signal);
  const here = new Set<string>();
  const elsewhere = new Set<string>();
  const headers = new Map([[receiptHeader(note), note]]);
  let moved = false;
  for (const prior of paths) {
    if (policy(prior).visibility !== "visible") continue;
    const source = { ...note, path: prior };
    headers.set(receiptHeader(source), source);
    here.add(bookPath(source));
    const previous = dirnameOf(prior);
    if (previous === folder) continue;
    moved = true;
    const owners = rooms.filter((room) => room.folderPath === previous);
    const [owner] = owners;
    if (
      owners.length === 1 &&
      owner?.kind === "channel" &&
      owner.type === "chat" &&
      owner.fileLinks?.kind === "any" &&
      !owner.roomShared
    )
      elsewhere.add(bookPath({ folder: previous, path: prior }));
  }
  // A receipt moved alongside its page can still link to an earlier name.
  // Keep the full round-trip check, and update that link only on a real write.
  const parse = (file: NonNullable<typeof direct>): Book | undefined => {
    for (const [header, source] of headers) {
      if (file.text.startsWith(header))
        return { path: file.path, hash: file.hash, copies: readReceipt(source, file.text) };
    }
  };
  if (direct) {
    const found = parse(direct);
    if (found) return found;
    throw new CopyProblem("This receipt was edited or belongs to another note. Check it in Files.");
  }
  here.delete(target);
  let found: Book | undefined;
  for (const candidate of here) {
    if (policy(candidate).visibility !== "visible" || !(await exists(candidate))) continue;
    const file = await read(candidate);
    const match = file && parse(file);
    if (!match) continue;
    if (found)
      throw new CopyProblem(
        `More than one receipt matches. In Files, name the one to use “${basenameOf(target)}”.`,
      );
    found = { ...match, notice: `Using “${basenameOf(candidate)}” for this note.` };
  }
  if (found) return found;
  // Across canvases check only the exact filename, never its contents.
  for (const candidate of elsewhere) {
    if (policy(candidate).visibility !== "visible" || !(await exists(candidate))) continue;
    throw new CopyProblem(
      `Found “${basenameOf(candidate)}” on a previous canvas. If it’s this note’s receipt, move it beside the note as “${basenameOf(target)}” in Files, then check again.`,
    );
  }
  return {
    copies: [],
    hash: null,
    notice:
      notice ??
      (moved ? "This note moved. Check Files for a receipt on its previous canvas." : undefined),
  };
}

export async function readBook(note: Note, signal: AbortSignal, action?: Action): Promise<Book> {
  const { workspaceId, path } = note;
  signal.throwIfAborted();
  if (action?.copy) await settle(note, signal);
  const book = await findBook(note, signal);
  // A freshly reopened editor can be one debounce ahead of History. Let
  // the engine record its changes before matching the frozen selection.
  if (!action && book.copies.some((copy) => copy.saved)) await settle(note, signal);
  if (action?.copy && (await editorHoldsDraft({ workspaceId, path, save: false }))) throw unsaved;
  signal.throwIfAborted();
  return book;
}

export async function saveBook(note: Note, action: Action) {
  const target = {
    workspaceId: note.workspaceId,
    relativePath: action.before.path ?? bookPath(note),
    expectedVersionId: "main",
  };
  const text = receipt(note, action.after);
  const size = utf8ByteLength(text);
  if (size > WYSIWYG_MARKDOWN_THRESHOLD_BYTES)
    throw new CopyProblem(
      `The receipt would use ${size.toLocaleString()} bytes. The note limit is ${WYSIWYG_MARKDOWN_THRESHOLD_BYTES.toLocaleString()} bytes. Rename the receipt in Files to start another.`,
    );
  if (action.before.hash === null) {
    await bridge().createWorkspaceFile({ ...target, exclusive: true, initialText: text });
    return;
  }
  // Main refuses this write while any live editor owns the receipt. Never
  // replace an open Y.Doc or retry over a newer copy.
  const saved = await bridge().writeWorkspaceText({
    ...target,
    text,
    localMainOnly: true,
    expectedContentHash: action.before.hash,
  });
  if (saved.status !== "written")
    throw new CopyProblem("This receipt or version changed. Review it before trying again.");
}
