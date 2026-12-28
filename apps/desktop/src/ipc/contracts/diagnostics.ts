import { z } from "zod";
import type { OperationTable } from "../operationTable";
import { WORKSPACE_ID } from "./fields";

// Offline copies of Collections that an account change could not remove, by
// the workspaces that hold them; whether dohc could not read its record of
// them; and whether it still owes a look in every workspace for them. Remove
// tries again and answers what is still left.
export const CollectionCopiesLeft = z.object({
  workspaces: z.array(z.string().min(1).max(4096)).max(1000),
  recordUnreadable: z.boolean(),
  sweepPending: z.boolean(),
});
export type CollectionCopiesLeft = z.infer<typeof CollectionCopiesLeft>;
export const CollectionCopiesLeftChangedEvent = z.undefined();
export const collectionCopiesLeftOperations = {
  readCollectionCopiesLeft: {
    capabilityId: "collection.copies.left.read",
    scope: "device",
    channel: "desktop:read-collection-copies-left",
    payload: z.object({}),
    result: CollectionCopiesLeft,
    guard: "trusted-sender",
  },
  removeCollectionCopiesLeft: {
    capabilityId: "collection.copies.left.remove",
    scope: "device",
    channel: "desktop:remove-collection-copies-left",
    payload: z.object({}),
    result: CollectionCopiesLeft,
    guard: "trusted-sender",
  },
} satisfies OperationTable;

// Crash reports. Main keeps each crash on this computer as plain text and
// sends nothing on its own. A report leaves only after the person confirms
// in main's own dialog, which names where it goes and can show the exact
// text. One report holds the problems recorded since the last send or
// dismiss.
export const CrashReportSource = z.enum(["main", "window", "gpu", "utility", "engine"]);
export type CrashReportSource = z.infer<typeof CrashReportSource>;
// Five problems of at most 6,000 characters each, with the header.
export const CRASH_REPORT_MAX_CHARS = 32_768;
export const CrashReportView = z.object({
  // Changes whenever the text does.
  revision: z.number().int().positive(),
  // The last problem in this text. Dismiss removes up to it, so a newer
  // problem stays.
  through: z.number().int().positive(),
  // The person read every problem in it, so its toast does not show again.
  // The row stays in Notices until Dismiss or Send.
  read: z.boolean(),
  // Where the newest problem happened. The notice names it.
  source: CrashReportSource,
  problems: z.number().int().positive(),
  atMs: z.number().int().nonnegative(),
  text: z.string().min(1).max(CRASH_REPORT_MAX_CHARS),
});
export type CrashReportView = z.infer<typeof CrashReportView>;
export const ReadCrashReportResult = z.object({
  report: CrashReportView.nullable(),
  // The host a sent report goes to. Null when this build has no report
  // server, so the notice offers only Copy report.
  sendTo: z.string().min(1).max(255).nullable(),
});
export type ReadCrashReportResult = z.infer<typeof ReadCrashReportResult>;
export const CrashReportChangedEvent = z.undefined();

export const crashReportOperations = {
  readCrashReport: {
    capabilityId: "crash.read",
    scope: "device",
    channel: "desktop:read-crash-report",
    payload: z.object({}),
    result: ReadCrashReportResult,
    guard: "trusted-sender",
  },
  dismissCrashReport: {
    capabilityId: "crash.dismiss",
    scope: "device",
    channel: "desktop:dismiss-crash-report",
    payload: z.object({ through: z.number().int().positive() }),
    guard: "trusted-sender",
  },
  // Closing the toast or reading the row. Main saves it, so the toast does
  // not show again after a restart.
  markCrashReportRead: {
    capabilityId: "crash.mark",
    scope: "device",
    channel: "desktop:mark-crash-report-read",
    payload: z.object({ through: z.number().int().positive() }),
    guard: "trusted-sender",
  },
  // Opens main's dialog. Sent is true only when the person confirmed there
  // and the server took the report.
  sendCrashReport: {
    capabilityId: "crash.send",
    scope: "device",
    channel: "desktop:send-crash-report",
    payload: z.object({}),
    result: z.object({ sent: z.boolean() }),
    guard: "trusted-sender",
  },
} satisfies OperationTable;

// A window left showing a workspace after Forget can no longer edit it.
// OpenElsewhere: another window shows that workspace now. Null for a window
// that shows its workspace as it is open now. Both rows read only the sending
// window's own session; the renderer names no workspace or window.
export const OldWindowState = z
  .strictObject({ workspaceId: WORKSPACE_ID, openElsewhere: z.boolean() })
  .nullable();
export type OldWindowState = z.infer<typeof OldWindowState>;
// A window's old window state may have changed: read it again.
export const OldWindowStateChangedEvent = z.undefined();
export const oldWindowOperations = {
  readOldWindowState: {
    capabilityId: "window.old.read",
    scope: "workspace",
    channel: "desktop:read-old-window-state",
    payload: z.strictObject({}),
    result: OldWindowState,
    guard: "trusted-sender",
    handlerCheck: {
      check: "rendererWorkspaceSessions.current(event.sender)",
      reason: "The handler reads only the sending window's own session.",
    },
  },
  // Brings the other window that shows the sending window's workspace to the
  // front. Opens no window, and does nothing when no other window shows it.
  goToWorkspaceWindow: {
    capabilityId: "window.old.go",
    scope: "workspace",
    channel: "desktop:go-to-workspace-window",
    payload: z.strictObject({}),
    guard: "trusted-sender",
    handlerCheck: {
      check: "rendererWorkspaceSessions.current(event.sender)",
      reason: "The handler finds the window from the sending window's own session.",
    },
  },
} as const satisfies OperationTable;

// Reports and diagnostics. Only main sends usage and error reports, and
// only when this build names a report service and the person's switches in
// Privacy allow it. Diagnostics stay on this computer unless the person
// copies them or saves them to a file.
export const DIAGNOSTICS_MAX_CHARS = 40_000;
export const ReportKinds = z.object({ usage: z.boolean(), errors: z.boolean() });
export type ReportKinds = z.infer<typeof ReportKinds>;
export const ReadDiagnosticsResult = z.object({
  text: z.string().min(1).max(DIAGNOSTICS_MAX_CHARS),
  // The report services this launch can send to.
  available: ReportKinds,
});
export type ReadDiagnosticsResult = z.infer<typeof ReadDiagnosticsResult>;
// An error a dohc window caught or did not catch. Main keeps the class only
// when it is on a known list and a frame only inside dohc's own code; the
// message never leaves the window.
export const RendererThrown = z.union([
  z.object({ name: z.string().max(100), stack: z.string().max(16_000) }),
  // A thrown value that is not an Error.
  z.object({
    type: z.enum([
      "string",
      "number",
      "bigint",
      "boolean",
      "symbol",
      "undefined",
      "object",
      "function",
    ]),
  }),
]);
export type RendererThrown = z.infer<typeof RendererThrown>;
export const RendererErrorPayload = z.object({
  origin: z.enum(["boundary", "uncaught", "rejection"]),
  error: RendererThrown,
});
export type RendererErrorPayload = z.infer<typeof RendererErrorPayload>;

export const reportingOperations = {
  readDiagnostics: {
    capabilityId: "diagnostics.read",
    scope: "device",
    channel: "desktop:read-diagnostics",
    payload: z.object({}),
    result: ReadDiagnosticsResult,
    guard: "trusted-sender",
  },
  // Main asks where to save, then writes the text it builds itself.
  saveDiagnostics: {
    capabilityId: "diagnostics.save",
    scope: "device",
    channel: "desktop:save-diagnostics",
    payload: z.object({}),
    result: z.object({ saved: z.boolean() }),
    guard: "trusted-sender",
  },
  // The reports a window must name in the notice before any leaves. None
  // means no notice is due. Asking changes nothing.
  readReportsNotice: {
    capabilityId: "reports.notice.read",
    scope: "device",
    channel: "desktop:read-reports-notice",
    payload: z.object({}),
    result: ReportKinds,
    guard: "trusted-sender",
  },
  // The window shows a notice that names these reports, so they may leave
  // from now on.
  acknowledgeReportsNotice: {
    capabilityId: "reports.notice.acknowledge",
    scope: "device",
    channel: "desktop:acknowledge-reports-notice",
    payload: ReportKinds,
    guard: "trusted-sender",
  },
  reportRendererError: {
    capabilityId: "reports.error.send",
    scope: "device",
    channel: "desktop:report-renderer-error",
    payload: RendererErrorPayload,
    guard: "trusted-sender",
  },
} satisfies OperationTable;

// The usage record: counts dohc keeps on this computer and never sends. Only
// Privacy reads or changes it; no CLI, MCP or share-link door does. `counted`
// is false where this build does not count that door, so a zero there means
// nothing. `file` is for this computer's screen only, never for a copy.
// `setAside` names the newest record set aside in the same folder.
export const INVALID_USAGE_RECORD = "INVALID_USAGE_RECORD";
const UsageRecordSetAside = z.string().max(255).nullable();
const UsageRecordCell = z.strictObject({
  count: z.number().int().nonnegative(),
  counted: z.boolean(),
});
export const UsageRecordRow = z.strictObject({
  capabilityId: z.string().max(128),
  label: z.string().max(200),
  doors: z.strictObject({
    renderer: UsageRecordCell,
    cli: UsageRecordCell,
    mcp: UsageRecordCell,
    automation: UsageRecordCell,
  }),
  lastUsed: z.iso.date().nullable(),
});
export type UsageRecordRow = z.infer<typeof UsageRecordRow>;
export const UsageRecordResult = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("readable"),
    enabled: z.boolean(),
    file: z.string().max(4096),
    since: z.iso.date().nullable(),
    incompleteDays: z.number().int().nonnegative(),
    rows: z.array(UsageRecordRow).max(500),
    setAside: UsageRecordSetAside,
  }),
  // dohc leaves a record it cannot read as it is, and counts nothing.
  z.strictObject({
    status: z.literal("unreadable"),
    file: z.string().max(4096),
    code: z.string().max(64),
    setAside: UsageRecordSetAside,
  }),
]);
export type UsageRecordResult = z.infer<typeof UsageRecordResult>;

export const UsageRecordStoppedEvent = z.undefined();

// Disconnect removed this sign-in from this computer, but its server did not
// confirm that it ended there. Null when dohc could not read whose it was.
export const SignInNotEndedEvent = z
  .object({
    serverUrl: z.string().min(1).max(2048),
    email: z.string().min(1).max(320),
  })
  .nullable();
export type SignInNotEndedEvent = z.infer<typeof SignInNotEndedEvent>;

export const usageRecordOperations = {
  readUsageRecord: {
    capabilityId: "usage.read",
    scope: "device",
    channel: "desktop:read-usage-record",
    payload: z.strictObject({}),
    result: UsageRecordResult,
    guard: "trusted-sender",
  },
  clearUsageRecord: {
    capabilityId: "usage.clear",
    scope: "device",
    channel: "desktop:clear-usage-record",
    payload: z.strictObject({}),
    guard: "trusted-sender",
  },
  setUsageRecordEnabled: {
    capabilityId: "usage.switch",
    scope: "device",
    channel: "desktop:set-usage-record-enabled",
    payload: z.strictObject({ enabled: z.boolean() }),
    guard: "trusted-sender",
  },
  startUsageRecord: {
    capabilityId: "usage.start",
    scope: "device",
    channel: "desktop:start-usage-record",
    payload: z.strictObject({}),
    guard: "trusted-sender",
  },
  restoreUsageRecord: {
    capabilityId: "usage.restore",
    scope: "device",
    channel: "desktop:restore-usage-record",
    payload: z.strictObject({}),
    guard: "trusted-sender",
  },
} satisfies OperationTable;
