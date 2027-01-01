import {
  HistoryOperationId,
  HistoryOperationReadResult,
  HistoryOperationUndoResult,
  OperationRecovery,
  type UndoRefusal,
} from "@dohc/workspace-contracts/history-operation";
import { z } from "zod";
import { WorkReference } from "@dohc/workspace-contracts/links";
import { MAX_VERSIONED_BINARY_FILE_BYTES } from "@dohc/workspace-contracts/engine";
import { newFileTextLimitReason, utf8ByteLength } from "../../workspaces/workspaceTextLimits";
import { MAX_FILE_TOKENS, WRITE_ASSET_MAX_BYTES } from "../bridgeConstants";
import {
  DROP_IMPORT_LIMITS,
  EXPLORER_MENU_COMMANDS,
  IMPORT_SKIP_REASONS,
  IMPORT_SKIPPED_PATH_MAX_CHARS,
  IMPORT_SKIPS_LISTED,
} from "../channels";
import {
  PATH_STRING,
  SAFE_RELATIVE_PATH,
  OPAQUE_ID,
  WORKSPACE_EDITOR_TEXT,
  WORKSPACE_ID,
  WORKSPACE_TEXT_CONTENT_HASH,
  WorkspaceIdPayload,
} from "./fields";

export const ListWorkspaceFilesPayload = WorkspaceIdPayload.extend({
  includeListDelivery: z.literal(true).optional(),
  filePath: PATH_STRING.optional(),
  // Activity refreshes may reuse main's last complete listing. Every other
  // caller omits this and forces a disk/share walk, so direct mutations and
  // the Explorer's explicit refresh cannot observe a pre-watcher cache.
  allowCached: z.literal(true).optional(),
});

export const WorkspaceFileEntry = z.object({
  path: PATH_STRING,
  /** A table here has changes this computer keeps for its server. `attention`: they won't go by themselves. */
  listChangesWaiting: z
    .object({
      datasetId: z.string().min(1).max(200),
      tableId: z.string().min(1).max(200),
      attention: z.boolean(),
    })
    .strict()
    .optional(),
  kind: z.enum(["file", "database"]),
});
export type WorkspaceFileEntry = z.infer<typeof WorkspaceFileEntry>;

export const WorkspacePathListing = z.object({
  files: z.array(WorkspaceFileEntry),
  // Directories ride along so empty folders
  // appear in the tree. Optional so older fixtures/consumers keep parsing;
  // the main-side walk always provides it.
  folders: z.array(PATH_STRING).optional(),
  // Hit-only presentation provenance. Absence means this request performed
  // the owned-workspace walk; a cached answer must be revalidated before the
  // renderer uses it as evidence that a path is missing.
  cached: z.literal(true).optional(),
});
export type WorkspacePathListing = z.infer<typeof WorkspacePathListing>;

export const WorkspaceListingVisibility = z.object({
  status: z.enum(["ready", "degraded", "unavailable"]),
  ignoresCase: z.boolean().optional(),
  rules: z.array(
    z.object({
      path: z.string().min(1),
      visibility: z.enum(["visible", "hidden"]).optional(),
      export: z.enum(["included", "excluded", "redacted"]).optional(),
    }),
  ),
});
export type WorkspaceListingVisibility = z.infer<typeof WorkspaceListingVisibility>;

export const ListWorkspaceFilesResult = WorkspacePathListing.extend({
  visibility: WorkspaceListingVisibility,
});
export type ListWorkspaceFilesResult = z.infer<typeof ListWorkspaceFilesResult>;

const ListingRevision = z.string().min(1).max(128);
export const RefreshCanvasFilesPayload = WorkspaceIdPayload.extend({
  previousRevision: ListingRevision.optional(),
}).strict();
export const RefreshCanvasFilesResult = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("full"),
    listing: ListWorkspaceFilesResult.strict(),
    revision: ListingRevision.optional(),
  }),
  z.strictObject({
    kind: z.literal("unchanged"),
    cached: z.literal(true),
    visibility: WorkspaceListingVisibility,
    revision: ListingRevision,
  }),
]);

// A live document starts within the editor's limit. Any other new file, such
// as a CSV export, may be larger.
export const CreateWorkspaceFilePayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    relativePath: PATH_STRING,
    initialText: z.string(),
    exclusive: z.boolean().optional(),
    expectedVersionId: z.string().min(1).max(200).optional(),
  })
  .superRefine(({ relativePath, initialText }, ctx) => {
    const reason = newFileTextLimitReason(relativePath, utf8ByteLength(initialText));
    if (reason) ctx.addIssue({ code: "custom", path: ["initialText"], message: reason });
  });
export type CreateWorkspaceFilePayload = z.infer<typeof CreateWorkspaceFilePayload>;

export const CreateWorkspaceFileResult = z.object({
  path: PATH_STRING,
});
export const MoveWorkspacePathResult = CreateWorkspaceFileResult.extend(
  OperationRecovery.partial().shape,
);
export type MoveWorkspacePathResult = z.infer<typeof MoveWorkspacePathResult>;
export type CreateWorkspaceFileResult = z.infer<typeof CreateWorkspaceFileResult>;

export const CreateWorkspaceFolderPayload = z.object({
  workspaceId: WORKSPACE_ID,
  relativePath: PATH_STRING,
  exclusive: z.boolean().optional(),
  expectedVersionId: z.string().min(1).max(200).optional(),
});

// rename === move: one engine — F2, inline rename, and drag-drop all call it.
export const DuplicateWorkspaceFilePayload = z
  .object({ workspaceId: WORKSPACE_ID, relativePath: PATH_STRING })
  .strict();
export const DuplicateWorkspaceFileResult = CreateWorkspaceFileResult.extend({
  ...OperationRecovery.shape,
  materialized: z.boolean(),
});

// confirmNotVersioned: the person agreed to change, in a version, files that
// version does not track, so the change happens in Main too.
export const MoveWorkspacePathPayload = z.object({
  workspaceId: WORKSPACE_ID,
  fromPath: PATH_STRING,
  toPath: PATH_STRING,
  confirmNotVersioned: z.literal(true).optional(),
  // The person agreed that the move may change who can see the item.
  confirmAccessChange: z.literal(true).optional(),
});

export const DeleteWorkspacePathPayload = z.object({
  workspaceId: WORKSPACE_ID,
  relativePath: PATH_STRING,
  expectedVersionId: z.string().min(1).max(200).optional(),
  emptyFolderOnly: z.boolean().optional(),
  confirmNotVersioned: z.literal(true).optional(),
});
export type DeleteWorkspacePathPayload = z.infer<typeof DeleteWorkspacePathPayload>;

// With emptyFolderOnly, false also means an empty folder was removed or a
// nonempty folder was preserved. This mode never trashes descendants.
// trashed: true = OS trash; false = the .dohc/local/trash fallback (cross-
// filesystem mounts where g_file_trash rejects), which is recoverable too — or
// a share view, whose delete removes the projection of a moment rather than a
// file the workspace owns. There the change is what can be taken back: the
// granter's copy is untouched until they accept it.
export const DeleteWorkspacePathResult = z
  .object({ trashed: z.boolean() })
  .extend(OperationRecovery.partial().shape);
export const ReadHistoryOperationPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    operationId: HistoryOperationId,
    cursor: z.string().optional(),
  })
  .strict();
export { HistoryOperationReadResult as ReadHistoryOperationResult };
export const UndoHistoryOperationPayload = z
  .object({ workspaceId: WORKSPACE_ID, operationId: HistoryOperationId })
  .strict();
export { HistoryOperationUndoResult as UndoHistoryOperationResult };
export type UndoHistoryOperationRefusal = z.infer<typeof UndoRefusal>;
export type DeleteWorkspacePathResult = z.infer<typeof DeleteWorkspacePathResult>;

// relativePath absent = export the whole workspace. The output path comes
// from a MAIN-process save dialog — the renderer never names one. null =
// the user cancelled the dialog.
export const ExportWorkspaceZipPayload = z.object({
  workspaceId: WORKSPACE_ID,
  relativePath: PATH_STRING.optional(),
});
export type ExportWorkspaceZipPayload = z.infer<typeof ExportWorkspaceZipPayload>;

export const ExportWorkspaceZipResult = z.object({
  path: PATH_STRING.nullable(),
});
export type ExportWorkspaceZipResult = z.infer<typeof ExportWorkspaceZipResult>;

// Document export ("Copy as Markdown" ships purely through the renderer's own
// clipboard call — no IPC needed). Markdown/HTML/PDF export all land through
// this one channel. For `kind: "markdown"` the content is the document's raw
// markdown (frontmatter included), written verbatim to a .md file — the
// text-first export. For HTML/PDF the renderer builds the same self-contained
// HTML (title + rendered body + inline styles, no external assets); main
// either writes it verbatim (`kind: "html"`) or renders it in a hidden
// offscreen window and writes the resulting PDF bytes (`kind: "pdf"`). The
// output path — like ExportWorkspaceZipPayload — comes from a MAIN-process
// save dialog outside the workspace, since export is explicitly
// user-directed; null = cancelled.
const EXPORT_DOCUMENT_SUGGESTED_NAME = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => !/[/\\\0]/.test(value), {
    message: "suggested export name must not contain path separators",
  });

export const ExportDocumentFilePayload = z.object({
  workspaceId: WORKSPACE_ID,
  suggestedName: EXPORT_DOCUMENT_SUGGESTED_NAME,
  // This describes the reviewed selection. The Room and its sharing state
  // come from the open home after the native picker returns.
  playable: z
    .object({
      channelId: OPAQUE_ID,
      folder: PATH_STRING,
      paths: z.array(PATH_STRING).min(1),
    })
    .optional(),
  // kind "markdown": the raw document markdown, written verbatim.
  // kind "html"/"pdf": the rendered, self-contained HTML document — for a PDF
  // export this is the source main prints, not the output bytes. Bounded
  // generously; a document this large has no business round-tripping through
  // IPC as a single string.
  content: z
    .string()
    .min(1)
    .max(20 * 1024 * 1024),
  kind: z.enum(["markdown", "html", "pdf"]),
});

export const ExportDocumentFileResult = z.object({
  path: PATH_STRING.nullable(),
});

// The name shown on the card is a precondition. Main gets the actual file
// from the saved placement and the engine, never from a renderer file path.
export const DragCanvasFilePayload = z.strictObject({
  workspaceId: WORKSPACE_ID,
  channelId: OPAQUE_ID,
  cardId: z.uuid(),
  reference: WorkReference,
  path: SAFE_RELATIVE_PATH,
  expectedObjectId: OPAQUE_ID.optional(),
});
export type DragCanvasFilePayload = z.infer<typeof DragCanvasFilePayload>;

export const EXPLORER_MENU_SURFACES = ["files", "home", "home-object"] as const;
export type ExplorerMenuSurface = (typeof EXPLORER_MENU_SURFACES)[number];

// Explorer context menu: the renderer names what was right-clicked, main
// answers with the entries it offers there, labels included, and the renderer
// draws exactly those. Each entry's handler still checks its own authority.
export const ReadExplorerMenuPayload = z.object({
  workspaceId: WORKSPACE_ID,
  // Absent for the root (container background) menu.
  path: PATH_STRING.optional(),
  kind: z.enum(["file", "folder", "root"]),
  // Which Explorer surface opened the menu; only narrows what Files offers.
  surface: z.enum(EXPLORER_MENU_SURFACES),
  // Whether the row is pinned. For a selection, whether every row in it is.
  pinned: z.boolean(),
  // How many rows the menu acts on, when the row is in a selection of two
  // or more. The menu then offers only what acts on every row, and says how
  // many.
  count: z.number().int().min(2).optional(),
  object: z.enum(["app", "collection", "data-collection"]).optional(),
});
export type ReadExplorerMenuPayload = z.infer<typeof ReadExplorerMenuPayload>;

export const ExplorerMenuCommand = z.enum(EXPLORER_MENU_COMMANDS);
export type ExplorerMenuCommand = z.infer<typeof ExplorerMenuCommand>;

export const ExplorerMenuEntry = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("item"), label: z.string().min(1).max(80), id: ExplorerMenuCommand })
    .strict(),
  z.object({ kind: z.literal("separator") }).strict(),
]);
export type ExplorerMenuEntry = z.infer<typeof ExplorerMenuEntry>;
export const ExplorerMenuEntries = z.array(ExplorerMenuEntry).max(32);

// The menu's Show in Finder row, and its Windows and Linux twins. main checks
// the path is inside the workspace before the OS sees it.
export const RevealExplorerPathPayload = z.object({
  workspaceId: WORKSPACE_ID,
  path: PATH_STRING,
});

export const ImportWorkspaceFilesPayload = z.object({
  workspaceId: WORKSPACE_ID,
  // OS drag-in: absolute source paths resolved by the PRELOAD
  // (webUtils.getPathForFile) from a drop event. TRUST DELTA vs the dialog
  // flow: these are renderer-supplied — main re-validates every one through
  // the picker-grade import path (importDroppedPaths: regular files and
  // folders, never a link or a registered workspace's .dohc) and the count is
  // capped here.
  droppedPaths: z.array(PATH_STRING).max(DROP_IMPORT_LIMITS.items).optional(),
  // Destination folder for the import, workspace-relative ("" / absent =
  // root — the empty string is legal here, unlike PATH_STRING). Files land
  // where the user aimed: the folder that was dropped on, or the folder
  // whose context menu ran "Import Files…". Renderer-supplied, so main
  // re-validates it end to end (resolveImportDestination: lexical
  // validation, every component a real non-symlink directory, realpath
  // containment) before any copy.
  targetDir: z.string().max(4096).optional(),
  // The import places its files on a canvas, so a file the engine cannot
  // record is skipped before it is copied rather than left unplaceable.
  canvas: z.literal(true).optional(),
});

export const SkippedImportSource = z.object({
  // The path from what the person handed over, such as Trip/photos/key.txt
  // for a file inside a dropped folder.
  path: z.string().min(1).max(IMPORT_SKIPPED_PATH_MAX_CHARS),
  reason: z.enum(IMPORT_SKIP_REASONS),
  // The file's size, for a reason that names a size limit.
  bytes: z.number().int().min(0).optional(),
});
export type SkippedImportSource = z.infer<typeof SkippedImportSource>;

export const ImportWorkspaceFilesResult = z.object({
  imported: z.array(PATH_STRING),
  // Sources that did not land, such as a link or a name that cannot be
  // saved, so the import is never silently smaller than what was handed over.
  skipped: z.number().int().min(0),
  // The first skipped sources and why each did not land, present only when
  // the import skipped any.
  skippedSources: z.array(SkippedImportSource).min(1).max(IMPORT_SKIPS_LISTED).optional(),
  // Some files landed before the import stopped: a copy failed, or the owner
  // lost a trustworthy completion result. This is not an ordinary skip: the
  // Explorer must refresh before the user decides what, if anything, to
  // retry, and importing the same sources again would copy the landed files
  // a second time.
  interrupted: z.literal(true).optional(),
  // Dropped folders that landed, by workspace path, present only when any
  // did. A dropped empty folder lands no file, so the Explorer selects it
  // from here.
  folders: z.array(PATH_STRING).min(1).optional(),
  // An ordinary import stopped at a failed copy: the source file's name, and
  // either the filesystem's error code or a refusal dohc makes itself
  // (`refusal`), with raw text that only goes into copied details.
  stop: z
    .object({
      file: z.string().min(1).max(4096),
      code: z.string().min(1).max(64).optional(),
      detail: z.string().min(1).max(500).optional(),
      refusal: z.enum(["dangling-link", "changed"]).optional(),
    })
    .optional(),
});
export type ImportWorkspaceFilesResult = z.infer<typeof ImportWorkspaceFilesResult>;

export const ReadWorkspaceTextPayload = z.object({
  workspaceId: WORKSPACE_ID,
  relativePath: PATH_STRING,
  expectedVersionId: z.string().min(1).max(200).optional(),
});

// What each file holds, as short tokens a widget compares with the ones it last showed.
export const FileTokensPayload = z.object({
  workspaceId: WORKSPACE_ID,
  paths: z.array(PATH_STRING).max(MAX_FILE_TOKENS),
  // A comparison about to send must still refer to the same two attachments.
  imageObjectIds: z.tuple([OPAQUE_ID, OPAQUE_ID]).optional(),
});
// In the order asked. Null when a file can't be read now, "gone" when there is none.
export const FileTokensResult = z.object({ tokens: z.array(z.string().max(100).nullable()) });

const previewRequest = z.strictObject({ workspaceId: WORKSPACE_ID, requestId: z.uuid() });
export const ReadDocumentPreviewPayload = z.union([
  previewRequest.extend({
    relativePath: PATH_STRING,
    picture: z.strictObject({ expectedObjectId: OPAQUE_ID.optional() }).optional(),
  }),
  previewRequest.extend({ cancel: z.literal(true) }),
]);

export const OpenFileExternallyPayload = z.object({
  workspaceId: WORKSPACE_ID,
  relativePath: PATH_STRING,
});

export const OfficeFileResult = z.object({
  bytes: z
    .instanceof(Uint8Array)
    .refine((bytes) => bytes.byteLength <= MAX_VERSIONED_BINARY_FILE_BYTES, {
      error: (issue) =>
        "Editing allows 10 MiB (10,485,760 bytes). This file uses " +
        (issue.input as Uint8Array).byteLength +
        " bytes.",
    }),
  versionId: OPAQUE_ID,
});

export const SaveOfficeCopyPayload = OpenFileExternallyPayload.extend(OfficeFileResult.shape);

// What Open externally gives for a file: the file itself, or a read-only copy.
export const ReadExternalOpenResult = z.object({ readOnlyCopy: z.boolean() });

export const WriteWorkspaceTextPayload = z.object({
  workspaceId: WORKSPACE_ID,
  relativePath: PATH_STRING,
  // Require History to check Main at write time, even if another version has identical bytes.
  localMainOnly: z.literal(true).optional(),
  // The version the text was made in. A save refuses once another one is open.
  expectedVersionId: z.string().min(1).max(200).optional(),
  // Editor saves are bounded like reads; the handler re-checks UTF-8 bytes.
  text: WORKSPACE_EDITOR_TEXT,
  // SHA-256 of the exact bytes returned by the last complete read. Main uses
  // it for optimistic conflict detection immediately before replacement.
  expectedContentHash: WORKSPACE_TEXT_CONTENT_HASH,
});
export type WriteWorkspaceTextPayload = z.infer<typeof WriteWorkspaceTextPayload>;

// Image bytes pasted/dropped into the editor cross IPC as a raw Uint8Array
// (structured clone). z.custom (not z.instanceof) keeps the inferred type a
// plain `Uint8Array` and enforces the same 20MB bound the main-process writer
// re-checks. Bounded like the text write path so a huge paste can't stream
// unbounded bytes through IPC.
const WORKSPACE_ASSET_BYTES = z.custom<Uint8Array>(
  (value) =>
    value instanceof Uint8Array &&
    value.byteLength > 0 &&
    value.byteLength <= WRITE_ASSET_MAX_BYTES,
  "Asset bytes are not a Uint8Array within the 20MB write bound.",
);

// `copyOf` names an image already in the workspace. The renderer can show
// one but can't read its bytes, so main makes the copy.
const ASSET_TARGET = z.object({ workspaceId: WORKSPACE_ID, relativePath: PATH_STRING });
export const WriteWorkspaceAssetPayload = z.union([
  ASSET_TARGET.extend({ bytes: WORKSPACE_ASSET_BYTES }),
  ASSET_TARGET.extend({ copyOf: PATH_STRING }),
]);
export type WriteWorkspaceAssetPayload = z.infer<typeof WriteWorkspaceAssetPayload>;

// The `/image` slash command's file picker. A renderer <input type="file">
// cannot be opened at a chosen starting directory (browser security), so the
// picker is a MAIN-process dialog that opens at the workspace ROOT — where a
// user's images actually live. Main reads the chosen files itself (it already
// has fs access), so the whole pick is one round trip: the renderer gets the
// bytes it needs for the existing write+insert path, never learns an absolute
// path, and needs no second read IPC.
export const PickImageFilesPayload = WorkspaceIdPayload;

// One picked image: its original basename (never a path — the renderer only
// slugifies it into an asset filename), the media type main resolved from the
// extension, and the bytes under the same 20MB bound the asset write enforces.
// Oversize picks are dropped in main exactly as paste drops them in the
// renderer, so this array only ever carries files that are writable.
const PICKED_IMAGE_NAME = z
  .string()
  .min(1)
  .max(255)
  .refine((value) => !/[/\\\0]/.test(value), {
    message: "picked image name must be a basename, not a path",
  });

export const PickedImageFile = z.object({
  name: PICKED_IMAGE_NAME,
  mediaType: z.string().min(1).max(120),
  bytes: WORKSPACE_ASSET_BYTES,
});

// A single `/image` invocation is a handful of images, not a photo library:
// bounded so one pick can't stream hundreds of megabytes through IPC.
export const MAX_PICKED_IMAGES = 20;

export const PickImageFilesResult = z.object({
  // Empty = the user cancelled, or every pick was refused as oversize.
  files: z.array(PickedImageFile).max(MAX_PICKED_IMAGES),
  warning: z.string().optional(),
});
export type PickImageFilesResult = z.infer<typeof PickImageFilesResult>;

export const ReadWorkspaceTextResult = z.discriminatedUnion("truncated", [
  z.object({
    text: z.string(),
    truncated: z.literal(false),
    contentHash: WORKSPACE_TEXT_CONTENT_HASH,
    // The bytes aren't UTF-8, so the text has lost characters and can't be saved.
    notUtf8: z.literal(true).optional(),
  }),
  // Capped: text views are for human-scale files; very large files fall back
  // to a download affordance rather than streaming megabytes through IPC.
  z.object({
    text: z.string(),
    truncated: z.literal(true),
    contentHash: z.null(),
  }),
]);
export type ReadWorkspaceTextResult = z.infer<typeof ReadWorkspaceTextResult>;

export const WriteWorkspaceTextResult = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("written"),
    contentHash: WORKSPACE_TEXT_CONTENT_HASH,
  }),
  z.object({
    status: z.literal("conflict"),
    currentContentHash: WORKSPACE_TEXT_CONTENT_HASH.nullable(),
    // History saved the text before the file changed.
    keptInHistory: z.literal(true).optional(),
  }),
  // Another version is open now, so nothing was written.
  z.object({ status: z.literal("version-changed") }),
]);
export type WriteWorkspaceTextResult = z.infer<typeof WriteWorkspaceTextResult>;

export const ListWorkspaceHeadingsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  path: PATH_STRING,
});
export type ListWorkspaceHeadingsPayload = z.infer<typeof ListWorkspaceHeadingsPayload>;

export const WorkspaceHeadingRecord = z.object({
  text: z.string().min(1).max(300),
  level: z.number().int().min(1).max(6),
  anchor: z.string().min(1).max(400),
  occurrence: z.number().int().nonnegative(),
  line: z.number().int().positive(),
});
export type WorkspaceHeadingRecord = z.infer<typeof WorkspaceHeadingRecord>;

export const ListWorkspaceHeadingsResult = z.object({
  headings: z.array(WorkspaceHeadingRecord).max(2000),
});
export type ListWorkspaceHeadingsResult = z.infer<typeof ListWorkspaceHeadingsResult>;
