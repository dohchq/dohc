import { z } from "zod";
import {
  SEARCH_EVENT_MAX_ENTRIES,
  SEARCH_EVENT_MAX_ID_CHARS,
  SEARCH_EVENT_MAX_NOTICE_CHARS,
  SEARCH_EVENT_MAX_PREVIEW_CHARS,
} from "../channels";
import type { OperationTable } from "../operationTable";
import { OPAQUE_ID, SAFE_RELATIVE_PATH, WORKSPACE_ID } from "./fields";

// Workspace content search. The renderer mints a bounded
// searchId per search; main spawns ripgrep rooted at the real workspace root
// and STREAMS batches back over the desktop:search-results event channel.
// SearchResultsEvent is parsed before send and again in the preload.
const SEARCH_ID = z.string().min(1).max(SEARCH_EVENT_MAX_ID_CHARS);

export const SearchResultsEventEntry = z
  .object({
    path: SAFE_RELATIVE_PATH,
    line: z.number().int().min(1),
    column: z.number().int().min(1),
    preview: z.string().max(SEARCH_EVENT_MAX_PREVIEW_CHARS),
    matchStart: z.number().int().nonnegative(),
    matchEnd: z.number().int().nonnegative(),
    surface: z.enum(["file", "chat"]).optional(),
    threadId: OPAQUE_ID.optional(),
    objectId: OPAQUE_ID.optional(),
    title: z.string().min(1).max(500).optional(),
  })
  .refine(
    (entry) => entry.matchEnd >= entry.matchStart && entry.matchEnd <= entry.preview.length,
    "match offsets must be ordered and inside the preview",
  );
export type SearchResultsEventEntry = z.infer<typeof SearchResultsEventEntry>;

export const SearchResultsEvent = z.object({
  searchId: SEARCH_ID,
  entries: z.array(SearchResultsEventEntry).max(SEARCH_EVENT_MAX_ENTRIES),
  done: z.boolean(),
  limitHit: z.boolean(),
  // A search that is fail-closed by a broken policy file (or otherwise paused)
  // carries a short notice so the panel can explain the empty result.
  notice: z.string().min(1).max(SEARCH_EVENT_MAX_NOTICE_CHARS).optional(),
});
export type SearchResultsEvent = z.infer<typeof SearchResultsEvent>;

export const WorkspaceSearchPayload = z.object({
  workspaceId: WORKSPACE_ID,
  searchId: SEARCH_ID,
  // Bounded like every IPC string: a pattern is a line of text, never a blob.
  query: z.string().min(1).max(1000),
  caseSensitive: z.boolean().optional(),
  wholeWord: z.boolean().optional(),
  regex: z.boolean().optional(),
  includeGlob: z.string().min(1).max(256).optional(),
  excludeGlob: z.string().min(1).max(256).optional(),
});
export type WorkspaceSearchPayload = z.infer<typeof WorkspaceSearchPayload>;

// Main classifies the daemon's typed refusal before Electron turns a rejected
// invoke into a message-only Error. The renderer receives this closed result,
// so retry behavior never depends on user-facing daemon copy.
export const WorkspaceSearchStartResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("accepted") }).strict(),
  z
    .object({
      status: z.literal("refused"),
      code: z.literal("workspace-updating"),
    })
    .strict(),
]);
export type WorkspaceSearchStartResult = z.infer<typeof WorkspaceSearchStartResult>;

export const CancelWorkspaceSearchPayload = z.object({
  searchId: SEARCH_ID,
});
export type CancelWorkspaceSearchPayload = z.infer<typeof CancelWorkspaceSearchPayload>;

// Workspace content search answers accepted once the rg child spawns, or a
// typed refusal while initial capture runs. Results stream separately through
// onSearchResults, and a new search cancels the previous one in main. The
// search's workspace operation outlives the answer, so the start handler holds
// that operation itself instead of taking the active-workspace guard.
export const workspaceSearchOperations = {
  searchWorkspace: {
    capabilityId: "search.start",
    scope: "workspace",
    handlerCheck: {
      check: "workspaceSearchHandlers.withWorkspaceOperation",
      reason: "The streaming operation outlives the initial reply.",
    },
    channel: "desktop:search-workspace",
    payload: WorkspaceSearchPayload,
    result: WorkspaceSearchStartResult,
    guard: "trusted-sender",
  },
  cancelWorkspaceSearch: {
    capabilityId: "search.cancel",
    scope: "workspace",
    handlerCheck: {
      check: "workspaceSearchHandlers.authorizeCancel + owner.cancel",
      reason: "Cancellation is bound to the sender and its search id.",
    },
    channel: "desktop:cancel-workspace-search",
    payload: CancelWorkspaceSearchPayload,
    guard: "trusted-sender",
  },
} satisfies OperationTable;
