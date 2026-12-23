import { HistoryOperationId } from "@dohc/workspace-contracts/history-operation";
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from "@modelcontextprotocol/sdk/shared/stdio.js";
import {
  WorkspaceSyncPause,
  workspaceSyncPauseStatus,
} from "@dohc/workspace-contracts/workspace-sync";
import { ShareCopyInput } from "@dohc/workspace-contracts/share-copy";
import {
  ShareLinkAgentDisconnectInput,
  ShareLinkAgentsInput,
} from "@dohc/workspace-contracts/share-link-agents";
import {
  ShareCanvasInput,
  ShareGrantInput,
  ShareLevelInput,
} from "@dohc/workspace-contracts/canvas-share";
import type { CapabilityId } from "@dohc/workspace-contracts/capabilities";
import { byName, distinct, mapNamed } from "@dohc/workspace-contracts/operation-declaration";
import {
  normalizeShareLabel,
  shareSubjectFallback,
  shareSenderLabel,
} from "@dohc/security-contract/share-labels";
import { sha256Hex } from "@dohc/workspace-core/hash";
import { appTitleFromRoot, planNewApp } from "@dohc/workspace-core/app-source";
import { isRecord } from "@dohc/workspace-core/records";
import {
  appPublishVersionError,
  fileVersionError,
  fileVersionReason,
} from "@dohc/workspace-contracts/file-version";
// Pure MCP tool implementations. Each operates on a workspace ROOT dir and a
// state HOME (the desktop registry/state location). Every workspace-relative
// write path is validated through validateUserMaterializePath (reads through
// validateUserReadPath) before it touches the filesystem — traversal (../,
// percent-encoded, the reserved .dohc dir) is rejected here, the #1 security
// requirement, and disk-write mutations also refuse names that cannot be
// materialized on this host. Writes are scoped to the root and never
// auto-apply a boundary crossing.

import {
  databaseSyncStrategy,
  DOHC_METADATA_GUARD,
  frameworkConfigName,
  hasIgnoredSegment,
  hasWebDependency,
  hasWebScript,
  isDatabaseSidecar,
  mediaTypeForPath,
  notARealFolderRefusal,
  outsideWorkspaceRefusal,
  packageManagerFromFiles,
  validateUserMaterializePath,
  validateUserReadPath,
  type DohcPathGuard,
  type DohcSiteConfig,
  type PackageJson,
  type SiteConfidence,
  type SiteDiagnostic,
  type SiteKind,
  type SiteScripts,
  type WorkspaceSite,
  isSharedWithMePath,
  safeRelativeConfigPath,
} from "@dohc/workspace-core";
import { BINARY_SKIP, startFileScan, textSearch, type FileScan, type TextMatch } from "./fileScan";
import { sendCliRequest } from "@dohc/cli/client";
import { DohcCliError } from "@dohc/cli/errors";
import { OwnerAppPublicationRequest, PERSONAL_APP_ACTIONS } from "@dohc/cli/app-publication";
import { MEMBERS_CAPABILITIES, AgentMembersRequest } from "@dohc/cli/members";
import {
  DATASET_ADMIN_ACTIONS,
  DATASET_CAPABILITIES,
  DatasetAdminRequest,
  ReceivedListRequest,
  DatasetRequest,
} from "@dohc/cli/dataset";
import { BROWSER_CAPABILITIES, BrowserRequest } from "@dohc/cli/browser";
import {
  CLI_PROTOCOL_VERSION,
  APP_PUBLICATION_CAPABILITIES,
  DECLARED_VERBS,
  DECLARED_WRITES,
  type DeclaredWrite,
  collectionCreateFieldsSchema,
  collectionQueryCursorSchema,
  collectionQueryFilterSchema,
  collectionSetFieldsFieldsSchema,
  MAX_REPORTED_AGENT_CHARS,
  parseCliResult,
  reportedAgentPartSchema,
  type CliReportedAgent,
  type CliWorkReport,
  type CliRequestWithoutToken,
  type CliResultByVerb,
  type CliStreamPosition,
  type CliVerb,
  type DeclaredOperation,
  type VersionResolution,
} from "@dohc/cli/protocol";
import type { z } from "zod";
import {
  SECRET_READ_DENIED_REASON,
  classifyEngineFilePathForRead,
} from "@dohc/security-contract/engine-path-floor";
import { type CanvasUpdateInput, isCanvasFolder } from "@dohc/workspace-contracts/canvas";
import type { ShareAccess } from "@dohc/security-contract/share-selector";
import { liveDocumentKindForPath } from "@dohc/workspace-contracts/live-documents";
// The resolved-path rule lives in one place for every surface that decides
// authority from a path. This surface owns only its wording.
import {
  errnoCode,
  realRelativeInRoot,
  resolvedAreaRefusal,
  type RealTarget,
} from "@dohc/workspace-core/realPath";
import { createHash, randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { createRequire } from "node:module";
import { lstat, mkdir, open, readFile, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, posix, relative, sep } from "node:path";

type DeclaredTool = DeclaredOperation["mcp"]["tool"];
export const DECLARED_TOOLS = byName(
  Object.values<DeclaredOperation>(DECLARED_VERBS),
  (operation) => operation.mcp.tool,
);

// The tool of each declared write that MCP offers.
type ToolWrite = Extract<DeclaredWrite, { readonly mcp: { readonly tool: string } }>;
type DeclaredWriteTool = ToolWrite["mcp"]["tool"];
type ToolWriteOf<Tool extends DeclaredWriteTool> = Extract<
  ToolWrite,
  { readonly mcp: { readonly tool: Tool } }
>;
// A tool that takes its own input, not the socket's.
type OwnInputTool = {
  [Tool in DeclaredWriteTool]: ToolWriteOf<Tool>["mcp"] extends { readonly input: z.ZodType }
    ? Tool
    : never;
}[DeclaredWriteTool];
export const DECLARED_WRITE_TOOLS = byName(
  Object.values<DeclaredWrite>(DECLARED_WRITES).filter(
    (write): write is ToolWrite => !("none" in write.mcp),
  ),
  (write) => write.mcp.tool,
);

// Declared tools take their capability from the declaration. A new read or write is
// declared in packages/workspace-contracts/src/*Declarations.ts, not listed below.
export const MCP_TOOL_CAPABILITIES = distinct(
  distinct(
    mapNamed(DECLARED_TOOLS, (operation) => [operation.capabilityId] as const),
    mapNamed(DECLARED_WRITE_TOOLS, (write) => [write.capabilityId] as const),
  ),
  {
    dohc_read_share_copy: ["share.copy.read"],
    dohc_list_link_agents: ["share.link.agents.list"],
    dohc_disconnect_link_agent: ["share.link.agent.disconnect"],
    dohc_share_canvas: ["share.canvas.create"],
    dohc_set_share_level: ["share.grant.access.set"],
    dohc_end_share: ["share.grant.revoke"],
    dohc_list_automations: ["automation.list"],
    dohc_switch_automation: ["automation.switch"],
    dohc_dataset: Object.values(DATASET_CAPABILITIES),
    dohc_collection_access: [...DATASET_ADMIN_ACTIONS].map(
      (action) => DATASET_CAPABILITIES[action as keyof typeof DATASET_CAPABILITIES],
    ),
    dohc_publish_app: Object.values(APP_PUBLICATION_CAPABILITIES),
    dohc_members: Object.values(MEMBERS_CAPABILITIES).filter(
      (id) => id !== MEMBERS_CAPABILITIES.leave,
    ),
    dohc_list_workspaces: ["workspace.list"],
    dohc_workspace_status: ["workspace.status"],
    dohc_stop_workspace_sync: ["workspace.sync.stop"],
    dohc_list_changes: ["history.list"],
    dohc_list_kept_copies: ["file.kept.list"],
    dohc_list_notices: ["notice.list"],
    dohc_save_kept_copy: ["file.kept.save"],
    dohc_discard_protected_copy: ["file.protected.discard"],
    dohc_save_recovery_copy: ["share.live.document.recovery.save"],
    dohc_retry_kept_edits: ["share.live.document.retry"],
    dohc_stop_again: ["share.live.document.stop"],
    dohc_keep_outside_change: ["capture.outside.keep"],
    dohc_list_live_documents: ["share.live.documents.list"],
    dohc_stop_live_editing: ["share.live.document.stop"],
    dohc_list_retained_copies: ["file.retained.list"],
    dohc_delete_retained_copies: ["file.retained.delete"],
    dohc_place_widget: ["canvas.widget.place"],
    dohc_browser_open: [BROWSER_CAPABILITIES.open],
    dohc_browser_status: [BROWSER_CAPABILITIES.status],
    dohc_browser_navigate: [BROWSER_CAPABILITIES.navigate],
    dohc_browser_snapshot: [BROWSER_CAPABILITIES.snapshot],
    dohc_browser_act: [BROWSER_CAPABILITIES.act],
    dohc_browser_wait: [BROWSER_CAPABILITIES.wait],
    dohc_browser_close: [BROWSER_CAPABILITIES.close],
    dohc_link: ["work.reference.make"],
    dohc_read_change: ["history.read"],
    dohc_list_files: ["file.list"],
    dohc_read_file: ["file.read"],
    dohc_search_files: ["file.search"],
    dohc_read_document: ["document.read"],
    dohc_read_held_change: ["document.held.read"],
    dohc_held_note_change: ["document.held.change"],
    dohc_edit_document: ["document.edit"],
    dohc_create_document: ["document.create"],
    dohc_write_file: ["file.write"],
    dohc_create_directory: ["folder.create"],
    dohc_read_operation: ["history.operation.read"],
    dohc_undo_operation: ["history.operation.undo"],
    dohc_list_versions: ["version.list"],
    dohc_compare_version: ["version.compare"],
    dohc_list_version_conflicts: ["version.conflicts.list"],
    dohc_create_version: ["version.create"],
    dohc_switch_version: ["version.switch"],
    dohc_merge_version: ["version.merge"],
    dohc_update_version: ["version.update"],
    dohc_archive_version: ["version.archive"],
    dohc_resolve_version_conflict: ["version.conflict.resolve"],
    dohc_duplicate_file: ["file.duplicate"],
    dohc_move_path: ["file.move"],
    dohc_delete_path: ["file.delete"],
    dohc_detect_apps: ["app.detect"],
    dohc_create_app: ["app.create"],
    dohc_test_app: ["app.test"],
    dohc_import_data: ["data.import"],
    dohc_query_database: ["data.query"],
    dohc_list_file_chats: ["file.chats.list"],
    dohc_wait_for_messages: ["chat.inbox.read"],
    dohc_read_chat: ["chat.read"],
    dohc_list_groups: ["group.list"],
    dohc_create_group: ["group.create"],
    dohc_start_group_chat: ["chat.post"],
    dohc_start_file_chat: ["file.chat.start"],
    dohc_reply_to_chat: ["chat.reply"],
    dohc_react_to_chat: ["chat.react"],
    dohc_query_collection: ["collection.query"],
    dohc_read_record: ["collection.record.read"],
    dohc_set_record_fields: ["collection.record.edit"],
    dohc_create_record: ["collection.record.create"],
    dohc_list_automation_runs: ["automation.runs.list"],
    dohc_read_automation_run: ["automation.run.read"],
    dohc_retry_automation_run: ["automation.run.retry"],
    dohc_press_button: ["automation.button.press"],
    dohc_inspect_buttons: ["automation.buttons.inspect"],
  } as const,
) satisfies Record<string, readonly CapabilityId[]>;

export type McpToolName = keyof typeof MCP_TOOL_CAPABILITIES;

export interface ToolContext {
  // An Ask runs in an empty folder. Only the desktop resolves the canvas's workspace.
  privateAsk?: string;
  // Workspace root the server is scoped to (the --workspace arg). All file
  // paths resolve under here and may never escape it.
  root: string;
  // Desktop state/home dir (the --home arg): holds dohc-workspaces.json.
  home: string;
  // The share level this server was launched for, from the
  // --share-access flag. Absent means a local workspace at the Owner level.
  // The capability table decides the levels at which each tool registers.
  shareAccess?: ShareAccess;
  // The only tools to offer, from repeated --tool flags, within the share
  // level's. Absent offers all of the level's tools. The self-test of a dohc
  // agent run offers only the reply tool.
  tools?: ReadonlySet<McpToolName>;
  // The local agent run this server works for, from DOHC_RUN_ID. A chat
  // write that names no run names this one.
  runId?: string;
  // The agent you run that this server speaks for, from --agent-id. Every
  // request names it, and the desktop refuses an id its settings don't list.
  agentId?: string;
  // Injectable CLI transport for tests. Production uses sendCliRequest with
  // the explicit desktop state dir supplied by --home.
  request?: (
    request: CliRequestWithoutToken,
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>;
}

const DEFAULT_READ_MAX_BYTES = 1024 * 1024;
const HARD_READ_MAX_BYTES = 10 * 1024 * 1024;
// Leave 64 KiB for a 4,096-character path and the rest of the envelope, plus
// one pipe chunk. The SDK checks its buffer before splitting complete lines.
const FILE_CONTENT_BUDGET = STDIO_DEFAULT_MAX_BUFFER_SIZE - 128 * 1024;
const DEFAULT_SEARCH_MAX_RESULTS = 100;
const HARD_SEARCH_MAX_RESULTS = 1000;
const DEFAULT_SEARCH_MAX_FILE_BYTES = 2 * 1024 * 1024;
// Files a search has open or waiting to be scanned. This times maxFileBytes
// bounds the file contents it holds.
const SEARCH_READ_AHEAD = 16;
// A search that reads this many files starts threads to read the rest.
const SEARCH_READ_ALONE = 256;
// A file is read this far first. A photo, video or archive shows a zero byte by
// then, and the rest of it stays unread.
const SEARCH_PROBE_BYTES = 8 * 1024;
const SEARCH_MAX_SKIPPED = 100;

async function isWithinRealRoot(root: string, absolute: string): Promise<boolean> {
  return (await realRelativeInRoot(root, absolute)).ok;
}

// A tool's path arg, resolved to an absolute path inside the root, or a reason
// it was refused. Centralizes both guards so no tool can forget them: lexical
// validation (traversal/encoding/reserved) then realpath containment (symlink
// escape). Async because the symlink check touches the filesystem.
// `normalized` is the path as spelled (what the agent asked for, what tool
// results and change records report). `realRelative` is where it actually
// lands, root-relative, after symlinks — the only safe input to a guard that
// decides authority from a path.
async function safeResolve(
  ctx: ToolContext,
  relativePath: string,
  access: "read" | "write" | "entry" = "write",
): Promise<
  | { ok: true; absolute: string; normalized: string; realRelative: string }
  | { ok: false; reason: string }
> {
  // "write" (the default — fail closed) refuses the reserved shared-with-me
  // projection; "read" allows it (share mounts exist to be read by agents)
  // while keeping traversal/encoding/ignored-segment guards identical.
  // "entry" is "write" for every rule, and additionally says the caller renames
  // the entry itself rather than following it — see realRelativeInRoot.
  const validated =
    access === "read"
      ? validateUserReadPath(relativePath, { platform: process.platform })
      : validateUserMaterializePath(relativePath, { platform: process.platform });
  if (!validated.ok) {
    return { ok: false, reason: `path rejected (${validated.reason}): ${relativePath}` };
  }
  const absolute = join(ctx.root, validated.normalized);
  const target = await realRelativeInRoot(ctx.root, absolute, access === "entry");
  if (!target.ok) {
    return { ok: false, reason: unresolvedPathRefusal(target, relativePath) };
  }
  const realRelative = target.relative;
  // The check above judged the path as SPELLED. An in-workspace symlink can
  // spell a reserved area under any other name, so the same reservation
  // is decided again on where the path really lands. Enumerating spellings is
  // the losing side of this; the resolved path ends the game.
  const refused = resolvedAreaRefusal(realRelative, access);
  if (refused) {
    return {
      ok: false,
      reason:
        `path rejected (symlink resolves into ${refused.article} ${refused.kind} area): ` +
        `${relativePath} resolves to ${realRelative}. ${refused.explain}`,
    };
  }
  return { ok: true, absolute, normalized: validated.normalized, realRelative };
}

// A path the resolver could not place. Each cause gets its own next step: a
// missing target can be created, a cycle cannot, a filesystem error is about
// the path's permissions rather than its spelling, and an unreadable workspace
// root is not about this path at all. One message for all of them would send an
// agent to fix the wrong thing.
function unresolvedPathRefusal(
  target: Extract<RealTarget, { ok: false }>,
  relativePath: string,
): string {
  switch (target.reason) {
    case "escapes-workspace":
      return `path rejected (symlink escapes workspace): ${relativePath}`;
    case "unreadable-root":
      return (
        `path rejected (dohc could not resolve the workspace root: ${target.code}): ` +
        `${relativePath}. The workspace folder failed, not this path. Check that ` +
        `the workspace folder is present and readable.`
      );
    case "dangling-symlink":
      return (
        `path rejected (a symlink on this path has no target): ${relativePath}. ` +
        `dohc cannot tell where the path leads. Create the target first, or use ` +
        `a path with no symlink.`
      );
    case "unresolvable-symlink":
      return (
        `path rejected (a symlink on this path cannot be resolved: ${target.code}): ` +
        `${relativePath}. dohc cannot tell where the path leads. Use a path with ` +
        `no symlink.`
      );
    case "unreadable-path":
      return (
        `path rejected (dohc could not check where this path leads: ${target.code}): ` +
        `${relativePath}. Fix the error on this path, or use another path.`
      );
  }
}

// A raw write cannot update a live document's state, so each kind names the
// way that can.
function liveDocumentWriteRefusal(resolved: {
  normalized: string;
  realRelative: string;
}): string | null {
  const kinds = [
    liveDocumentKindForPath(resolved.normalized),
    liveDocumentKindForPath(resolved.realRelative),
  ];
  if (kinds.includes("scene")) {
    return "This file is a live document. Create it with dohc_create_drawing, read it with dohc_read_drawing, and change it with dohc_edit_drawing; a raw file write cannot update its document state.";
  }
  if (kinds.includes("richdoc")) {
    return "This file is a live document. Create it with dohc_create_document, read it with dohc_read_document, and change it with dohc_edit_document; a raw file write cannot update its document state.";
  }
  return null;
}

const FILE_DIGEST_CACHE_MAX_ENTRIES = 256;
// Require timestamps to be older than coarse filesystem ticks (HFS+ 1 s, FAT 2 s,
// NTFS 15.6 ms, ext4 4 ms) before caching a whole-file digest.
const FILE_DIGEST_RACY_WINDOW_NS = 2_000_000_000n;
const MAX_CONSISTENT_READ_ATTEMPTS = 3;
const FILE_HASH_CHUNK_BYTES = 256 * 1024;
const LIST_STAT_CONCURRENCY = 16;

interface FileStatIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

interface CachedFileDigest extends FileStatIdentity {
  readonly sha256: string;
}

const fileDigestCache = new Map<string, CachedFileDigest>();

function rememberFileDigest(key: string, entry: CachedFileDigest): void {
  fileDigestCache.delete(key);
  fileDigestCache.set(key, entry);
  while (fileDigestCache.size > FILE_DIGEST_CACHE_MAX_ENTRIES) {
    const oldest = fileDigestCache.keys().next().value;
    if (oldest === undefined) break;
    fileDigestCache.delete(oldest);
  }
}

function statsMatch(a: FileStatIdentity, b: FileStatIdentity): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

function isStatSafeToCache(info: FileStatIdentity, readStartedNs: bigint): boolean {
  return (
    readStartedNs >= info.mtimeNs + FILE_DIGEST_RACY_WINDOW_NS &&
    readStartedNs >= info.ctimeNs + FILE_DIGEST_RACY_WINDOW_NS
  );
}

async function readExactRange(
  file: Awaited<ReturnType<typeof open>>,
  target: Buffer,
  offset: number,
): Promise<boolean> {
  let filled = 0;
  while (filled < target.length) {
    const { bytesRead } = await file.read(target, filled, target.length - filled, offset + filled);
    if (bytesRead === 0) return false;
    filled += bytesRead;
  }
  return true;
}

async function readFileWindowWithDigest(
  absolute: string,
  offsetBytes: number,
  maxBytes: number,
): Promise<{
  bytes: number;
  window: Buffer;
  sha256: string;
  offsetBytes: number;
}> {
  const file = await open(absolute, "r");
  try {
    for (let attempt = 0; attempt < MAX_CONSISTENT_READ_ATTEMPTS; attempt += 1) {
      const readStartedNs = BigInt(Date.now()) * 1_000_000n;
      const info = await file.stat({ bigint: true });
      const size = Number(info.size);
      const offset = Math.min(size, offsetBytes);
      const windowLength = Math.min(maxBytes, size - offset);
      const window = Buffer.alloc(windowLength);
      const cacheable = isStatSafeToCache(info, readStartedNs);

      // Full-file reads already read every byte into `window`, so hash `window`
      // directly without consulting or polluting the paged digest cache.
      if (offset === 0 && windowLength === size) {
        const readAll = await readExactRange(file, window, 0);
        if (!readAll) {
          fileDigestCache.delete(absolute);
          continue;
        }
        const after = await file.stat({ bigint: true });
        if (!statsMatch(info, after)) {
          fileDigestCache.delete(absolute);
          continue;
        }
        const sha256 = createHash("sha256").update(window).digest("hex");
        return { bytes: size, window, sha256, offsetBytes: 0 };
      }

      // Paged reads reuse a cached full-file digest only when the open fd's
      // (dev, ino, size, mtimeNs, ctimeNs) is outside the racy-stat window and
      // matches both before and after reading the requested window.
      const cached = cacheable ? fileDigestCache.get(absolute) : undefined;
      if (cached && statsMatch(cached, info)) {
        const readWindow = await readExactRange(file, window, offset);
        if (!readWindow) {
          fileDigestCache.delete(absolute);
          continue;
        }
        const after = await file.stat({ bigint: true });
        if (statsMatch(cached, after)) {
          // Touch LRU entry.
          fileDigestCache.delete(absolute);
          fileDigestCache.set(absolute, cached);
          return {
            bytes: size,
            window,
            sha256: cached.sha256,
            offsetBytes: offset,
          };
        }
        fileDigestCache.delete(absolute);
        // Retry from a fresh stat so concurrent growth/shrink re-sizes `window`.
        continue;
      }

      const hash = createHash("sha256");
      const chunk = Buffer.allocUnsafe(Math.min(FILE_HASH_CHUNK_BYTES, Math.max(1, size)));
      let position = 0;
      let truncated = false;
      while (position < size) {
        const length = Math.min(chunk.byteLength, size - position);
        const { bytesRead } = await file.read(chunk, 0, length, position);
        if (bytesRead === 0) {
          truncated = true;
          break;
        }
        hash.update(chunk.subarray(0, bytesRead));
        const start = Math.max(position, offset);
        const end = Math.min(position + bytesRead, offset + window.length);
        if (start < end) chunk.copy(window, start - offset, start - position, end - position);
        position += bytesRead;
      }
      if (truncated) {
        fileDigestCache.delete(absolute);
        continue;
      }

      const after = await file.stat({ bigint: true });
      if (!statsMatch(info, after)) {
        fileDigestCache.delete(absolute);
        continue;
      }

      const sha256 = hash.digest("hex");
      if (cacheable) {
        rememberFileDigest(absolute, {
          dev: info.dev,
          ino: info.ino,
          size: info.size,
          mtimeNs: info.mtimeNs,
          ctimeNs: info.ctimeNs,
          sha256,
        });
      }

      return {
        bytes: size,
        window,
        sha256,
        offsetBytes: offset,
      };
    }

    throw new Error("The file changed while being read. Retry the read.");
  } finally {
    await file.close();
  }
}

// text() includes the content as JSON and as JSON inside a second string.
// A control byte can expand to six bytes in one copy and seven in the other.
function fitFileText(window: Buffer): Buffer {
  if (window.length * 13 <= FILE_CONTENT_BUDGET) return window;
  let remaining = FILE_CONTENT_BUDGET;
  for (let i = 0; i < window.length; i++) {
    const byte = window[i]!;
    if (byte === 34 || byte === 92) remaining -= 6;
    else if (byte >= 32) remaining -= 2;
    else if (byte === 8 || byte === 9 || byte === 10 || byte === 12 || byte === 13) remaining -= 5;
    else remaining -= 13;
    if (remaining < 0) return window.subarray(0, i);
  }
  return window;
}

function decodeFileText(window: Buffer, offsetBytes: number, fileBytes: number): string {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let content: string;
  try {
    content = decoder.decode(window, { stream: offsetBytes + window.length < fileBytes });
  } catch {
    throw new Error(
      `Invalid UTF-8 in the window starting at offsetBytes ${offsetBytes}. ` +
        "If the offset falls inside a character, use the previous nextOffsetBytes or start at 0. " +
        "For raw bytes, use encoding base64.",
    );
  }
  if (window.length > 0 && content.length === 0) {
    const needed = window[0]! >= 0xf0 ? 4 : window[0]! >= 0xe0 ? 3 : 2;
    throw new Error(
      `maxBytes is ${window.length}. The UTF-8 character at offsetBytes ${offsetBytes} needs ${needed} bytes. ` +
        "Increase maxBytes or use encoding base64.",
    );
  }
  return content;
}

function failureReason(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

async function ensureRecordable(ctx: ToolContext) {
  // No legacy durable-writer platform gate — the engine
  // captures the physical write. The metadata-dir safety check still fails
  // closed before visible disk changes (symlinked/escaping .dohc).
  try {
    await safeMetadataDir(ctx);
    return null;
  } catch (error) {
    return { ok: false as const, reason: metadataDirRefusal(error) };
  }
}

const METADATA_CAPACITY_INSTRUCTIONS = new Map<string, string>([
  ["ENOSPC", "The disk holding this workspace is full. Free disk space. Then retry."],
  [
    "EDQUOT",
    "The disk quota for this workspace is used up. Free space, or raise the quota. Then retry.",
  ],
  ["EMFILE", "dohc holds too many open files. Restart dohc. Then retry."],
  ["ENFILE", "This computer holds too many open files. Close other apps. Then retry."],
]);

function metadataDirRefusal(error: unknown): string {
  const code = errnoCode(error);
  if (code === null) return failureReason(error, DOHC_METADATA_GUARD.lead);
  const instruction =
    METADATA_CAPACITY_INSTRUCTIONS.get(code) ??
    `Check that dohc can read and write ${DOHC_METADATA_GUARD.path} in this workspace. Then retry.`;
  return `${DOHC_METADATA_GUARD.lead} Preparing that folder failed (${code}). dohc changed no files. ${instruction}`;
}

// mkdir{recursive} throws a raw errno (EEXIST, or a Windows variant) when
// something that is not a directory squats the path, and every reason here
// reaches the calling agent verbatim. Fall through on PRESENCE, never on an
// errno allowlist: a dangling symlink squat raises ENOENT, which an allowlist
// misses. When something is at the path, the check below names it and the way
// out. When nothing is there, the mkdir itself failed (permissions, I/O) --
// rethrow that.
async function ensureGuardedDir(dir: string, guard: DohcPathGuard, root: string) {
  try {
    await mkdir(dir, { recursive: true });
  } catch (error) {
    if (!(await lstat(dir).catch(() => null))) throw error;
  }
  // Validate after mkdir: mkdir{recursive} silently no-ops on an existing
  // symlink-to-dir, so only the post-mkdir state proves where a write or a
  // rename would land.
  const link = await lstat(dir);
  if (link.isSymbolicLink() || !link.isDirectory()) {
    throw new Error(notARealFolderRefusal(guard, link));
  }
  if (!(await isWithinRealRoot(root, dir))) {
    throw new Error(outsideWorkspaceRefusal(guard));
  }
}

async function safeMetadataDir(ctx: ToolContext): Promise<string> {
  const dir = join(ctx.root, ".dohc");
  await ensureGuardedDir(dir, DOHC_METADATA_GUARD, ctx.root);
  return dir;
}

const requireFromHere = createRequire(import.meta.url);
interface SqliteStatement {
  all(...params: unknown[]): Array<Record<string, unknown>>;
}
interface SqliteDb {
  prepare(sql: string): SqliteStatement;
  close(): void;
}
interface SqliteModule {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => SqliteDb;
}
function nodeSqlite(): SqliteModule {
  return requireFromHere("node:sqlite") as SqliteModule;
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return null;
  }
}

type WorkspaceFileKind = "file" | "directory";
type WorkspaceSearchMode = "content" | "path" | "both";
type WorkspaceSearchMatch =
  | {
      type: "content";
      path: string;
      mediaType: string;
      line: number;
      column: number;
      preview: string;
    }
  | {
      type: "path";
      path: string;
      mediaType?: string;
      preview: string;
    };

async function canvasFileScope(ctx: ToolContext) {
  const entry = await enclosingWorkspaceEntry(ctx);
  const view = entry?.shareView;
  const selector = view?.grantedSelector;
  const unavailable = { ok: false as const, reason: "Reopen this shared canvas in dohc." };
  if (!view) return ctx.shareAccess ? unavailable : null;
  if (!isRecord(selector) || !Array.isArray(selector.paths)) return unavailable;
  if (selector.paths.length !== 1 || !isCanvasFolder(selector.paths[0])) return null;
  if (typeof view.shareId !== "string" || relative(entry.rootPath, ctx.root) !== "")
    return unavailable;
  const answer = await requestCli(ctx, "fileList", { shareId: view.shareId });
  if ("ok" in answer) return answer;
  const paths = new Set(answer.paths);
  const folders = new Set([""]);
  for (const path of paths)
    for (let end = path.indexOf("/"); end > 0; end = path.indexOf("/", end + 1))
      folders.add(path.slice(0, end));
  return { ok: true as const, paths, folders };
}

async function fileReadRoot(ctx: ToolContext, path?: string, fileOnly = false) {
  const scope = await canvasFileScope(ctx);
  if (scope && !scope.ok) return scope;
  const root =
    path !== undefined && (fileOnly || path.trim().length > 0)
      ? await safeResolve(ctx, path, "read")
      : { ok: true as const, absolute: ctx.root, normalized: "", realRelative: "" };
  if (!root.ok) return root;
  if (scope) {
    const dir = !fileOnly && (await lstat(root.absolute).catch(() => null))?.isDirectory();
    if (
      root.realRelative !== root.normalized ||
      !(dir ? scope.folders : scope.paths).has(root.normalized)
    )
      return { ok: false as const, reason: "This path isn't part of the shared canvas." };
  }
  return { ...root, scope };
}

export async function listWorkspaceFiles(
  ctx: ToolContext,
  args: { path?: string; recursive?: boolean } = {},
): Promise<
  | {
      ok: true;
      root: string;
      entries: Array<{ path: string; kind: WorkspaceFileKind; bytes?: number; mediaType?: string }>;
    }
  | { ok: false; reason: string }
> {
  const root = await fileReadRoot(ctx, args.path);
  if (!root.ok) return root;
  const { scope } = root;

  const entries: Array<{
    path: string;
    kind: WorkspaceFileKind;
    bytes?: number;
    mediaType?: string;
  }> = [];
  const recursive = args.recursive ?? true;

  const filesToStat: Array<{ rel: string; child: string }> = [];

  async function walkTree(startAbsolute: string, startPrefix: string): Promise<void> {
    const dirQueue: Array<{ absolute: string; prefix: string }> = [
      { absolute: startAbsolute, prefix: startPrefix },
    ];
    let dirCursor = 0;
    let activeDirs = 0;
    let resolveWalk!: () => void;
    const walkDone = new Promise<void>((resolve) => {
      resolveWalk = resolve;
    });

    const pumpDirs = (): void => {
      while (activeDirs < LIST_STAT_CONCURRENCY && dirCursor < dirQueue.length) {
        const next = dirQueue[dirCursor++]!;
        activeDirs += 1;
        void (async () => {
          try {
            let dirents;
            try {
              dirents = await readdir(next.absolute, { withFileTypes: true });
            } catch {
              return;
            }
            for (const dirent of dirents) {
              const rel = next.prefix ? `${next.prefix}/${dirent.name}` : dirent.name;
              if (hasIgnoredSegment(rel) || dirent.isSymbolicLink()) continue;
              if (scope && !(dirent.isDirectory() ? scope.folders : scope.paths).has(rel)) continue;
              const child = join(next.absolute, dirent.name);
              if (dirent.isDirectory()) {
                entries.push({ path: rel, kind: "directory" });
                if (recursive) dirQueue.push({ absolute: child, prefix: rel });
              } else if (dirent.isFile()) {
                filesToStat.push({ rel, child });
              }
            }
          } finally {
            activeDirs -= 1;
            pumpDirs();
            if (activeDirs === 0 && dirCursor >= dirQueue.length) {
              resolveWalk();
            }
          }
        })();
      }
    };

    pumpDirs();
    await walkDone;
  }

  const info = await lstat(root.absolute).catch(() => null);
  if (!info) return { ok: false as const, reason: `path not found: ${args.path ?? "."}` };
  if (info.isDirectory()) {
    await walkTree(root.absolute, root.normalized);
    if (filesToStat.length > 0) {
      let nextFile = 0;
      const workers = Math.min(LIST_STAT_CONCURRENCY, filesToStat.length);
      await Promise.all(
        Array.from({ length: workers }, async () => {
          while (nextFile < filesToStat.length) {
            const item = filesToStat[nextFile++]!;
            const fileInfo = await stat(item.child);
            entries.push({
              path: item.rel,
              kind: "file",
              bytes: fileInfo.size,
              mediaType: mediaTypeForPath(item.rel) ?? "application/octet-stream",
            });
          }
        }),
      );
    }
  } else if (info.isFile()) {
    const file = await stat(root.absolute);
    entries.push({
      path: root.normalized,
      kind: "file",
      bytes: file.size,
      mediaType: mediaTypeForPath(root.normalized) ?? "application/octet-stream",
    });
  } else {
    return { ok: false as const, reason: `not a file or directory: ${args.path ?? "."}` };
  }

  entries.sort((a, b) => a.path.localeCompare(b.path));
  return { ok: true as const, root: root.normalized, entries };
}

// Secret-backed files: dohc-controlled agent surfaces never share secret file
// contents. The floor is the same classifyEngineFilePath rule the engine
// enforces everywhere, and policy files can never unmark it.
function isSecretWorkspacePath(normalizedPath: string): boolean {
  // Read-aware: a mounted `shared-with-me/alex/.env` classifies as the mount
  // sees it (secret), where the write-side classifier would say "ignored"
  // and wave it through the floor.
  return classifyEngineFilePathForRead(normalizedPath, process.platform).kind === "secret";
}

// The secret floor decided on both spellings of a resolved path. The name the
// agent asked for is not the name the bytes come from: `notes.md -> .env`
// passes a check on the request and reads the secret anyway, and every tool
// that opens a file follows the link. Neither spelling may classify as secret.
function isSecretResolvedPath(resolved: { normalized: string; realRelative: string }): boolean {
  return isSecretWorkspacePath(resolved.normalized) || isSecretWorkspacePath(resolved.realRelative);
}

// A note's raw read asks the app which notes wait for the server, but never
// waits on a busy, starting or hung app: past this deadline the read returns
// with no warning, as when the app is not running.
const PENDING_SHARE_ASK_MS = 50;
export const PENDING_SHARE_READ_WARNING =
  "This shared note has edits that wait for the server, so its file holds older text. " +
  "dohc_read_document returns the note's current text.";
function askPendingShare(ctx: ToolContext): Promise<readonly string[]> {
  const signal = AbortSignal.timeout(PENDING_SHARE_ASK_MS);
  const deadline = new Promise<readonly string[]>((resolve) =>
    signal.addEventListener("abort", () => resolve([]), { once: true }),
  );
  return Promise.race([
    requestCli(ctx, "liveKeptEdits", {}, signal).then((kept) => (kept.ok ? kept.pendingShare : [])),
    deadline,
  ]);
}

export async function readWorkspaceFile(
  ctx: ToolContext,
  args: {
    path: string;
    encoding?: "utf8" | "base64";
    maxBytes?: number;
    offsetBytes?: number;
  },
) {
  const resolved = await fileReadRoot(ctx, args.path, true);
  if (!resolved.ok) return resolved;
  if (isSecretResolvedPath(resolved)) {
    return { ok: false as const, reason: SECRET_READ_DENIED_REASON };
  }
  // Only a note can wait for the server, so only a note's read asks the app,
  // which answers from what it already knows. No answer adds no warning.
  const kept =
    ctx.shareAccess === undefined && liveDocumentKindForPath(resolved.normalized) === "richdoc"
      ? askPendingShare(ctx)
      : null;
  try {
    const encoding = args.encoding ?? "utf8";
    // Each three source bytes produce two copies of a base64 quartet.
    const maxBytes = Math.min(
      encoding === "base64"
        ? Math.floor(FILE_CONTENT_BUDGET / 8) * 3
        : Math.floor(FILE_CONTENT_BUDGET / 2),
      Math.max(1, Math.floor(args.maxBytes ?? DEFAULT_READ_MAX_BYTES)),
    );
    const read = await readFileWindowWithDigest(
      resolved.absolute,
      Math.max(0, Math.floor(args.offsetBytes ?? 0)),
      maxBytes,
    );
    const content =
      encoding === "base64"
        ? read.window.toString("base64")
        : decodeFileText(fitFileText(read.window), read.offsetBytes, read.bytes);
    const consumed = encoding === "base64" ? read.window.length : Buffer.byteLength(content);
    const end = read.offsetBytes + consumed;
    return {
      ok: true as const,
      path: resolved.normalized,
      mediaType: mediaTypeForPath(resolved.normalized) ?? "application/octet-stream",
      encoding,
      bytes: read.bytes,
      offsetBytes: read.offsetBytes,
      nextOffsetBytes: end < read.bytes ? end : null,
      sha256: read.sha256,
      truncated: end < read.bytes,
      content,
      ...((await kept)?.some(
        (path) => path === resolved.normalized || path === resolved.realRelative,
      )
        ? { warning: PENDING_SHARE_READ_WARNING }
        : {}),
    };
  } catch (error) {
    return {
      ok: false as const,
      reason: failureReason(error, `failed to read: ${args.path}`),
    };
  }
}

function isBinaryType(path: string): boolean {
  const mediaType = mediaTypeForPath(path) ?? "";
  return (
    mediaType.startsWith("image/") ||
    mediaType.startsWith("audio/") ||
    mediaType.startsWith("video/") ||
    mediaType === "application/pdf" ||
    mediaType === "application/vnd.sqlite3" ||
    isDatabaseSidecar(path)
  );
}

// A text file's contents, or null for a binary one. Reads no further than
// `size`, even if the file has grown since.
async function readSearchText(absolute: string, size: number): Promise<Buffer | null> {
  const file = await open(absolute, "r");
  try {
    let bytes = Buffer.allocUnsafe(Math.min(size, SEARCH_PROBE_BYTES));
    let filled = 0;
    while (filled < size) {
      if (filled === bytes.length) {
        const whole = Buffer.allocUnsafe(size);
        bytes.copy(whole);
        bytes = whole;
      }
      const { bytesRead } = await file.read(bytes, filled, bytes.length - filled);
      if (bytesRead === 0) break;
      if (bytes.subarray(filled, filled + bytesRead).includes(0)) return null;
      filled += bytesRead;
    }
    return bytes.subarray(0, filled);
  } finally {
    await file.close();
  }
}

function pathMatchesQuery(
  path: string,
  query: string,
  caseSensitive: boolean,
  regex: RegExp | null,
): boolean {
  if (regex) {
    regex.lastIndex = 0;
    return regex.test(path);
  }
  return caseSensitive ? path.includes(query) : path.toLowerCase().includes(query.toLowerCase());
}

// What a search found at one path, before it looks for the query.
interface SearchEntry {
  readonly path: string;
  // A file whose name may match. False for a folder and a protected file.
  readonly named: boolean;
  readonly bytes?: Buffer;
  readonly matches?: readonly TextMatch[];
  readonly skip?: string;
}

// A file the search may read and hasn't yet.
interface UnreadFile {
  readonly path: string;
  readonly absolute: string;
}

export async function searchWorkspaceFiles(
  ctx: ToolContext,
  args: {
    query: string;
    path?: string;
    mode?: WorkspaceSearchMode;
    caseSensitive?: boolean;
    regex?: boolean;
    maxResults?: number;
    maxFileBytes?: number;
  },
): Promise<
  | {
      ok: true;
      query: string;
      root: string;
      mode: WorkspaceSearchMode;
      matches: WorkspaceSearchMatch[];
      matchCount: number;
      limitHit: boolean;
      skipped: Array<{ path: string; reason: string }>;
      skippedCount: number;
    }
  | { ok: false; reason: string }
> {
  if (args.query.length === 0) {
    return { ok: false as const, reason: "query must not be empty" };
  }
  const root = await fileReadRoot(ctx, args.path);
  if (!root.ok) return root;
  const { scope } = root;

  let regex: RegExp | null = null;
  if (args.regex) {
    try {
      regex = new RegExp(args.query, `g${args.caseSensitive ? "" : "i"}`);
    } catch (error) {
      return { ok: false as const, reason: failureReason(error, "invalid regex") };
    }
  }

  const mode = args.mode ?? "both";
  const caseSensitive = args.caseSensitive ?? false;
  const textQuery = { query: args.query, regex: regex !== null, caseSensitive };
  const findInText = textSearch(textQuery);
  const maxResults = Math.min(
    HARD_SEARCH_MAX_RESULTS,
    Math.max(1, Math.floor(args.maxResults ?? DEFAULT_SEARCH_MAX_RESULTS)),
  );
  const maxFileBytes = Math.min(
    HARD_READ_MAX_BYTES,
    Math.max(1, Math.floor(args.maxFileBytes ?? DEFAULT_SEARCH_MAX_FILE_BYTES)),
  );
  const matches: WorkspaceSearchMatch[] = [];
  const skipped: Array<{ path: string; reason: string }> = [];
  let skippedCount = 0;
  let limitHit = false;

  function pushMatch(match: WorkspaceSearchMatch): boolean {
    if (matches.length >= maxResults) {
      limitHit = true;
      return false;
    }
    matches.push(match);
    if (matches.length >= maxResults) {
      limitHit = true;
      return false;
    }
    return true;
  }

  // Names a file in the search, or gives its entry if it isn't to be read.
  function foundFile(absolute: string, path: string): SearchEntry | UnreadFile {
    // Secret floor: never search protected files — neither their
    // contents nor a path hit that would carry a preview. The skip is
    // reported honestly instead of silently vanishing.
    if (isSecretWorkspacePath(path)) {
      return { path, named: false, skip: "protected file (secret contents are never searched)" };
    }
    // A path search reads only a file's name.
    return mode === "path" ? { path, named: true } : { path, absolute };
  }

  // Reads one file for the search. It never rejects: a read ahead can fail
  // before anything waits for it. `scanWorker` follows the same rules.
  async function readEntry(entry: SearchEntry | UnreadFile): Promise<SearchEntry> {
    if (!("absolute" in entry)) return entry;
    const { path, absolute } = entry;
    try {
      const info = await lstat(absolute).catch(() => null);
      if (!info) return { path, named: false, skip: "path not found" };
      if (info.isSymbolicLink()) return { path, named: false };
      if (!info.isFile()) return { path, named: false, skip: "not a file or directory" };
      if (info.size > maxFileBytes) {
        return { path, named: true, skip: `file exceeds maxFileBytes (${info.size})` };
      }
      const binary = { path, named: true, skip: BINARY_SKIP };
      if (isBinaryType(path)) return binary;
      const bytes = await readSearchText(absolute, info.size);
      return bytes ? { path, named: true, bytes } : binary;
    } catch (error) {
      return { path, named: true, skip: failureReason(error, "read failed") };
    }
  }

  // Reads and searches files on other threads. If a thread fails, its files
  // come back unread and the search reads them itself.
  async function scanEntries(
    scan: FileScan,
    entries: readonly (SearchEntry | UnreadFile)[],
  ): Promise<readonly (SearchEntry | UnreadFile)[]> {
    const files = entries.filter((entry) => "absolute" in entry);
    if (files.length === 0) return entries;
    try {
      const scanned = await scan.scan(
        files.map(({ absolute, path }) => ({ absolute, binary: isBinaryType(path) })),
      );
      let next = 0;
      return entries.map((entry) =>
        "absolute" in entry ? { path: entry.path, ...scanned[next++]! } : entry,
      );
    } catch {
      return entries;
    }
  }

  // Yields every entry in search order.
  async function* walk(absolute: string, path: string): AsyncGenerator<SearchEntry | UnreadFile> {
    const skip = (reason: string) => ({
      path: path || ".",
      named: false,
      skip: reason,
    });
    const info = await lstat(absolute).catch(() => null);
    if (!info) {
      yield skip("path not found");
      return;
    }
    if (info.isSymbolicLink()) return;
    if (info.isFile()) {
      yield foundFile(absolute, path);
      return;
    }
    if (!info.isDirectory()) {
      yield skip("not a file or directory");
      return;
    }

    let dirents: Dirent[];
    try {
      dirents = await readdir(absolute, { withFileTypes: true });
    } catch (error) {
      yield skip(failureReason(error, "directory read failed"));
      return;
    }
    // A folder takes a place in the read-ahead too, so a search that has its
    // results never walks far through folders that hold no files.
    yield { path, named: false };
    for (const dirent of dirents) {
      const rel = path ? `${path}/${dirent.name}` : dirent.name;
      if (hasIgnoredSegment(rel) || dirent.isSymbolicLink()) continue;
      if (scope && !(dirent.isDirectory() ? scope.folders : scope.paths).has(rel)) continue;
      const child = join(absolute, dirent.name);
      // An entry whose type the file system leaves out is checked by its own walk.
      if (dirent.isFile()) yield foundFile(child, rel);
      else yield* walk(child, rel);
    }
  }

  // Adds an entry's matches. False once the search has all it may return.
  function searchEntry({ path, named, bytes, matches: scanned, skip }: SearchEntry): boolean {
    const mediaType = mediaTypeForPath(path) ?? "application/octet-stream";
    if (
      named &&
      mode !== "content" &&
      pathMatchesQuery(path, args.query, caseSensitive, regex) &&
      !pushMatch({ type: "path", path, mediaType, preview: path })
    ) {
      return false;
    }
    if (skip !== undefined) {
      skippedCount += 1;
      if (skipped.length < SEARCH_MAX_SKIPPED) skipped.push({ path, reason: skip });
    }
    const inText = scanned ?? (bytes ? findInText(bytes, maxResults - matches.length) : []);
    return inText.every((match) => pushMatch({ type: "content", path, mediaType, ...match }));
  }

  // Entries are read together but searched one by one in walk order, so the
  // results match a search that reads one file at a time.
  const ahead: Promise<readonly (SearchEntry | UnreadFile)[]>[] = [];
  let starting: FileScan | null = null;
  let scan = null as FileScan | null;
  try {
    const entries = walk(root.absolute, root.normalized);
    let walking = true;
    let readAlone = 0;
    let searching = true;
    while (searching) {
      while (walking && ahead.length < (scan?.batches ?? SEARCH_READ_AHEAD)) {
        const batch: (SearchEntry | UnreadFile)[] = [];
        while (walking && batch.length < (scan?.filesPerBatch ?? 1)) {
          const next = await entries.next();
          if (next.done) walking = false;
          else batch.push(next.value);
        }
        if (scan) {
          ahead.push(scanEntries(scan, batch));
          continue;
        }
        ahead.push(Promise.all(batch.map(readEntry)));
        readAlone += batch.filter((entry) => "absolute" in entry).length;
        if (readAlone >= SEARCH_READ_ALONE && !starting) {
          const threads = startFileScan(
            { ...textQuery, maxResults, maxFileBytes },
            SEARCH_PROBE_BYTES,
          );
          starting = threads;
          void threads.ready.then(() => (scan = threads));
        }
      }
      const batch = await ahead.shift();
      if (!batch) break;
      for (const entry of batch) {
        searching = searchEntry(await readEntry(entry));
        if (!searching) break;
      }
    }
  } catch (error) {
    return { ok: false as const, reason: failureReason(error, "search failed") };
  } finally {
    await starting?.stop();
    await Promise.all(ahead);
  }

  return {
    ok: true as const,
    query: args.query,
    root: root.normalized,
    mode,
    matches,
    matchCount: matches.length,
    limitHit,
    skipped,
    skippedCount,
  };
}

export async function writeWorkspaceFile(
  ctx: ToolContext,
  args: {
    path: string;
    content: string;
    encoding?: "utf8" | "base64";
    expectedSha256?: string;
  },
  agent?: string,
) {
  const resolved = await safeResolve(ctx, args.path);
  if (!resolved.ok) return { ok: false as const, reason: resolved.reason };
  const refusal = liveDocumentWriteRefusal(resolved);
  if (refusal) return { ok: false as const, reason: refusal };

  const contentBase64 =
    args.encoding === "base64"
      ? args.content
      : Buffer.from(args.content, "utf8").toString("base64");
  const result = await requestCli(ctx, "fileWrite", {
    files: [{ path: resolved.normalized, contentBase64, expectedSha256: args.expectedSha256 }],
    agent,
    requestId: randomUUID(),
  });
  if (!result.ok) return result;
  const bytes = Buffer.from(contentBase64, "base64");
  return {
    ok: true as const,
    path: resolved.normalized,
    bytes: bytes.byteLength,
    sha256: sha256Hex(bytes),
    ...(result.recipientCopy ? { recipientCopy: result.recipientCopy } : {}),
  };
}

export async function createWorkspaceDirectory(ctx: ToolContext, args: { path: string }) {
  const resolved = await safeResolve(ctx, args.path);
  if (!resolved.ok) return { ok: false as const, reason: resolved.reason };
  const recordable = await ensureRecordable(ctx);
  if (recordable) return recordable;
  try {
    const existing = await lstat(resolved.absolute).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (existing) {
      if (existing.isDirectory()) {
        return { ok: true as const, path: resolved.normalized, unchanged: true as const };
      }
      return {
        ok: false as const,
        reason: `path already exists and is not a directory: ${args.path}`,
      };
    }
    const createdPath = await mkdir(resolved.absolute, { recursive: true });
    if (!createdPath) {
      return { ok: true as const, path: resolved.normalized, unchanged: true as const };
    }
  } catch (error) {
    return {
      ok: false as const,
      reason: failureReason(error, `failed to create directory: ${args.path}`),
    };
  }
  return {
    ok: true as const,
    path: resolved.normalized,
  };
}

// The desktop moves and deletes, so History records the agent. These checks
// only word an early refusal; the desktop decides.
export async function moveWorkspacePath(
  ctx: ToolContext,
  args: {
    fromPath: string;
    toPath: string;
    overwrite?: boolean;
    confirmNotVersioned?: boolean;
  },
  agent?: string,
) {
  const from = await safeResolve(ctx, args.fromPath, "entry");
  if (!from.ok) return { ok: false as const, reason: from.reason };
  const to = await safeResolve(ctx, args.toPath);
  if (!to.ok) return { ok: false as const, reason: to.reason };
  if (
    to.normalized === from.normalized ||
    to.normalized.startsWith(`${from.normalized}/`) ||
    from.normalized.startsWith(`${to.normalized}/`)
  ) {
    return {
      ok: false as const,
      reason: `Cannot move ${args.fromPath} to ${args.toPath}: one holds the other. Choose a destination outside both.`,
    };
  }
  return requestCli(ctx, "fileMove", {
    fromPath: from.normalized,
    toPath: to.normalized,
    ...(args.overwrite !== undefined ? { overwrite: args.overwrite } : {}),
    ...(args.confirmNotVersioned ? { confirmNotVersioned: true } : {}),
    agent,
    requestId: randomUUID(),
  });
}

export async function duplicateWorkspaceFile(
  ctx: ToolContext,
  args: { path: string },
  agent?: string,
) {
  const source = await safeResolve(ctx, args.path, "entry");
  if (!source.ok) return { ok: false as const, reason: source.reason };
  if (isSecretResolvedPath(source))
    return { ok: false as const, reason: SECRET_READ_DENIED_REASON };
  return requestCli(ctx, "fileDuplicate", {
    path: source.normalized,
    agent,
    requestId: randomUUID(),
  });
}

export async function deleteWorkspacePath(
  ctx: ToolContext,
  args: { path: string; confirmNotVersioned?: boolean },
  agent?: string,
) {
  // A link is deleted as a link, not followed.
  const resolved = await safeResolve(ctx, args.path, "entry");
  if (!resolved.ok) return { ok: false as const, reason: resolved.reason };
  return requestCli(ctx, "fileDelete", {
    path: resolved.normalized,
    ...(args.confirmNotVersioned ? { confirmNotVersioned: true } : {}),
    agent,
    requestId: randomUUID(),
  });
}

interface RemoteIdentity {
  serverUrl: string;
  ownerUserId: string;
}

interface RegistryWorkspace {
  shareView?: {
    grantedSelector?: unknown;
    subjectName?: unknown;
    sharerName?: unknown;
    granterEmail?: unknown;
    shareId?: unknown;
  };
  workspaceId: string;
  rootPath: string;
  kind: string;
  mode?: string;
  remote?: RemoteIdentity;
  pausedRemote?: RemoteIdentity;
  syncPause?: import("@dohc/workspace-contracts/workspace-sync").WorkspaceSyncPause;
  confirmedRemovedShares?: Array<{ shareId: string; removedAtMs: number }>;
}

interface RegistryFile {
  version?: number;
  workspaces?: RegistryWorkspace[];
}

interface SyncManifest {
  workspaceId?: string;
  serverUrl?: string;
}

type CloudCredentialLoad =
  | {
      ok: true;
      status: "available";
      serverUrl: string;
      userId: string;
    }
  | { ok: false; status: "missing" | "encrypted" | "invalid"; reason: string };

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function normalizeServerUrl(serverUrl: string): string {
  return serverUrl.replace(/\/+$/, "");
}

async function readRegistry(ctx: ToolContext): Promise<RegistryFile | null> {
  return readJson<RegistryFile>(join(ctx.home, "dohc-workspaces.json"));
}

async function readSyncManifest(ctx: ToolContext): Promise<SyncManifest | null> {
  return readJson<SyncManifest>(join(ctx.root, ".dohc", "sync-manifest.json"));
}

async function findWorkspaceMatch(
  ctx: ToolContext,
): Promise<{ entry: RegistryWorkspace | null; mountedShare: boolean }> {
  const registry = await readRegistry(ctx);
  const workspaces = registry?.workspaces ?? [];
  const realRoot = await realpath(ctx.root).catch(() => ctx.root);
  let mountedShare = false;
  for (const workspace of workspaces) {
    if (workspace.rootPath === ctx.root) return { entry: workspace, mountedShare: false };
    const realWorkspaceRoot = await realpath(workspace.rootPath).catch(() => workspace.rootPath);
    if (realWorkspaceRoot === realRoot) return { entry: workspace, mountedShare: false };
    const rel = relative(realWorkspaceRoot, realRoot);
    if (
      rel &&
      !rel.startsWith("..") &&
      !isAbsolute(rel) &&
      isSharedWithMePath(rel.replaceAll(sep, "/"))
    ) {
      mountedShare = true;
    }
  }
  return { entry: null, mountedShare };
}

function validRemote(remote: unknown): remote is RemoteIdentity {
  return (
    remote !== null &&
    typeof remote === "object" &&
    nonEmptyString((remote as RemoteIdentity).serverUrl) &&
    nonEmptyString((remote as RemoteIdentity).ownerUserId)
  );
}

async function loadCloudCredentials(ctx: ToolContext): Promise<CloudCredentialLoad> {
  const credentials = await readJson<{
    version?: unknown;
    serverUrl?: unknown;
    email?: unknown;
    userId?: unknown;
    token?: unknown;
  }>(join(ctx.home, "dohc-cloud.json"));
  if (
    !credentials ||
    credentials.version !== 1 ||
    !nonEmptyString(credentials.serverUrl) ||
    !nonEmptyString(credentials.email) ||
    !nonEmptyString(credentials.userId) ||
    !nonEmptyString(credentials.token)
  ) {
    return { ok: false, status: "missing", reason: "Sign in to your server first." };
  }

  if (credentials.token.startsWith("plain:")) {
    const token = credentials.token.slice("plain:".length);
    if (!token) {
      return { ok: false, status: "invalid", reason: "server session token is empty." };
    }
    return {
      ok: true,
      status: "available",
      serverUrl: credentials.serverUrl,
      userId: credentials.userId,
    };
  }

  if (credentials.token.startsWith("enc:")) {
    return {
      ok: false,
      status: "encrypted",
      reason:
        "server session is encrypted by Desktop safeStorage; open dohc Desktop or use a desktop-brokered MCP session to sync.",
    };
  }

  return { ok: false, status: "invalid", reason: "server session token has an unknown format." };
}

function credentialStatusFor(
  remote: RemoteIdentity | null,
  credentials: CloudCredentialLoad,
):
  | {
      cloudConnected: false;
      credentialStatus:
        | "not-needed"
        | "missing"
        | "encrypted"
        | "invalid"
        | "server-mismatch"
        | "account-mismatch";
    }
  | { cloudConnected: true; credentialStatus: "available" } {
  if (!remote) return { cloudConnected: false, credentialStatus: "not-needed" };
  if (!credentials.ok) {
    return { cloudConnected: false, credentialStatus: credentials.status };
  }
  if (normalizeServerUrl(credentials.serverUrl) !== normalizeServerUrl(remote.serverUrl)) {
    return { cloudConnected: false, credentialStatus: "server-mismatch" };
  }
  if (credentials.userId !== remote.ownerUserId) {
    return { cloudConnected: false, credentialStatus: "account-mismatch" };
  }
  return { cloudConnected: true, credentialStatus: "available" };
}

export async function listWorkspaces(ctx: ToolContext) {
  const registry = await readRegistry(ctx);
  const workspaces = (registry?.workspaces ?? []).map((w) => ({
    workspaceId: w.workspaceId,
    rootPath: w.rootPath,
    kind: w.kind,
    ...(w.remote ? { remote: w.remote } : {}),
    ...removedShareStatus(w),
  }));
  return { workspaces };
}

async function enclosingWorkspaceEntry(ctx: ToolContext) {
  const served = await realpath(ctx.root).catch(() => ctx.root);
  let found: { entry: RegistryWorkspace; root: string } | null = null;
  for (const entry of (await readRegistry(ctx))?.workspaces ?? []) {
    const root = await realpath(entry.rootPath).catch(() => entry.rootPath);
    const inside = relative(root, served);
    if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) continue;
    if (!found || root.length > found.root.length) found = { entry, root };
  }
  return found?.entry ?? null;
}

export async function servedWorkspace(ctx: ToolContext) {
  const entry = await enclosingWorkspaceEntry(ctx);
  const rootPath = entry?.rootPath ?? ctx.root;
  const subjectName = entry?.shareView?.subjectName;
  return {
    workspaceId: entry?.workspaceId ?? null,
    name:
      typeof subjectName === "string" && subjectName
        ? subjectName
        : rootPath
            .replace(/[\\/]+$/, "")
            .split(/[\\/]/)
            .pop() || "Workspace",
    rootPath,
    shareAccess: ctx.shareAccess ?? "owner",
  };
}

function removedShareStatus(workspace: RegistryWorkspace | null) {
  const removedShares = (workspace?.confirmedRemovedShares ?? []).map(({ shareId }) => ({
    shareId,
    message: "The owner removed your access. Your local copy stays readable.",
  }));
  return removedShares.length ? { removedShares } : {};
}

export async function stopWorkspaceSync(ctx: ToolContext, agent?: string) {
  if (ctx.shareAccess !== undefined)
    return { ok: false as const, reason: "Open the owning workspace to stop its sync." };
  return requestCli(ctx, "stopSync", { ...(agent ? { agent } : {}) });
}

function credentialWithLiveSync(
  credential: ReturnType<typeof credentialStatusFor>,
  sync: NonNullable<Extract<CliResultByVerb["workspaceStatus"], { ok: true }>["sync"]> | undefined,
): {
  cloudConnected: boolean;
  credentialStatus: ReturnType<typeof credentialStatusFor>["credentialStatus"] | "desktop-managed";
} {
  if (!sync || credential.credentialStatus !== "encrypted") return credential;
  if (sync.state === "not-connected") {
    return { cloudConnected: false, credentialStatus: "missing" };
  }
  if (sync.state === "account-unconfirmed") {
    return { cloudConnected: false, credentialStatus: "account-mismatch" };
  }
  if (sync.state === "sign-in-expired") {
    return { cloudConnected: false, credentialStatus: "invalid" };
  }
  if (sync.state === "not-running" || sync.state === "update-required") {
    return { cloudConnected: false, credentialStatus: "desktop-managed" };
  }
  return { cloudConnected: true, credentialStatus: "desktop-managed" };
}

export async function workspaceStatus(ctx: ToolContext) {
  const [manifest, credentials, match, live, kept] = await Promise.all([
    readSyncManifest(ctx),
    loadCloudCredentials(ctx),
    findWorkspaceMatch(ctx),
    requestCli(ctx, "workspaceStatus", {}),
    ctx.shareAccess === undefined ? requestCli(ctx, "liveKeptEdits", {}) : null,
  ]);
  const { entry, mountedShare } = match;
  const remote = validRemote(entry?.remote)
    ? { workspaceId: entry?.workspaceId, ...entry.remote }
    : null;
  const liveOk = live.ok ? live : null;
  const hasShareView = entry !== null && entry.shareView !== undefined;
  const diskRole: "owner" | "joined" | "shared-view" =
    mountedShare || ctx.shareAccess !== undefined || hasShareView
      ? !mountedShare &&
        isRecord(entry?.shareView?.grantedSelector) &&
        entry.shareView.grantedSelector.wholeWorkspace === true
        ? "joined"
        : "shared-view"
      : "owner";
  const role: "owner" | "joined" | "shared-view" =
    liveOk?.role && (liveOk.role !== "owner" || diskRole === "owner") ? liveOk.role : diskRole;
  const isOwner = role === "owner";
  const serverUrl = isOwner
    ? (liveOk?.serverUrl ?? remote?.serverUrl ?? manifest?.serverUrl)
    : undefined;
  const synced = isOwner
    ? liveOk
      ? liveOk.synced
      : !entry?.pausedRemote && (remote !== null || nonEmptyString(manifest?.serverUrl))
    : false;
  const liveSync = isOwner ? liveOk?.sync : undefined;
  const credential = isOwner
    ? credentialWithLiveSync(credentialStatusFor(remote, credentials), liveSync)
    : { cloudConnected: false, credentialStatus: "not-needed" as const };
  const pause = isOwner ? WorkspaceSyncPause.safeParse(entry?.syncPause) : null;
  let syncPause:
    | import("@dohc/workspace-contracts/workspace-sync").WorkspaceSyncPauseStatus
    | undefined;
  if (isOwner && liveOk?.syncPause) {
    syncPause = liveOk.syncPause;
  } else if (pause?.success) {
    const identity =
      pause.data.author.kind === "person"
        ? await readJson<unknown>(join(ctx.home, "dohc-local-id.json"))
        : null;
    const personId = isRecord(identity) && typeof identity.id === "string" ? identity.id : null;
    syncPause = workspaceSyncPauseStatus(pause.data, personId);
  }
  return {
    ...(entry?.shareView
      ? {
          receivedShare: {
            subjectName:
              normalizeShareLabel(entry.shareView.subjectName) ??
              shareSubjectFallback(entry.shareView.grantedSelector),
            sharerName: shareSenderLabel(entry.shareView.sharerName, entry.shareView.granterEmail),
            access: ctx.shareAccess ?? null,
          },
        }
      : {}),
    role,
    synced,
    ...(syncPause ? { syncPause } : {}),
    ...(liveSync ? { sync: liveSync } : {}),
    ...(isOwner && liveOk?.collectionsWaiting !== undefined
      ? { collectionsWaiting: liveOk.collectionsWaiting }
      : {}),
    ...(isOwner && kept?.ok
      ? {
          keptEdits: kept.keptEdits,
          pendingShare: kept.pendingShare,
          pendingShareWhileOpen: kept.pendingShareWhileOpen,
        }
      : {}),
    ...(liveOk?.heldFiles ? { heldFiles: liveOk.heldFiles } : {}),
    ...(isOwner && liveOk?.syncFailure ? { syncFailure: liveOk.syncFailure } : {}),
    ...removedShareStatus(entry),
    scope: synced ? ("cloud" as const) : ("local" as const),
    ...credential,
    ...((liveOk?.workspaceId ?? remote?.workspaceId ?? manifest?.workspaceId)
      ? { workspaceId: liveOk?.workspaceId ?? remote?.workspaceId ?? manifest?.workspaceId }
      : {}),
    ...(serverUrl ? { serverUrl } : {}),
  };
}

// Cloud sync is automatic per workspace via the sync relay. Workspace history
// is read through dohc_list_changes (engine moments) below.

const LIST_CHANGES_HARD_LIMIT = 500;

export async function listChanges(
  ctx: ToolContext,
  args: {
    sinceMs?: number;
    limit?: number;
    includeFiles?: boolean;
    path?: string;
    pathPrefix?: string;
  } = {},
) {
  return requestCli(ctx, "moments", {
    ...args,
    ...(args.limit !== undefined
      ? { limit: Math.min(LIST_CHANGES_HARD_LIMIT, Math.max(1, Math.floor(args.limit))) }
      : {}),
  });
}

export async function readChange(ctx: ToolContext, args: { id: string }) {
  return requestCli(ctx, "moment", args);
}

type RawDohcSiteConfig = Partial<Record<keyof DohcSiteConfig, unknown>> & Record<string, unknown>;

type SiteCheck = {
  name: string;
  ok: boolean;
  message?: string;
  path?: string;
};

const SITE_SCAN_IGNORED_NAMES = new Set([
  ".cache",
  ".dohc",
  ".git",
  ".next",
  ".nuxt",
  ".pnpm-store",
  ".svelte-kit",
  ".turbo",
  ".vite",
  ".yarn",
  "coverage",
  "node_modules",
]);
const SITE_BUILD_OUTPUT_NAMES = ["dist", "build", "out"];

function relativeJoin(prefix: string, name: string): string {
  return prefix && prefix !== "." ? `${prefix}/${name}` : name;
}

function isIgnoredSitePath(path: string): boolean {
  if (!path) return false;
  if (hasIgnoredSegment(path)) return true;
  return path
    .split("/")
    .filter(Boolean)
    .some((segment) => SITE_SCAN_IGNORED_NAMES.has(segment.toLowerCase()));
}

function readPackageScripts(pkg: PackageJson | null): SiteScripts {
  if (!pkg || !isRecord(pkg.scripts)) return {};
  const scripts: SiteScripts = {};
  for (const key of [
    "predev",
    "dev",
    "postdev",
    "prestart",
    "start",
    "poststart",
    "build",
  ] as const) {
    const value = pkg.scripts[key];
    if (typeof value === "string" && value.trim()) scripts[key] = value;
  }
  return scripts;
}

function configString(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) return undefined;
  const found = value[key];
  return typeof found === "string" && found.trim() ? found : undefined;
}

// Reads and validates config.preview.entry the same way workspace-core's
// parsePreview does, so a site with a configured entry is detected with the
// same value regardless of which detector runs — safeRelativeConfigPath is
// the same relative/no-traversal/no-NUL/no-Windows-alias-suffix validator
// build.output uses below, so the two dohc.json fields are rejected on the
// same unsafe input the same way.
function configuredPreviewEntry(
  config: RawDohcSiteConfig | null,
  path: string,
  diagnostics: SiteDiagnostic[],
): string | undefined {
  const preview = config?.preview;
  if (!isRecord(preview) || preview.entry === undefined) return undefined;
  const raw = preview.entry;
  const normalized = typeof raw === "string" ? safeRelativeConfigPath(raw) : undefined;
  if (normalized === undefined) {
    diagnostics.push({
      severity: "warning",
      code: "invalid-preview-entry",
      path,
      message:
        typeof raw === "string" && raw.trim() !== ""
          ? "dohc.json preview.entry must be a relative workspace path, not '.', './', or an empty path."
          : "dohc.json preview.entry must be a non-empty string.",
    });
    return undefined;
  }
  return normalized;
}

// Joins a configured entry under the site root, mirroring desktop's
// entryPathFor (apps/desktop/src/workspaces/sitePackage.ts): a value the
// author already spelled starting with the site root is used as-is instead
// of being prefixed twice.
function siteEntryPathFor(root: string, entry: string): string {
  if (root && (entry === root || entry.startsWith(`${root}/`))) return entry;
  return relativeJoin(root, entry);
}

// A healthy dohc.json or package.json, even a large monorepo root listing
// hundreds of dependencies, measures in the tens of kilobytes — mirrors
// desktop's own MAX_METADATA_FILE_BYTES (apps/desktop/src/workspaces/
// sitePackage.ts), so both detectors bound the same files the same way.
// dohc_detect_apps calls this for every discovered dohc.json/package.json with
// no per-call concurrency cap; without a size check first, a single very
// large or sparse metadata file could stall or exhaust the MCP process.
const MAX_SITE_METADATA_FILE_BYTES = 1024 * 1024;

async function readJsonDetailed<T>(
  absolute: string,
): Promise<{ ok: true; value: T } | { ok: false; reason: string }> {
  try {
    const info = await stat(absolute);
    if (info.size > MAX_SITE_METADATA_FILE_BYTES) {
      return {
        ok: false,
        reason: `exceeds the ${MAX_SITE_METADATA_FILE_BYTES / (1024 * 1024)} MiB metadata read limit (${info.size} bytes observed) and was not read`,
      };
    }
    return { ok: true, value: JSON.parse(await readFile(absolute, "utf8")) as T };
  } catch (error) {
    return { ok: false, reason: failureReason(error, "invalid JSON") };
  }
}

async function detectSiteAt(
  ctx: ToolContext,
  absolute: string,
  root: string,
): Promise<{ site: WorkspaceSite; realBuildOutputs: readonly string[] } | null> {
  let dirents;
  try {
    dirents = await readdir(absolute, { withFileTypes: true });
  } catch {
    return null;
  }

  const files = new Set(dirents.filter((dirent) => dirent.isFile()).map((dirent) => dirent.name));
  const directories = new Set(
    dirents.filter((dirent) => dirent.isDirectory()).map((dirent) => dirent.name),
  );
  const allNames = new Set([...files, ...directories]);
  const diagnostics: SiteDiagnostic[] = [];
  const configPath = files.has("dohc.json") ? relativeJoin(root, "dohc.json") : undefined;
  let config: RawDohcSiteConfig | null = null;
  if (configPath) {
    const parsed = await readJsonDetailed<RawDohcSiteConfig>(join(ctx.root, configPath));
    if (!parsed.ok) {
      diagnostics.push({
        severity: "error",
        code: "invalid_dohc_json",
        path: configPath,
        message: parsed.reason,
      });
    } else if (!isRecord(parsed.value)) {
      // Valid JSON, but not an object (e.g. `[]`) — matches workspace-core's
      // parseDohcSiteConfig shape check (packages/workspace-core/src/sites.ts),
      // same code and message, so both detectors agree on this input. A bare
      // JSON.parse cast would otherwise accept this as a well-formed config
      // with no diagnostic at all.
      diagnostics.push({
        severity: "error",
        code: "invalid-config",
        path: configPath,
        message: "dohc.json must contain a JSON object.",
      });
    } else {
      const versionError = fileVersionError(parsed.value.version, configPath);
      const versionReason = fileVersionReason(parsed.value.version);
      if (versionError && versionReason) {
        diagnostics.push({
          severity: "error",
          code: versionReason,
          path: configPath,
          message: versionError,
        });
      } else {
        config = parsed.value;
      }
    }
  }

  let pkg: PackageJson | null = null;
  if (files.has("package.json")) {
    const parsed = await readJsonDetailed<PackageJson>(join(absolute, "package.json"));
    if (!parsed.ok) {
      diagnostics.push({
        severity: "error",
        code: "invalid_package_json",
        path: relativeJoin(root, "package.json"),
        message: parsed.reason,
      });
    } else if (!isRecord(parsed.value)) {
      // Mirrors workspace-core's parsePackageJson shape check — same code and
      // message as the shared parser's non-object case.
      diagnostics.push({
        severity: "error",
        code: "invalid-package-json",
        path: relativeJoin(root, "package.json"),
        message: "package.json must contain a JSON object.",
      });
    } else {
      pkg = parsed.value;
    }
  }

  const scripts = readPackageScripts(pkg);
  const configPreviewCommand = configString(config?.preview, "command");
  const configPreviewMode = configString(config?.preview, "mode");
  const configuredPreviewMode =
    configPreviewMode === "static" || configPreviewMode === "dev" || configPreviewMode === "build"
      ? configPreviewMode
      : undefined;
  // Same code and message as workspace-core's parseDohcSiteConfig (packages/
  // workspace-core/src/sites.ts) for the identical malformed input — a
  // dohc.json preview.mode that isn't one of the three valid values must
  // surface the same diagnostic here as it does for the desktop detector,
  // or dohc_test_app can silently pass a config the desktop Explorer flags.
  if (configPreviewMode !== undefined && configuredPreviewMode === undefined) {
    diagnostics.push({
      severity: "warning",
      code: "invalid-preview-mode",
      path: configPath ?? relativeJoin(root, "dohc.json"),
      message: "dohc.json preview.mode must be static, dev, or build.",
    });
  }
  if (configPreviewCommand) {
    if (configPreviewMode === "static" || configPreviewMode === "build") {
      diagnostics.push({
        severity: "warning",
        code: "unsupported-preview-command-mode",
        path: configPath ?? relativeJoin(root, "dohc.json"),
        message:
          "Configured preview commands run only in dev mode. Static and build previews use the app's entry file or build output.",
      });
    } else {
      scripts.dev = configPreviewCommand;
    }
  }
  const configBuildCommand = configString(config?.build, "command");
  if (configBuildCommand) scripts.build = configBuildCommand;
  const configuredEntry = configuredPreviewEntry(
    config,
    configPath ?? relativeJoin(root, "dohc.json"),
    diagnostics,
  );

  const frameworkConfig = frameworkConfigName(files);
  const hasIndex = files.has("index.html");
  const hasPublishManifest = files.has("app.publish.json");
  // Whether any script exists is a materially looser test than whether
  // one actually names a web dependency or a recognizable web-tool token —
  // the shared hasWebScript predicate is the same one desktop's own
  // discoverSites already applies, so both sites views agree on the same
  // package.json.
  const hasPackageSignal =
    files.has("package.json") &&
    (hasWebScript(pkg ?? undefined) || Boolean(frameworkConfig) || hasWebDependency(pkg));
  // A directory actually found on disk vs. the configured build.output PATH
  // (a claim, whether or not anything was ever built there) are different
  // signals — workspace-core's hasIndependentWebsiteSignal only accepts the
  // former as the independent signal that overrides an explicit non-site
  // type declaration; its own doc comment explains why (an explicitly
  // non-site config's own build.output claim can't override its own type).
  // Both detectors have to agree on that rule for the same input. A bare
  // directory presence isn't enough either: workspace-core only counts a
  // build output as detected when it holds a real <output>/index.html
  // artifact, the same check builtEntry (below) needs — one pass computes
  // both instead of two separate stat sweeps.
  const detectedBuildOutputs: string[] = [];
  let builtEntry: string | undefined;
  for (const name of SITE_BUILD_OUTPUT_NAMES) {
    if (!directories.has(name)) continue;
    const candidate = join(absolute, name, "index.html");
    // stat() alone is truthy for a directory too — workspace-core's own
    // detector only ever sees real FILES (it works from a file listing, not
    // raw stat), so a directory literally named "index.html" must not pass
    // here either, or the two detectors disagree on the identical input.
    const info = await stat(candidate).catch(() => null);
    if (!info?.isFile()) continue;
    detectedBuildOutputs.push(name);
    if (builtEntry === undefined) builtEntry = relativeJoin(relativeJoin(root, name), "index.html");
  }
  // Same safe-relative-path validation as workspace-core's parseBuild — an
  // absolute path, a traversal, or a Windows-alias traversal in
  // build.output gets the same invalid-build-output diagnostic and is
  // dropped, not returned as an unsafe planned output for dohc_test_app
  // to act on.
  const rawConfiguredBuildOutput = configString(config?.build, "output");
  const configuredBuildOutput = rawConfiguredBuildOutput
    ? safeRelativeConfigPath(rawConfiguredBuildOutput)
    : undefined;
  if (rawConfiguredBuildOutput && !configuredBuildOutput) {
    diagnostics.push({
      severity: "warning",
      code: "invalid-build-output",
      path: configPath ?? relativeJoin(root, "dohc.json"),
      message:
        "dohc.json build.output must be a relative workspace path, not '.', './', or an empty path.",
    });
  }
  // The conventional-names loop above only ever checks "dist"/"build"/
  // "out" — a configured output can be nested or custom-named
  // ("public/dist"), so it needs its own verification, independent of
  // whether a conventional one was also found. workspace-core's
  // preferredBuildOutput/presentBuildOutput (packages/workspace-core/src/
  // sites.ts) give a real configured artifact priority over a real
  // conventional one whenever both exist — this has to agree, or an agent
  // building through the configured output sees MCP still reporting (and
  // dohc_test_app acting on) a stale conventional artifact left
  // over from an earlier build. So this check is unconditional, and its
  // result overrides whatever the conventional loop already set.
  // Every entry `detectedBuildOutputs` already required a passing isFile()
  // check above; a configured output only joins them once its own check
  // here passes too — so realBuildOutputs never needs a second stat of a
  // path this function already confirmed.
  const realBuildOutputs = [...detectedBuildOutputs];
  if (configuredBuildOutput) {
    const configuredIndexInfo = await stat(
      join(absolute, configuredBuildOutput, "index.html"),
    ).catch(() => null);
    if (configuredIndexInfo?.isFile()) {
      builtEntry = relativeJoin(relativeJoin(root, configuredBuildOutput), "index.html");
      realBuildOutputs.push(configuredBuildOutput);
    }
  }
  const buildOutputs = [configuredBuildOutput, ...detectedBuildOutputs].filter(
    (output): output is string => typeof output === "string" && output.length > 0,
  );
  const uniqueBuildOutputs = [...new Set(buildOutputs)];
  // A malformed type ({ "type": 42 }, or an empty string) is invalid
  // CONFIG, not a legitimate declaration of some other dohc feature —
  // workspace-core's own parser leaves declaredType unset for exactly this
  // case (an "invalid-type" diagnostic, the candidate stays visible)
  // rather than treating it as an explicit non-site type that can suppress
  // the whole candidate.
  const validType =
    typeof config?.type === "string" && config.type.trim() !== "" ? config.type : undefined;
  if (config?.type !== undefined && validType === undefined) {
    diagnostics.push({
      severity: "warning",
      code: "invalid-type",
      path: configPath ?? relativeJoin(root, "dohc.json"),
      message: 'dohc.json type should be "app".',
    });
  }
  const explicitNonSite = validType !== undefined && validType !== "app";

  if (
    explicitNonSite &&
    !hasIndex &&
    !hasPublishManifest &&
    !hasPackageSignal &&
    !frameworkConfig &&
    detectedBuildOutputs.length === 0
  ) {
    return null;
  }
  if (explicitNonSite) {
    diagnostics.push({
      severity: "warning",
      code: "unexpected_dohc_type",
      path: configPath ?? relativeJoin(root, "dohc.json"),
      message: 'dohc.json has website signals but its type is not "app".',
    });
  }

  if (
    !configPath &&
    !hasIndex &&
    !hasPublishManifest &&
    !hasPackageSignal &&
    !frameworkConfig &&
    uniqueBuildOutputs.length === 0
  ) {
    return null;
  }

  // Mirrors workspace-core's siteKind/siteConfidence (packages/workspace-
  // core/src/sites.ts) branch-for-branch: a dohc.json config OR a
  // framework config file (vite.config.ts, ...) is "configured", and
  // either one is a high-confidence signal on its own, same as an actual
  // index.html file — the desktop Explorer's Apps section and MCP's dohc_detect_apps must
  // describe the same project the same way.
  const kind: SiteKind =
    configPath || hasPublishManifest || frameworkConfig
      ? "configured"
      : hasPackageSignal
        ? "package"
        : "static";
  // Mirrors workspace-core's own siteConfidence exactly: a dohc.json only
  // counts toward high confidence when it explicitly declares type: "app"
  // — a valid-but-empty config ({}) or one for another dohc feature isn't
  // itself a high-confidence website signal, even though it parsed
  // cleanly. The two detectors have to agree on the same dohc.json.
  // Mirrors workspace-core's own siteConfidence exactly, including its
  // medium branch: hasWebPackageSignal || hasBuildOutputSignal. A folder
  // detected only because a real build output exists (dist/index.html,
  // say, with no package.json signal at all) still needs medium, not low
  // — omitting uniqueBuildOutputs here left the two detectors disagreeing
  // on exactly that input despite this branch's own parity comment.
  const confidence: SiteConfidence =
    validType === "app"
      ? "high"
      : hasIndex || hasPublishManifest || frameworkConfig
        ? "high"
        : hasPackageSignal || uniqueBuildOutputs.length > 0
          ? "medium"
          : "low";
  const configuredTitle =
    typeof config?.title === "string" && config.title.trim() ? config.title : undefined;
  const entry = configuredEntry
    ? siteEntryPathFor(root, configuredEntry)
    : hasIndex
      ? relativeJoin(root, "index.html")
      : builtEntry;
  const packageManager = packageManagerFromFiles(allNames, pkg);

  return {
    site: {
      root,
      title: configuredTitle ?? appTitleFromRoot(root),
      kind,
      confidence,
      ...(entry ? { entry } : {}),
      ...(packageManager ? { packageManager } : {}),
      scripts,
      ...(configuredPreviewMode ? { configuredPreviewMode } : {}),
      buildOutputs: uniqueBuildOutputs,
      ...(configPath ? { configPath } : {}),
      diagnostics,
    },
    realBuildOutputs: [...new Set(realBuildOutputs)],
  };
}

export async function detectApps(
  ctx: ToolContext,
  args: { path?: string; maxDepth?: number } = {},
): Promise<
  | { ok: true; apps: WorkspaceSite[]; count: number; detector: "mcp-local" }
  | { ok: false; reason: string }
> {
  const start =
    args.path && args.path.trim().length > 0
      ? await safeResolve(ctx, args.path, "read")
      : { ok: true as const, absolute: ctx.root, normalized: "", realRelative: "" };
  if (!start.ok) return { ok: false as const, reason: start.reason };

  const info = await lstat(start.absolute).catch(() => null);
  if (!info) return { ok: false as const, reason: `path not found: ${args.path ?? "."}` };
  if (!info.isDirectory())
    return { ok: false as const, reason: `not a directory: ${args.path ?? "."}` };

  const maxDepth = Math.min(12, Math.max(0, Math.floor(args.maxDepth ?? 5)));
  const apps: WorkspaceSite[] = [];
  // A directory an already-visited ancestor reported as its own real build
  // artifact (conventional dist/build/out, or an explicitly configured
  // build.output path, single- or multi-segment — either way, backed by an
  // actual <output>/index.html file on disk) is that site's own output,
  // not an independent site — matches workspace-core's discoverSites,
  // which never promotes a build output's own index.html into a separate
  // site root. A merely configured build.output with no real artifact
  // there yet must not suppress the path: an independent site (its own
  // package.json-based project, say) can genuinely live at a path a
  // sibling's dohc.json only claims as a future build output, and
  // workspace-core's own configuredOutputArtifacts crediting is likewise
  // gated on a real index.html existing at the exact claimed path, never
  // on the claim alone. detectSiteAt already confirmed each of its own
  // realBuildOutputs against the filesystem (a configured-only claim with
  // no real artifact never joins that list), so nothing here re-stats a
  // path detectSiteAt already checked. The walk visits a parent before its
  // children, so a site's real outputs are always known before recursion
  // reaches them.
  const knownBuildOutputPaths = new Set<string>();
  async function walk(absolute: string, root: string, depth: number): Promise<void> {
    if (isIgnoredSitePath(root)) return;
    if (!knownBuildOutputPaths.has(root)) {
      const detected = await detectSiteAt(ctx, absolute, root);
      if (detected) {
        apps.push(detected.site);
        for (const output of detected.realBuildOutputs) {
          knownBuildOutputPaths.add(relativeJoin(root, output));
        }
      }
    }
    if (depth >= maxDepth) return;

    let dirents;
    try {
      dirents = await readdir(absolute, { withFileTypes: true });
    } catch {
      return;
    }
    for (const dirent of dirents) {
      if (!dirent.isDirectory() || dirent.isSymbolicLink()) continue;
      const childRoot = relativeJoin(root, dirent.name);
      if (isIgnoredSitePath(childRoot)) continue;
      await walk(join(absolute, dirent.name), childRoot, depth + 1);
    }
  }

  await walk(start.absolute, start.normalized, 0);
  apps.sort((a, b) => a.root.localeCompare(b.root));
  return { ok: true as const, apps, count: apps.length, detector: "mcp-local" };
}

export async function createApp(
  ctx: ToolContext,
  args: { appRoot: string; title?: string },
  agent?: string,
) {
  const root = await safeResolve(ctx, args.appRoot);
  if (!root.ok) return { ok: false as const, reason: root.reason };
  const existing = await lstat(root.absolute).catch(() => null);
  const plan = planNewApp({
    appRoot: root.normalized,
    title: args.title,
    folder: !existing
      ? "missing"
      : existing.isDirectory()
        ? { entryCount: (await readdir(root.absolute)).length }
        : "file",
  });
  if (!plan.ok) return { ok: false as const, reason: plan.reason };

  const resolvedFiles = [];
  for (const file of plan.files) {
    const resolved = await safeResolve(ctx, file.path);
    if (!resolved.ok) return { ok: false as const, reason: resolved.reason };
    if (
      resolved.normalized !== root.normalized &&
      !resolved.normalized.startsWith(`${root.normalized}/`)
    ) {
      return { ok: false as const, reason: `not inside the app folder: ${file.path}` };
    }
    if (await lstat(resolved.absolute).catch(() => null)) {
      return { ok: false as const, reason: `file already exists: ${resolved.normalized}` };
    }
    resolvedFiles.push({ ...file, ...resolved });
  }

  const result = await requestCli(ctx, "fileWrite", {
    files: resolvedFiles.map((file) => ({
      path: file.normalized,
      contentBase64: Buffer.from(file.content).toString("base64"),
      createOnly: true,
    })),
    agent,
    requestId: randomUUID(),
  });
  if (!result.ok) return result;
  return {
    ok: true as const,
    appRoot: root.normalized,
    files: resolvedFiles.map((file) => file.normalized),
  };
}

async function resolveAppRoot(ctx: ToolContext, appRoot: string) {
  const root = await safeResolve(ctx, appRoot, "read");
  if (!root.ok) return root;
  // Mounted shares (shared-with-me/) are readable, but app tools execute
  // or mutate the app (test/build/preview/publish) — running
  // someone else's shared code with workspace access is refused. Copying
  // the app into the user's own files makes it runnable. The check is the
  // shared case-insensitive/alias-normalizing predicate, not a literal
  // compare: normalized paths preserve casing, and "Shared-With-Me/…" names
  // the same directory on case-insensitive filesystems. Both
  // gates read the resolved path: reads may enter shared-with-me, so
  // safeResolve lets an alias of it through, and judging the spelling would
  // let `mine -> shared-with-me/alex` run someone else's shared code.
  if (isSharedWithMePath(root.realRelative)) {
    return {
      ok: false as const,
      reason: `app root is a mounted share (read-only): ${appRoot} — copy it into your own files to run it`,
    };
  }
  const info = await lstat(root.absolute).catch(() => null);
  if (!info) return { ok: false as const, reason: `app root not found: ${appRoot}` };
  if (!info.isDirectory())
    return { ok: false as const, reason: `app root is not a directory: ${appRoot}` };
  return root;
}

export async function testApp(ctx: ToolContext, args: { appRoot: string }) {
  const root = await resolveAppRoot(ctx, args.appRoot);
  if (!root.ok) return root;
  const detected = await detectSiteAt(ctx, root.absolute, root.normalized);
  if (!detected)
    return {
      ok: false as const,
      reason: `not a detected app: ${root.normalized}. Add index.html, package.json, dohc.json, or app.publish.json, or call dohc_create_app.`,
    };
  const { site: app } = detected;

  const checks: SiteCheck[] = [];
  checks.push({
    name: "detected-app",
    ok: true,
    path: root.normalized,
    message: `${app.kind} app detected with ${app.confidence} confidence.`,
  });
  for (const diagnostic of app.diagnostics) {
    checks.push({
      name: diagnostic.code,
      ok: diagnostic.severity !== "error",
      path: diagnostic.path,
      message: diagnostic.message,
    });
  }

  const manifestPath = join(root.absolute, "app.publish.json");
  const manifest = (await lstat(manifestPath).catch(() => null))?.isFile()
    ? await readJsonDetailed<{ entryPath?: unknown; version?: unknown }>(manifestPath)
    : null;
  const versionError =
    manifest?.ok && isRecord(manifest.value)
      ? appPublishVersionError(manifest.value.version, root.normalized)
      : null;
  if (versionError)
    checks.push({
      name: "app-version",
      ok: false,
      path: posix.join(root.normalized, "app.publish.json"),
      message: versionError,
    });
  const entryPath =
    app.entry ??
    (manifest?.ok && isRecord(manifest.value) && typeof manifest.value.entryPath === "string"
      ? posix.normalize(relativeJoin(root.normalized, manifest.value.entryPath))
      : undefined);
  if (entryPath) {
    const entry = await safeResolve(ctx, entryPath, "read");
    const exists = entry.ok && Boolean((await lstat(entry.absolute).catch(() => null))?.isFile());
    checks.push({
      name: "entry-file",
      ok: exists,
      path: entryPath,
      message: exists ? "Entry file exists." : "Entry file is missing.",
    });
  } else if (!app.scripts.dev && !app.scripts.start && !app.scripts.build) {
    checks.push({
      name: "entry-or-script",
      ok: false,
      path: root.normalized,
      message: "App needs an index.html entry, an app.publish.json entryPath, or a package script.",
    });
  }

  const ok = checks.every((check) => check.ok);
  return { ok, app, checks };
}

// A visible user database under both spellings. The strategy is read off the
// name, so an alias carries its own: `records.sqlite -> notes/data.sqlite-wal`
// spells a database while the bytes are a sidecar. Both names must qualify.
function isVisibleDatabase(resolved: { normalized: string; realRelative: string }): boolean {
  return (
    databaseSyncStrategy(resolved.normalized) === "operation-log" &&
    databaseSyncStrategy(resolved.realRelative) === "operation-log"
  );
}

// Imports a delimited/structured source into a new visible.sqlite, written
// safely under the root. Refuses a hidden-internal (.dohc) or sidecar target —
// only a visible user database is a valid import destination.
export async function importData(
  ctx: ToolContext,
  args: { sourcePath: string; databasePath: string; tableName: string },
  agent?: string,
) {
  const sourceRel = await safeResolve(ctx, args.sourcePath, "read");
  if (!sourceRel.ok) return { ok: false as const, reason: sourceRel.reason };
  // Same secret floor as read/search: an import is a read of the source,
  // and importing a secret-classified file (".env.csv", mounted or local)
  // into a visible database would launder its contents past the denial.
  if (isSecretResolvedPath(sourceRel)) {
    return { ok: false as const, reason: SECRET_READ_DENIED_REASON };
  }
  const dbRel = await safeResolve(ctx, args.databasePath);
  if (!dbRel.ok) return { ok: false as const, reason: dbRel.reason };
  if (!isVisibleDatabase(dbRel)) {
    return {
      ok: false as const,
      reason: `not a visible database target: ${args.databasePath}. Use a workspace-relative .sqlite path outside .dohc (for example, data/records.sqlite).`,
    };
  }

  const body = await readFile(sourceRel.absolute, "utf8");
  const { createSqliteEngine } = await import("@dohc/sqlite-worker");
  const engine = await createSqliteEngine();
  const result = await engine.materializeImport({
    name: args.sourcePath,
    mediaType: mediaTypeForPath(args.sourcePath) ?? "text/plain",
    body,
    tableName: args.tableName,
  });
  if (!result.ok) return { ok: false as const, reason: `${result.code}: ${result.message}` };

  const written = await requestCli(ctx, "fileWrite", {
    files: [
      { path: dbRel.normalized, contentBase64: result.bytes.toString("base64"), createOnly: true },
    ],
    agent,
    requestId: randomUUID(),
  });
  if (!written.ok) return written;
  return {
    ok: true as const,
    path: dbRel.normalized,
    tableName: result.tableName,
    rowCount: result.rowCount,
  };
}

const MAX_QUERY_ROWS = 1000;

// Opens a visible database READ-ONLY and returns a bounded row window. Only a
// single read-only SELECT is honored; anything else is refused.
export async function queryDatabase(ctx: ToolContext, args: { databasePath: string; sql: string }) {
  // Registered read-only (SELECT enforcement below): a mounted share's
  // database is queryable like any other readable file.
  const dbRel = await safeResolve(ctx, args.databasePath, "read");
  if (!dbRel.ok) return { ok: false as const, reason: dbRel.reason };
  // Secret floor before any bytes open: a secret-classified database name
  // (".env.sqlite", mounted or local) is denied like any other secret read.
  if (isSecretResolvedPath(dbRel)) {
    return { ok: false as const, reason: SECRET_READ_DENIED_REASON };
  }
  // Only a visible user database (parity with import_data): never a sidecar,
  // hidden internal, or a non-db file that merely contains SQLite bytes.
  if (!isVisibleDatabase(dbRel)) {
    return {
      ok: false as const,
      reason: `not a visible database: ${args.databasePath}. Pass a workspace-relative .sqlite file outside .dohc (not a sidecar such as -wal or -shm).`,
    };
  }
  if (!isReadOnlySelect(args.sql)) {
    return {
      ok: false as const,
      reason:
        "only a single read-only SELECT is allowed. Remove extra statements or write clauses (INSERT, UPDATE, DELETE, PRAGMA).",
    };
  }
  const { DatabaseSync } = nodeSqlite();
  const db = new DatabaseSync(dbRel.absolute, { readOnly: true });
  try {
    // Bound the work the DB does, not just the result we keep: wrap the SELECT
    // so SQLite stops after MAX_QUERY_ROWS rather than materializing a huge or
    // unbounded result (e.g. a giant join or randomblob) before we slice.
    const bounded = `select * from (${stripTrailingSemicolon(args.sql)}) limit ${MAX_QUERY_ROWS}`;
    const rows = db.prepare(bounded).all();
    return { ok: true as const, rows };
  } catch (cause) {
    return { ok: false as const, reason: cause instanceof Error ? cause.message : "query failed" };
  } finally {
    db.close();
  }
}

function stripTrailingSemicolon(sql: string): string {
  const trimmed = sql.trim();
  return trimmed.endsWith(";") ? trimmed.slice(0, -1) : trimmed;
}

function isReadOnlySelect(sql: string): boolean {
  const trimmed = sql.trim();
  if (!/^select\b/i.test(trimmed)) return false;
  return !stripTrailingSemicolon(trimmed).includes(";");
}

// --- desktop-owned history and Chats ---------------------------------------
//
// MCP is a separate process and never opens the daemon-owned engine database.
// The desktop is the sole writer and applies workspace authorization plus chat
// identity before dispatching these CLI verbs.

export const DOHC_TRANSPORT_UNAVAILABLE_REASON =
  "dohc is not running. Open the dohc desktop app and keep this workspace open, then try again.";

export const FILE_WRITE_UNAVAILABLE_REASON =
  "dohc is not running. Open dohc to write through it, or write the file yourself. History will record that write without your name.";
export const FILE_MOVE_UNAVAILABLE_REASON =
  "dohc is not running. Open dohc to move through it, or move the file yourself. History will record that move without your name.";
export const FILE_DELETE_UNAVAILABLE_REASON =
  "dohc is not running. Open dohc to delete through it, or delete the file yourself. History will record that delete without your name.";
const FILE_UNAVAILABLE_REASONS: Partial<Record<CliVerb, string>> = {
  fileWrite: FILE_WRITE_UNAVAILABLE_REASON,
  fileDuplicate: "dohc is not running. Open dohc to duplicate this file.",
  fileMove: FILE_MOVE_UNAVAILABLE_REASON,
  fileDelete: FILE_DELETE_UNAVAILABLE_REASON,
};

function cliFailureReason(error: unknown, verb: CliVerb): string {
  if (error instanceof DohcCliError && error.message === "desktop app not running") {
    return FILE_UNAVAILABLE_REASONS[verb] ?? DOHC_TRANSPORT_UNAVAILABLE_REASON;
  }
  return failureReason(error, DOHC_TRANSPORT_UNAVAILABLE_REASON);
}

type CliToolArgs<Args> = Args extends unknown ? Omit<Args, "cwd" | "actor" | "agentId"> : never;

async function requestCli<Verb extends CliVerb>(
  ctx: ToolContext,
  verb: Verb,
  args: CliToolArgs<Extract<CliRequestWithoutToken, { verb: Verb }>["args"]>,
  signal?: AbortSignal,
): Promise<CliResultByVerb[Verb] | { ok: false; reason: string }> {
  const request = {
    protocolVersion: CLI_PROTOCOL_VERSION,
    door: "mcp",
    verb,
    args: {
      cwd: ctx.root,
      actor: "agent" as const,
      ...args,
      // The server's own agent id; no tool input replaces it.
      ...(ctx.agentId === undefined ? {} : { agentId: ctx.agentId }),
    },
  } as unknown as Extract<CliRequestWithoutToken, { verb: Verb }>;
  try {
    if (ctx.request)
      return parseCliResult(
        verb,
        await (signal ? ctx.request(request, { signal }) : ctx.request(request)),
      );
    return await sendCliRequest(request, { stateDir: ctx.home, ...(signal ? { signal } : {}) });
  } catch (error) {
    return { ok: false as const, reason: cliFailureReason(error, verb) };
  }
}

export async function requestDeclaredTool(ctx: ToolContext, tool: DeclaredTool, input: unknown) {
  const { cli, input: schema } = DECLARED_TOOLS[tool];
  return requestCli(ctx, cli.verb, schema.parse(input));
}

// How a tool with its own input becomes its socket verb's input, and how the
// verb's answer becomes the tool's when they differ. The type requires an entry
// for each such tool.
const WRITE_TOOL_SHAPES: {
  readonly [Tool in OwnInputTool]: {
    readonly toSocket: (
      args: z.output<NonNullable<ToolWriteOf<Tool>["mcp"]["input"]>>,
    ) => z.input<ToolWriteOf<Tool>["socket"]["input"]>;
    readonly fromSocket?: (
      result: z.output<ToolWriteOf<Tool>["socket"]["result"]>,
    ) => Record<string, unknown>;
  };
} = {
  // The desktop runs it only for someone who may post in the conversation, and
  // a run only in its own workspace.
  dohc_retry_chat_run: {
    toSocket: ({ threadId }) => ({ thread: threadId }),
    fromSocket: (result) =>
      result.ok ? { ...result, threadId: engineThreadId(result.threadId) } : result,
  },
  dohc_restore_protected_copy: { toSocket: ({ id }) => ({ id }) },
  dohc_apply_automation_change: {
    toSocket: ({ collectionPath, ...change }) => ({ path: collectionPath, ...change }),
  },
};

// Sends a declared write's tool call as its socket verb, with the run's id
// when the declaration lets a request name its run. A path the socket rebases
// is refused first when its symlink leads into a reserved area.
export async function requestDeclaredWriteTool(
  ctx: ToolContext,
  tool: DeclaredWriteTool,
  args: unknown,
): Promise<Record<string, unknown> | null> {
  const { socket } = DECLARED_WRITE_TOOLS[tool];
  const shape = Object.hasOwn(WRITE_TOOL_SHAPES, tool)
    ? (WRITE_TOOL_SHAPES[tool as OwnInputTool] as {
        toSocket: (args: unknown) => object;
        fromSocket?: (result: unknown) => Record<string, unknown>;
      })
    : undefined;
  let input = shape ? shape.toSocket(args) : (args as object);
  if (socket.admission.paths === "rebases-path") {
    const resolved = await safeResolve(ctx, (input as { path: string }).path, "write");
    if (!resolved.ok) return { ok: false, reason: resolved.reason };
    input = { ...input, path: resolved.normalized };
  }
  const namesRun = socket.admission.run === "may-name-its-run" && ctx.runId !== undefined;
  const result = (await requestCli(ctx, socket.verb, {
    ...(namesRun ? { runId: ctx.runId } : {}),
    ...input,
  } as never)) as Record<string, unknown> | null;
  return shape?.fromSocket ? shape.fromSocket(result) : result;
}

export async function readOperation(
  ctx: ToolContext,
  args: { operationId: string; cursor?: string },
) {
  if (ctx.shareAccess !== undefined)
    return {
      ok: false as const,
      reason: "History operations require the owning workspace. Open it to continue.",
    };
  if (!HistoryOperationId.safeParse(args.operationId).success)
    return {
      ok: false as const,
      reason: "Use an operation id from history list: dohc-operation: followed by a UUID.",
    };
  return requestCli(ctx, "historyOperation", args);
}
export async function undoOperation(
  ctx: ToolContext,
  args: { operationId: string },
  agent?: string,
) {
  if (ctx.shareAccess !== undefined)
    return {
      ok: false as const,
      reason: "History operations require the owning workspace. Open it to continue.",
    };
  if (!HistoryOperationId.safeParse(args.operationId).success)
    return {
      ok: false as const,
      reason: "Use an operation id from history list: dohc-operation: followed by a UUID.",
    };
  return requestCli(ctx, "historyUndo", {
    operationId: args.operationId,
    ...(agent ? { agent } : {}),
  });
}

// The versions menu's reads. Owner workspace only; files History does not
// track and secret files are left out.
export async function listVersions(ctx: ToolContext, args?: { includeArchived?: boolean }) {
  return requestCli(ctx, "versionList", args?.includeArchived ? { includeArchived: true } : {});
}
export async function compareVersion(
  ctx: ToolContext,
  args: { version: string; afterPath?: string },
) {
  return requestCli(ctx, "versionCompare", args);
}
export async function listVersionConflicts(ctx: ToolContext, args: { afterConflictId?: string }) {
  return requestCli(ctx, "versionConflicts", args);
}
// The versions menu's changes. Each first saves the edits open in dohc.
export async function createVersion(ctx: ToolContext, args: { name: string }) {
  return requestCli(ctx, "versionCreate", args);
}
export async function switchVersion(ctx: ToolContext, args: { version: string }) {
  return requestCli(ctx, "versionSwitch", args);
}
export async function mergeVersion(ctx: ToolContext, args: { version: string }) {
  return requestCli(ctx, "versionMerge", args);
}
export async function updateVersion(ctx: ToolContext, args: { version: string }) {
  return requestCli(ctx, "versionUpdate", args);
}
export async function archiveVersion(
  ctx: ToolContext,
  args: { version: string; restore?: boolean },
) {
  return requestCli(ctx, "versionArchive", {
    version: args.version,
    restore: args.restore ?? false,
  });
}
export async function resolveVersionConflict(
  ctx: ToolContext,
  args: { conflictId: string; resolution: VersionResolution },
) {
  return requestCli(ctx, "versionResolve", args);
}

function formatRequestValidationError(error: z.ZodError, prefix: string, fallback: string): string {
  const details = error.issues
    .slice(0, 3)
    .map((issue) => {
      const path = issue.path.map(String).join(".");
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .filter((entry) => entry.length > 0);
  if (details.length === 0) return fallback;
  return `${prefix}: ${details.join("; ")}`;
}

export async function getShareCopyDetails(ctx: ToolContext, input: unknown) {
  if (ctx.shareAccess !== undefined)
    return { ok: false as const, reason: "Share copy details require the owning workspace." };
  const parsed = ShareCopyInput.safeParse(input);
  if (!parsed.success)
    return {
      ok: false as const,
      reason: formatRequestValidationError(
        parsed.error,
        "Invalid share copy request",
        "Invalid share copy request.",
      ),
    };
  return requestCli(ctx, "shareCopy", parsed.data);
}

// The Share dialog's Agents list and Disconnect. The desktop names the
// workspace; the caller names only the link and the connection.
export async function listLinkAgents(ctx: ToolContext, input: unknown) {
  if (ctx.shareAccess !== undefined)
    return { ok: false as const, reason: "Open the owning workspace to list a link's agents." };
  const parsed = ShareLinkAgentsInput.safeParse(input);
  if (!parsed.success)
    return {
      ok: false as const,
      reason: formatRequestValidationError(
        parsed.error,
        "Invalid link agents request",
        "Invalid link agents request.",
      ),
    };
  return requestCli(ctx, "shareAgents", parsed.data);
}

export async function disconnectLinkAgent(ctx: ToolContext, input: unknown) {
  if (ctx.shareAccess !== undefined)
    return {
      ok: false as const,
      reason: "Open the owning workspace to disconnect a link's agent.",
    };
  const parsed = ShareLinkAgentDisconnectInput.safeParse(input);
  if (!parsed.success)
    return {
      ok: false as const,
      reason: formatRequestValidationError(
        parsed.error,
        "Invalid disconnect request",
        "Invalid disconnect request.",
      ),
    };
  return requestCli(ctx, "shareDisconnect", parsed.data);
}

// Share a canvas, change a share's level, or end it. The desktop fills in
// the canvas folder, Room, title and list rules; the caller names none of them.
const SHARE_TOOLS = {
  shareCanvas: ShareCanvasInput,
  shareLevel: ShareLevelInput,
  shareEnd: ShareGrantInput,
} as const;
export async function changeShare(
  ctx: ToolContext,
  verb: keyof typeof SHARE_TOOLS,
  input: unknown,
) {
  if (ctx.shareAccess !== undefined)
    return { ok: false as const, reason: "Open the original workspace to change its shares." };
  const parsed = SHARE_TOOLS[verb].safeParse(input);
  if (!parsed.success)
    return {
      ok: false as const,
      reason: formatRequestValidationError(
        parsed.error,
        "Invalid share request",
        "Invalid share request.",
      ),
    };
  return requestCli(ctx, verb, parsed.data);
}

/** Publication uses the same owner-local attachment as the CLI. */
export async function publishApp(ctx: ToolContext, input: unknown) {
  const parsed = OwnerAppPublicationRequest.safeParse(input);
  if (!parsed.success)
    return {
      ok: false as const,
      reason: formatRequestValidationError(
        parsed.error,
        "Invalid app publication request",
        "Invalid app publication request.",
      ),
    };
  if (ctx.shareAccess !== undefined && !PERSONAL_APP_ACTIONS.has(parsed.data.action))
    return { ok: false as const, reason: "App publication requires the owning workspace." };
  return requestCli(ctx, "appPublication", { request: parsed.data });
}

// The Members page for agents, in a workspace the person owns or joined.
// The socket tells a joined workspace from any other share view, the desktop
// names the workspace and the account, and the relay decides.
export async function members(ctx: ToolContext, input: unknown) {
  const parsed = AgentMembersRequest.safeParse(input);
  if (!parsed.success)
    return {
      ok: false as const,
      reason: parsed.error.issues[0]?.message ?? "Invalid members request.",
    };
  return requestCli(ctx, "members", { request: parsed.data });
}

/** Dataset authority comes from the owning desktop attachment. A joined workspace sends only an Admin's grants and defaults, which the relay checks. */
export async function dataset(ctx: ToolContext, input: unknown, signal?: AbortSignal) {
  const parsed = (
    ctx.shareAccess === undefined
      ? DatasetRequest
      : input && typeof input === "object" && "datasetId" in input
        ? ReceivedListRequest
        : DatasetAdminRequest
  ).safeParse(input);
  if (!parsed.success) {
    const datasetPathIssue = parsed.error.issues.find(
      (issue) => issue.path[0] === "datasetPath" && issue.code === "custom",
    );
    return {
      ok: false as const,
      reason:
        datasetPathIssue?.message ??
        formatRequestValidationError(
          parsed.error,
          "Invalid Collection request",
          "Invalid Collection request. Use a supported action and its required fields.",
        ),
    };
  }
  if (parsed.data.action === "prepareRecovery" && !parsed.data.sourcePath)
    return {
      ok: false as const,
      reason: "Collection recovery requires an explicit sourcePath ending in .dohc-recovery.",
    };
  if (parsed.data.action === "export" && !parsed.data.savePath)
    return {
      ok: false as const,
      reason:
        "Collection export requires an explicit absolute savePath outside the workspace ending in .dohc-recovery.",
    };
  return requestCli(
    ctx,
    "dataset",
    { request: parsed.data },
    parsed.data.action === "upload" ? signal : undefined,
  );
}

export async function waitForMessages(
  ctx: ToolContext,
  args: Omit<
    Extract<CliRequestWithoutToken, { verb: "watch" }>["args"],
    "cwd" | "actor" | "agentId"
  >,
  signal?: AbortSignal,
) {
  if (ctx.shareAccess !== undefined)
    return { ok: false as const, reason: "Chat waits require the owning workspace." };
  const result = await requestCli(ctx, "watch", args, signal);
  if ("ok" in result) return result;
  return {
    ...result,
    messages: result.messages.map((message) => ({
      ...message,
      threadId: engineThreadId(message.threadId),
      messageId: engineMessageId(message.messageId),
      group: { ...message.group, id: engineGroupId(message.group.id) },
    })),
  };
}

export async function listFileChats(ctx: ToolContext, args: { path: string }) {
  return requestCli(ctx, "fileChats", args);
}

export async function readChat(
  ctx: ToolContext,
  args: {
    threadId?: string;
    group?: string;
    before?: CliStreamPosition;
    limit?: number;
  },
) {
  const { threadId, group, before, limit } = args;
  if (
    threadId !== undefined &&
    group === undefined &&
    before === undefined &&
    limit === undefined
  ) {
    return requestCli(ctx, "chat", { threadId: engineThreadId(threadId) });
  }
  if (group !== undefined && threadId === undefined) {
    return requestCli(ctx, "chat", {
      group,
      ...(before ? { before } : {}),
      ...(limit ? { limit } : {}),
    });
  }
  return {
    ok: false as const,
    reason: "Pass a threadId to read a thread, or a group to read its stream.",
  };
}

export function placeWidget(
  ctx: ToolContext,
  args: { reference: string } & Pick<
    z.output<typeof CanvasUpdateInput>,
    "canvas" | "view" | "bounds"
  >,
) {
  return requestCli(ctx, "canvasPlace", args);
}

// Each dohc_browser_* tool is one action of the browser verb. Cancelling the tool call stops the action.
export async function browser(ctx: ToolContext, request: BrowserRequest, signal?: AbortSignal) {
  const parsed = BrowserRequest.safeParse(request);
  if (!parsed.success)
    return { ok: false as const, reason: parsed.error.issues[0]?.message ?? "Invalid request." };
  return requestCli(ctx, "browser", { request: parsed.data }, signal);
}

// A link to put in a chat message, for exactly one of a chat, thread, message, or path.
export async function makeLink(
  ctx: ToolContext,
  args: {
    group?: string;
    thread?: string;
    message?: string;
    path?: string;
    recordId?: string | number;
    tableId?: string;
  },
) {
  const given = (["group", "thread", "message", "path"] as const).filter(
    (kind) => args[kind] !== undefined,
  );
  if (given.length !== 1)
    return { ok: false as const, reason: "Pass exactly one of group, thread, message, and path." };
  const kind = given[0]!;
  const { recordId, tableId } = args;
  if (kind !== "path" && (recordId !== undefined || tableId !== undefined))
    return { ok: false as const, reason: "Give a Collection path with recordId or tableId." };
  const value = args[kind]!;
  const target =
    kind === "group"
      ? { kind, group: value }
      : kind === "thread"
        ? { kind, thread: value }
        : kind === "message"
          ? { kind, message: value }
          : {
              kind,
              path: value,
              ...(recordId !== undefined ? { recordId } : {}),
              ...(tableId !== undefined ? { tableId } : {}),
            };
  return requestCli(ctx, "link", { target });
}

// Group discovery for agents: names, slugs, kinds, and each group's
// threads (id + display title) so a follow-up reply/read has real ids to
// target. Writable MCP profiles ensure the workspace's default "general"
// group on first use — the same rule the desktop applies. Read-only shared
// views list only existing groups so discovery never creates durable state.
export async function listGroups(ctx: ToolContext) {
  return requestCli(ctx, "groupsFull", {});
}

// New group, as a person makes one: the group and its folder. A taken name
// is refused; dohc_list_groups finds the group that has it.
export async function createGroup(
  ctx: ToolContext,
  args: {
    name: string;
    purpose?: string;
    type?: "posts" | "chat" | "both";
    level?: "comment" | "view" | "none";
  },
) {
  const result = await requestCli(ctx, "groupCreate", args);
  if ("ok" in result) return result;
  return { ok: true as const, group: { ...result.group, id: engineGroupId(result.group.id) } };
}

// Canonical chat verbs return CLI handles. MCP reads use engine ids, so
// convert write results before returning them to the client.
function engineId(id: string, handlePrefix: string, enginePrefix: string): string {
  return id.startsWith(handlePrefix) ? `${enginePrefix}${id.slice(handlePrefix.length)}` : id;
}

const engineGroupId = (id: string) => engineId(id, "ch_", "channel-");
const engineThreadId = (id: string) => engineId(id, "th_", "thread-");
const engineMessageId = (id: string) => engineId(id, "msg_", "message-");

interface ChatWriteInput {
  body: string;
  // Workspace-relative paths of tracked files to attach.
  attachments?: string[];
  needsDecision?: boolean;
  // A poll's choices; implies a decision. A choice may carry a short
  // explanation shown under it.
  options?: (string | { label: string; detail?: string })[];
  // Links the message to a local agent run for provenance.
  runId?: string;
  // What the agent reports about work it does outside dohc.
  work?: CliWorkReport;
}

// What an agent reports about itself. The product and version come from its
// MCP client's handshake, preferring the client's display title to its name;
// the model is what the agent states. A part with a control character, or
// with no text, is unknown, and dohc never fills in a guess.
export function reportedAgent(
  client: { name?: unknown; title?: unknown; version?: unknown } | undefined,
  model: string | undefined,
): CliReportedAgent | undefined {
  const part = (value: unknown): string | undefined => {
    if (typeof value !== "string" || /\p{Cc}/u.test(value)) return undefined;
    let capped = "";
    for (const char of value.trim()) {
      if (capped.length + char.length > MAX_REPORTED_AGENT_CHARS) break;
      capped += char;
    }
    capped = capped.trimEnd();
    return reportedAgentPartSchema.safeParse(capped).success ? capped : undefined;
  };
  const product = part(client?.title) ?? part(client?.name);
  const version = product === undefined ? undefined : part(client?.version);
  const stated = part(model);
  if (product === undefined && stated === undefined) return undefined;
  return {
    ...(product !== undefined ? { product } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(stated !== undefined ? { model: stated } : {}),
  };
}

function pollArgs(options: ChatWriteInput["options"]) {
  if (options === undefined) return {};
  const labels = options.map((option) => (typeof option === "string" ? option : option.label));
  const details = options.map((option) =>
    typeof option === "string" ? null : (option.detail ?? null),
  );
  return {
    options: labels,
    ...(details.some((detail) => detail !== null) ? { optionDetails: details } : {}),
  };
}

function chatWriteArgs(
  ctx: ToolContext,
  input: ChatWriteInput,
  reported: CliReportedAgent | undefined,
) {
  // The run this server works for wins over a run the caller names.
  const runId = ctx.runId ?? input.runId;
  return {
    ...(runId !== undefined ? { runId } : {}),
    ...(reported !== undefined ? { reported } : {}),
    attachments: input.attachments ?? [],
    needsDecision: Boolean(input.needsDecision || input.options?.length),
    ...pollArgs(input.options),
    ...(input.work !== undefined ? { work: input.work } : {}),
    body: input.body,
  };
}

// Start a chat in a group AS THE AGENT. `group` accepts a group id or
// a name/slug ("general", "#general", "Client ACME"). No title is required:
// untitled chats display their first-message snippet.
export async function startGroupChat(
  ctx: ToolContext,
  args: ChatWriteInput & { group: string; title?: string },
  agent?: string,
  reported?: CliReportedAgent,
) {
  const result = await requestCli(ctx, "post", {
    group: args.group,
    ...(args.title !== undefined ? { title: args.title } : {}),
    ...chatWriteArgs(ctx, args, reported),
    ...(agent === undefined ? {} : { agent }),
  });
  if ("ok" in result) return result;
  return {
    ok: true as const,
    group: {
      id: engineGroupId(result.group.id),
      slug: result.group.slug,
      kind: result.group.kind,
    },
    threadId: engineThreadId(result.threadId),
    messageId: engineMessageId(result.messageId),
    title: result.title,
    ...(result.warning !== undefined ? { warning: result.warning } : {}),
  };
}

// Reply in a chat thread AS THE AGENT. `to`, `resolve`, and `choose` take
// message ids from dohc_read_chat; `resolve` closes that open decision with
// this reply. A poll requires `choose` to name one of its options.
export async function replyToChat(
  ctx: ToolContext,
  args: ChatWriteInput & {
    threadId: string;
    to?: string;
    resolve?: string;
    choose?: string;
    canvasTitle?: string;
  },
  agent?: string,
  reported?: CliReportedAgent,
) {
  const result = await requestCli(ctx, "reply", {
    thread: args.threadId,
    ...(args.to !== undefined ? { to: args.to } : {}),
    ...(args.resolve !== undefined ? { resolve: args.resolve } : {}),
    ...(args.choose !== undefined ? { choose: args.choose } : {}),
    ...(args.canvasTitle ? { canvasTitle: args.canvasTitle } : {}),
    ...chatWriteArgs(ctx, args, reported),
    ...(agent === undefined ? {} : { agent }),
  });
  if ("ok" in result) return result;
  return {
    ok: true as const,
    threadId: engineThreadId(result.threadId),
    messageId: engineMessageId(result.messageId),
    ...(result.parentMessageId !== undefined
      ? { parentMessageId: engineMessageId(result.parentMessageId) }
      : {}),
    ...(result.resolvedMessageId !== undefined
      ? { resolvedMessageId: engineMessageId(result.resolvedMessageId) }
      : {}),
    ...(result.warning !== undefined ? { warning: result.warning } : {}),
  };
}

// Set the agent's reaction on a message. The state is named, so a retry changes nothing.
export async function reactToChat(
  ctx: ToolContext,
  args: { messageId: string; emoji: string; state: "added" | "removed" },
  agent?: string,
) {
  const result = await requestCli(ctx, "react", {
    ...(ctx.runId !== undefined ? { runId: ctx.runId } : {}),
    message: args.messageId,
    emoji: args.emoji,
    state: args.state,
    ...(agent === undefined ? {} : { agent }),
  });
  if ("ok" in result) return result;
  return {
    ok: true as const,
    threadId: engineThreadId(result.threadId),
    messageId: engineMessageId(result.messageId),
    emoji: result.emoji,
    state: result.state,
  };
}

// End an automation's run with nothing to report. It posts no message, and
// the run ends without a failure.
export async function reportNothing(ctx: ToolContext, args: { threadId: string; runId?: string }) {
  // The run this server works for wins over a run the caller names.
  const runId = ctx.runId ?? args.runId;
  const result = await requestCli(ctx, "nothingToReport", {
    thread: args.threadId,
    ...(runId !== undefined ? { runId } : {}),
  });
  if ("ok" in result) return result;
  return {
    ok: true as const,
    threadId: engineThreadId(result.threadId),
    nothingToReport: true as const,
  };
}

// --- collections ------------------------------------------------------------
//
// Collection reads and writes cross the same desktop CLI hop as chats: the
// desktop owns workspace authorization, identity, and the collection write
// seam, and record history attributes agent writes. Every path argument is
// contained here first (read mode for reads, write mode for writes — a
// mounted share stays readable and never writable). Field values travel in
// the engine wire's JSON encoding: an integer outside the safe double range
// rides a `$dohcInt64` marker object.

// The agent-facing shapes are validated against the CLI protocol's own
// bounded schemas so a refusal names the broken argument instead of failing
// as an opaque invalid request desktop-side.
function parsedCollectionArg<Schema extends z.ZodType>(
  schema: Schema,
  value: unknown,
  label: string,
): { ok: true; value: z.infer<Schema> } | { ok: false; reason: string } {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const at = issue && issue.path.length > 0 ? ` at ${issue.path.join(".")}` : "";
    return {
      ok: false,
      reason: `invalid ${label}${at}: ${issue?.message ?? "unrecognized shape"}`,
    };
  }
  return { ok: true, value: parsed.data as z.infer<Schema> };
}

export async function queryCollection(
  ctx: ToolContext,
  args: {
    collectionPath: string;
    filter?: unknown;
    sort?: Array<{ field: string; direction: "asc" | "desc" }>;
    groupBy?: string;
    resolveRelations?: boolean;
    limit?: number;
    cursor?: unknown;
  },
) {
  const resolved = await safeResolve(ctx, args.collectionPath, "read");
  if (!resolved.ok) return { ok: false as const, reason: resolved.reason };
  const filter =
    args.filter === undefined
      ? undefined
      : parsedCollectionArg(collectionQueryFilterSchema, args.filter, "filter");
  if (filter && !filter.ok) return { ok: false as const, reason: filter.reason };
  const cursor =
    args.cursor === undefined
      ? undefined
      : parsedCollectionArg(collectionQueryCursorSchema, args.cursor, "cursor");
  if (cursor && !cursor.ok) return { ok: false as const, reason: cursor.reason };
  return requestCli(ctx, "collectionQuery", {
    collectionPath: resolved.normalized,
    ...(filter ? { filter: filter.value } : {}),
    ...(args.sort !== undefined ? { sort: args.sort } : {}),
    ...(args.groupBy !== undefined ? { groupBy: args.groupBy } : {}),
    ...(args.resolveRelations !== undefined ? { resolveRelations: args.resolveRelations } : {}),
    ...(args.limit !== undefined ? { limit: args.limit } : {}),
    ...(cursor ? { cursor: cursor.value } : {}),
  });
}

const DEFAULT_RECORD_HISTORY_LIMIT = 50;

export async function readRecord(
  ctx: ToolContext,
  args: {
    collectionPath: string;
    recordId: string;
    historyLimit?: number;
    beforeHistoryId?: number;
  },
) {
  const resolved = await safeResolve(ctx, args.collectionPath, "read");
  if (!resolved.ok) return { ok: false as const, reason: resolved.reason };
  return requestCli(ctx, "collectionRecord", {
    collectionPath: resolved.normalized,
    recordId: args.recordId,
    historyLimit: args.historyLimit ?? DEFAULT_RECORD_HISTORY_LIMIT,
    ...(args.beforeHistoryId !== undefined ? { beforeHistoryId: args.beforeHistoryId } : {}),
  });
}

export async function setRecordFields(
  ctx: ToolContext,
  args: { recordPath: string; fields: unknown },
  agent?: string,
) {
  const resolved = await safeResolve(ctx, args.recordPath, "write");
  if (!resolved.ok) return { ok: false as const, reason: resolved.reason };
  const fields = parsedCollectionArg(collectionSetFieldsFieldsSchema, args.fields, "fields");
  if (!fields.ok) return { ok: false as const, reason: fields.reason };
  return requestCli(ctx, "collectionSetFields", {
    agent,
    recordPath: resolved.normalized,
    fields: fields.value,
  });
}

export async function createRecord(
  ctx: ToolContext,
  args: { collectionPath: string; name: string; fields?: unknown; recordId?: string },
  agent?: string,
) {
  const resolved = await safeResolve(ctx, args.collectionPath, "write");
  if (!resolved.ok) return { ok: false as const, reason: resolved.reason };
  const fields = parsedCollectionArg(collectionCreateFieldsSchema, args.fields ?? {}, "fields");
  if (!fields.ok) return { ok: false as const, reason: fields.reason };
  return requestCli(ctx, "collectionCreateRecord", {
    agent,
    collectionPath: resolved.normalized,
    name: args.name,
    fields: fields.value,
    ...(args.recordId ? { recordId: args.recordId } : {}),
  });
}

// The person's Notices rows that open in this workspace, through the
// resolver the desktop's Open uses. Listing marks nothing read.
export async function listNotices(ctx: ToolContext) {
  return requestCli(ctx, "notices", {});
}

// Files dohc moved aside while it saved, because another program changed them
// meanwhile. The desktop shows each as a Notices row; an agent reads the same
// list and takes the same step.
export async function listKeptCopies(ctx: ToolContext) {
  return requestCli(ctx, "keptCopies", {});
}

export async function saveKeptCopy(ctx: ToolContext, args: { id: number }) {
  return requestCli(ctx, "saveKeptCopy", { id: args.id });
}

// A protected file's change a sync replaced, kept on this computer only.

export async function discardProtectedCopy(ctx: ToolContext, args: { id: string }) {
  return requestCli(ctx, "discardProtectedCopy", { id: args.id });
}

// A live document's edits the server refused, which dohc keeps on this
// computer. The desktop's Notices row offers these same steps, and
// dohc_workspace_status lists the documents as keptEdits.
export async function saveRecoveryCopy(
  ctx: ToolContext,
  args: { path: string; incident?: string },
) {
  const resolved = await safeResolve(ctx, args.path, "write");
  if (!resolved.ok) return { ok: false as const, reason: resolved.reason };
  return requestCli(ctx, "saveRecoveryCopy", {
    path: resolved.normalized,
    ...(args.incident === undefined ? {} : { incident: args.incident }),
  });
}

export async function retryKeptEdits(ctx: ToolContext, args: { path: string; incident: string }) {
  const resolved = await safeResolve(ctx, args.path, "write");
  if (!resolved.ok) return { ok: false as const, reason: resolved.reason };
  return requestCli(ctx, "retryKeptEdits", { path: resolved.normalized, incident: args.incident });
}

export async function keepOutsideChange(ctx: ToolContext, args: { path: string }) {
  const resolved = await safeResolve(ctx, args.path, "write");
  if (!resolved.ok) return { ok: false as const, reason: resolved.reason };
  return requestCli(ctx, "keepOutsideChange", { path: resolved.normalized });
}

export async function stopAgain(ctx: ToolContext, args: { path: string; incident: string }) {
  const resolved = await safeResolve(ctx, args.path, "write");
  if (!resolved.ok) return { ok: false as const, reason: resolved.reason };
  return requestCli(ctx, "stopAgain", { path: resolved.normalized, incident: args.incident });
}

// The Live documents list. The desktop names the workspace and refuses a
// shared view.
export async function listLiveDocuments(ctx: ToolContext, args: { cursor?: string }) {
  if (ctx.shareAccess !== undefined)
    return { ok: false as const, reason: "Open the owning workspace to list its live documents." };
  return requestCli(ctx, "liveDocuments", args.cursor === undefined ? {} : { cursor: args.cursor });
}

export async function stopLiveEditing(ctx: ToolContext, args: { path: string; objectId?: string }) {
  if (ctx.shareAccess !== undefined)
    return { ok: false as const, reason: "Open the owning workspace to stop live editing." };
  const resolved = await safeResolve(ctx, args.path, "write");
  if (!resolved.ok) return { ok: false as const, reason: resolved.reason };
  return requestCli(ctx, "liveStop", {
    path: resolved.normalized,
    ...(args.objectId === undefined ? {} : { objectId: args.objectId }),
  });
}

// Old file copies kept on a drive that cannot tell dohc whether a program
// still has one open. The desktop shows their count and size as one Notices
// row and deletes them after the same warning an agent accepts here.
export async function listRetainedCopies(ctx: ToolContext) {
  return requestCli(ctx, "retainedCopies", {});
}

export async function deleteRetainedCopies(
  ctx: ToolContext,
  args: { copies: { id: number; revision: number }[]; acceptLateWriteRisk: true },
) {
  return requestCli(ctx, "deleteRetainedCopies", {
    copies: args.copies,
    acceptLateWriteRisk: args.acceptLateWriteRisk,
  });
}

// An automation's runs, and Try again, through the desktop's Automations
// panel calls. An automation is named by its Collection's folder and its id
// in that Collection's automations.yaml.
export async function listAutomationRuns(
  ctx: ToolContext,
  args: { collectionPath: string; automation: string; page?: string; server?: boolean },
) {
  const resolved = await safeResolve(ctx, args.collectionPath, "read");
  if (!resolved.ok) return { ok: false as const, reason: resolved.reason };
  return requestCli(ctx, "automationRuns", {
    collectionPath: resolved.normalized,
    automation: args.automation,
    ...(args.page === undefined ? {} : { page: args.page }),
    ...(args.server ? { server: true } : {}),
  });
}

export async function listAutomations(ctx: ToolContext, args: { collectionPath: string }) {
  const resolved = await safeResolve(ctx, args.collectionPath, "read");
  if (!resolved.ok) return { ok: false as const, reason: resolved.reason };
  return requestCli(ctx, "automationList", { collectionPath: resolved.normalized });
}

export async function switchAutomation(
  ctx: ToolContext,
  args: {
    collectionPath: string;
    automation: string;
    enabled: boolean;
    expectedContentHash: string;
    reformat?: boolean;
    submitId: string;
  },
) {
  const resolved = await safeResolve(ctx, args.collectionPath, "read");
  if (!resolved.ok) return { ok: false as const, reason: resolved.reason };
  return requestCli(ctx, "automationSwitch", {
    ...args,
    collectionPath: resolved.normalized,
    reformat: args.reformat ?? false,
  });
}

export async function readAutomationRun(
  ctx: ToolContext,
  args: { collectionPath: string; automation: string; run: string; server?: boolean },
) {
  const resolved = await safeResolve(ctx, args.collectionPath, "read");
  if (!resolved.ok) return { ok: false as const, reason: resolved.reason };
  const { server, ...read } = args;
  return requestCli(ctx, "automationRun", {
    ...read,
    collectionPath: resolved.normalized,
    ...(server ? { server: true } : {}),
  });
}

export async function retryAutomationRun(
  ctx: ToolContext,
  args: { collectionPath: string; automation: string; run: string; startOver?: boolean },
) {
  // Try again changes records, so the path must clear the write rules.
  const resolved = await safeResolve(ctx, args.collectionPath, "write");
  if (!resolved.ok) return { ok: false as const, reason: resolved.reason };
  return requestCli(ctx, "automationRetry", {
    collectionPath: resolved.normalized,
    automation: args.automation,
    run: args.run,
    startOver: args.startOver ?? false,
  });
}

// The desktop checks current access and hosts shared Collection Buttons.
export async function inspectButtons(
  ctx: ToolContext,
  args: { collectionPath: string; table?: string },
) {
  const resolved = await safeResolve(ctx, args.collectionPath, "read");
  if (!resolved.ok) return { ok: false as const, reason: resolved.reason };
  if (isSharedWithMePath(resolved.normalized))
    return {
      ok: false as const,
      reason: "path rejected: a mounted share is not a Collection in this workspace",
    };
  return requestCli(ctx, "automationButtons", {
    collectionPath: resolved.normalized,
    ...(args.table === undefined ? {} : { table: args.table }),
  });
}

export async function pressButton(
  ctx: ToolContext,
  args: {
    collectionPath: string;
    button: string;
    recordId: string;
    table?: string;
    confirm?: string[];
    requestId?: string;
  },
) {
  const resolved = await safeResolve(ctx, args.collectionPath, "read");
  if (!resolved.ok) return { ok: false as const, reason: resolved.reason };
  if (isSharedWithMePath(resolved.normalized))
    return {
      ok: false as const,
      reason: "path rejected: a mounted share is not a Collection in this workspace",
    };
  return requestCli(ctx, "automationPress", {
    collectionPath: resolved.normalized,
    field: args.button,
    record: args.recordId,
    ...(args.table === undefined ? {} : { table: args.table }),
    confirm: args.confirm ?? [],
    ...(args.requestId === undefined ? {} : { requestId: args.requestId }),
  });
}

// Live documents change through the desktop, which applies an edit to the
// session an open editor holds. The path is checked here and again there.
export async function readDocument(ctx: ToolContext, args: { path: string }) {
  const resolved = await safeResolve(ctx, args.path, "read");
  if (!resolved.ok) return { ok: false as const, reason: resolved.reason };
  return requestCli(ctx, "documentRead", { path: resolved.normalized });
}

export async function heldNoteChange(
  ctx: ToolContext,
  args: { path: string; action: "review" | "drop" | "undo"; token?: string },
) {
  if (ctx.shareAccess !== undefined)
    return {
      ok: false as const,
      reason: "Only the local owner can drop held edits. Open the owning workspace.",
    };
  if (args.action !== "review" && !/^[0-9a-f]{64}$/u.test(args.token ?? "")) {
    return {
      ok: false as const,
      reason: "Review the held change first, then use its token for Drop or Undo.",
    };
  }
  const resolved = await safeResolve(ctx, args.path, "write");
  if (!resolved.ok) return { ok: false as const, reason: resolved.reason };
  return requestCli(
    ctx,
    "heldNoteChange",
    args.action === "review"
      ? { path: resolved.normalized, action: args.action }
      : { path: resolved.normalized, action: args.action, token: args.token ?? "" },
  );
}

export async function readHeldChange(ctx: ToolContext, args: { path: string }) {
  const resolved = await safeResolve(ctx, args.path, "read");
  if (!resolved.ok) return { ok: false as const, reason: resolved.reason };
  return requestCli(ctx, "documentHeld", { path: resolved.normalized });
}

export async function editDocument(
  ctx: ToolContext,
  args: {
    path: string;
    find?: string;
    replacement: string;
    requestId?: string;
    allowLossySourceSha256?: string;
  },
  agent: string | undefined,
) {
  const resolved = await safeResolve(ctx, args.path, "write");
  if (!resolved.ok) return { ok: false as const, reason: resolved.reason };
  const result = await requestCli(ctx, "documentEdit", {
    ...(args.allowLossySourceSha256 ? { allowLossySourceSha256: args.allowLossySourceSha256 } : {}),
    path: resolved.normalized,
    ...(args.find === undefined ? {} : { find: args.find }),
    replacement: args.replacement,
    ...(args.requestId === undefined ? {} : { requestId: args.requestId }),
    ...(agent === undefined ? {} : { agent }),
  });
  if (
    !result.ok &&
    !args.allowLossySourceSha256 &&
    result.reason.includes("without also changing parts it can't show")
  ) {
    return {
      ok: false as const,
      reason: `${result.reason} Or read its sha256 with dohc_read_file and retry dohc_edit_document with allowLossySourceSha256 to confirm rewriting it.`,
    };
  }
  return result;
}

export async function createDocument(
  ctx: ToolContext,
  args: { path: string; markdown?: string },
  agent: string | undefined,
) {
  const resolved = await safeResolve(ctx, args.path, "write");
  if (!resolved.ok) return { ok: false as const, reason: resolved.reason };
  return requestCli(ctx, "documentCreate", {
    path: resolved.normalized,
    markdown: args.markdown ?? "",
    ...(agent === undefined ? {} : { agent }),
  });
}

// A comment on a file is a chat linked to it, which the desktop starts the
// way a person's comment starts.
export async function startFileChat(
  ctx: ToolContext,
  args: { path: string; title: string; body: string; requestId?: string; runId?: string },
  agent: string | undefined,
  reported?: CliReportedAgent,
) {
  const resolved = await safeResolve(ctx, args.path, "read");
  if (!resolved.ok) return { ok: false as const, reason: resolved.reason };
  const runId = ctx.runId ?? args.runId;
  return requestCli(ctx, "fileChatStart", {
    ...args,
    ...(runId !== undefined ? { runId } : {}),
    path: resolved.normalized,
    ...(agent === undefined ? {} : { agent }),
    ...(reported === undefined ? {} : { reported }),
  });
}

export { safeResolve };
