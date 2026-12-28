import { WorkReference } from "@dohc/workspace-contracts/links";
import { z } from "zod";
import type { OperationTable } from "../operationTable";
import {
  OPAQUE_ID,
  SAFE_RELATIVE_PATH,
  Sha256Hex,
  WORKSPACE_ID,
  WORKSPACE_TEXT_CONTENT_HASH,
} from "./fields";

export const AppViewId = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);
const AppViewTarget = { workspaceId: WORKSPACE_ID, viewId: AppViewId };
export const APP_VIEWS_PER_WINDOW = 8;
/** Why a window opens no more apps or web pages until one closes. */
export const APP_VIEW_LIMIT = "Close another app or web page before opening this one.";
/** Reports the window's open-guest limit, unit and current usage on rejection. */
export function appViewLimitError(used: number, limit: number): string {
  return `This window can keep ${limit} open apps or web pages (${used} open). ${APP_VIEW_LIMIT}`;
}
/** The share-link visitors the owner can preview an app as, which never leave this computer. */
export const APP_PREVIEW_VISITORS = {
  a: { appUserId: "preview-a", email: "visitor-a@example.com" },
  b: { appUserId: "preview-b", email: "visitor-b@example.com" },
} as const;
const AppViewVisitor = z.enum(["signedOut", "a", "b"]);
export type AppViewVisitor = z.infer<typeof AppViewVisitor>;
export const AppViewRequest = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("inspectReceived"),
    workspaceId: WORKSPACE_ID,
    reference: WorkReference,
  }),
  z.strictObject({
    ...AppViewTarget,
    action: z.literal("openReceived"),
    reference: WorkReference,
    publicationId: WORKSPACE_TEXT_CONTENT_HASH,
    canvasPlacementId: AppViewId,
    colorScheme: z.enum(["light", "dark"]),
  }),
  z
    .object({
      ...AppViewTarget,
      action: z.literal("open"),
      appRoot: z.string().min(1).max(4096),
      versionId: OPAQUE_ID.optional(),
      colorScheme: z.enum(["light", "dark"]),
      // Only an explicit Open of a previously inspected, store-free page.
      sessionDigest: WORKSPACE_TEXT_CONTENT_HASH.optional(),
      // Routes native pointer input and identifies a canvas widget placement.
      canvasPlacementId: AppViewId.optional(),
      // Optional preferred local agent (e.g. the canvas Room's selected agent) for approved agent: true presses.
      agentId: z.string().min(1).max(200).optional(),
      // Runs the app as its share link's visitor would, where `visitors` allowed it. Absent: as the owner.
      visitor: AppViewVisitor.optional(),
    })
    .strict(),
  z.object({ ...AppViewTarget, action: z.literal("close") }).strict(),
  // Only the window turns it on: no CLI or MCP route reaches this channel.
  z.strictObject({
    ...AppViewTarget,
    action: z.literal("liveReload"),
    on: z.boolean(),
    applyUpdate: z.literal(true).optional(),
  }),
  z.strictObject({
    ...AppViewTarget,
    action: z.literal("agent"),
    agentId: z.string().min(1).max(200).nullable(),
  }),
  z
    .object({
      action: z.literal("colorScheme"),
      workspaceId: WORKSPACE_ID,
      colorScheme: z.enum(["light", "dark"]),
    })
    .strict(),
]);
export type AppViewRequest = z.infer<typeof AppViewRequest>;
export const AppViewResult = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("received"),
    publicationId: WORKSPACE_TEXT_CONTENT_HASH.nullable(),
  }),
  z
    .object({
      kind: z.literal("opened"),
      viewId: AppViewId,
      publicationId: z.string(),
      url: z.string(),
      partition: z.string(),
      liveReload: z.boolean(),
      autoUpdate: z.literal(true).optional(),
      temporary: z.literal(true).optional(),
      visitors: z.boolean(),
    })
    .strict(),
  z.strictObject({
    kind: z.literal("temporary"),
    viewId: AppViewId,
    digest: WORKSPACE_TEXT_CONTENT_HASH,
  }),
  z.object({ kind: z.literal("unapproved"), viewId: AppViewId }).strict(),
  z.object({ kind: z.literal("closed"), viewId: AppViewId }).strict(),
  z.object({ kind: z.literal("colorScheme") }).strict(),
  z.strictObject({ kind: z.literal("liveReload"), viewId: AppViewId, on: z.boolean() }),
  z.strictObject({ kind: z.literal("agent"), viewId: AppViewId }),
]);
export type AppViewResult = z.infer<typeof AppViewResult>;
const AppPreviewTitle = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[^\p{Cc}\p{Zl}\p{Zp}]*$/u);
export const AppPreviewRequest = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("openLocal"),
    workspaceId: WORKSPACE_ID,
    previewId: z.uuid(),
    approvalId: z.uuid(),
    candidateDigest: Sha256Hex,
    title: AppPreviewTitle.optional(),
    exampleData: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal("openStaged"),
    workspaceId: WORKSPACE_ID,
    previewId: z.uuid(),
    stageId: z.uuid(),
    reviewDigest: Sha256Hex,
    title: AppPreviewTitle.optional(),
    exampleData: z.boolean().optional(),
  }),
  z.strictObject({ action: z.literal("close"), workspaceId: WORKSPACE_ID, previewId: z.uuid() }),
]);
export const AppPreviewResult = z.strictObject({
  kind: z.enum(["opened", "closed"]),
  notes: z.array(z.string().min(1).max(2000)).max(50).optional(),
});
export type AppPreviewResult = z.infer<typeof AppPreviewResult>;
const appNoticeLine = (max: number) =>
  z
    .string()
    .max(max)
    .regex(/^[^\p{Cc}\p{Zl}\p{Zp}]*$/u)
    .refine((value) => value.trim() !== "");
const CanvasInputEvent = z.strictObject({
  kind: z.literal("canvas-input"),
  viewId: AppViewId,
  placementId: AppViewId,
  // "stop" is a scroll or a key that stays in the page. It only stops a canvas that is coasting.
  phase: z.enum(["focus", "heading", "start", "move", "end", "cancel", "zoom", "stop"]),
  x: z.number(),
  y: z.number(),
  delta: z.number(),
});
const DownloadBlockedEvent = z
  .object({
    viewId: AppViewId,
    kind: z.literal("download-blocked"),
    filename: z.string(),
    // The person's own click began it, rather than the page.
    asked: z.boolean().optional(),
  })
  .strict();
const ExternalLinkEvent = z
  .object({ viewId: AppViewId, kind: z.literal("external-link"), url: z.string() })
  .strict();
const ViewShortcutEvent = z
  .object({
    viewId: AppViewId,
    kind: z.literal("shortcut"),
    key: z.string(),
    code: z.string(),
    ctrlKey: z.boolean(),
    shiftKey: z.boolean(),
    altKey: z.boolean(),
    metaKey: z.boolean(),
  })
  .strict();
const AppDataRead = {
  kind: z.literal("read"),
  // The Collection it read, the read itself and its answer, the last two as hashes.
  dataset: z.string(),
  read: z.string(),
  // The same read with each time in it given from now, for an app that asks about now or today.
  like: z.string().optional(),
  answer: z.string(),
  // It is from before a revision this app already knew when it asked, so the Collection was restored.
  back: z.boolean().optional(),
};
/** What a canvas app read and wrote. A write ends with where it was saved, if it was. */
export const AppData = z.union([
  z.strictObject({ ...AppDataRead, revision: z.number() }),
  // Files have no revision: a token for what they held, and when they were read. `from`: the token
  // before it, when this app itself made all that is new since.
  z.strictObject({
    ...AppDataRead,
    token: z.string(),
    from: z.string().optional(),
    at: z.number(),
  }),
  z.strictObject({ kind: z.literal("write"), id: z.string() }),
  z.strictObject({
    kind: z.literal("wrote"),
    id: z.string(),
    saved: z
      .strictObject({
        dataset: z.string(),
        revision: z.number(),
        back: z.boolean().optional(),
        // A retry, which gets the revision of the write it repeats.
        replayed: z.boolean().optional(),
      })
      .optional(),
  }),
  // The newest arrival in a work summary it read.
  z.strictObject({ kind: z.literal("work"), id: z.number() }),
  // The files it runs.
  z.strictObject({ kind: z.literal("files"), digest: z.string() }),
]);
export type AppData = z.infer<typeof AppData>;
export const AppViewEvent = z.discriminatedUnion("kind", [
  CanvasInputEvent,
  z.object({ viewId: AppViewId, kind: z.literal("approval-ended") }).strict(),
  z.object({ viewId: AppViewId, kind: z.literal("session-ended") }).strict(),
  DownloadBlockedEvent,
  ExternalLinkEvent,
  z
    .object({
      viewId: AppViewId,
      kind: z.literal("app-notice"),
      message: appNoticeLine(200),
      detail: appNoticeLine(500).optional(),
    })
    .strict(),
  // The app showed nothing after an uncaught error, which `message` names as the app threw it.
  z.strictObject({
    viewId: AppViewId,
    kind: z.literal("app-crashed"),
    message: appNoticeLine(500),
  }),
  z.strictObject({ viewId: AppViewId, kind: z.literal("app-data"), data: AppData }),
  z.strictObject({ viewId: AppViewId, kind: z.literal("app-open-access") }),
  // A preview visitor signed in or out in the app, so the tab opens again as that visitor.
  z.strictObject({
    viewId: AppViewId,
    kind: z.literal("app-visitor"),
    visitor: AppViewVisitor.exclude(["b"]),
  }),
  z.strictObject({ viewId: AppViewId, kind: z.literal("live-reloaded") }),
  z.strictObject({ viewId: AppViewId, kind: z.literal("live-update-ready") }),
  z.strictObject({ viewId: AppViewId, kind: z.literal("live-needs-review") }),
  // A build's errors span lines.
  z.strictObject({
    viewId: AppViewId,
    kind: z.literal("live-error"),
    message: z.string().min(1).max(4000),
  }),
  z.strictObject({
    viewId: AppViewId,
    kind: z.literal("app-agent-setup"),
    agentId: z.string().min(1).optional(),
  }),
  z.strictObject({ viewId: AppViewId, kind: z.literal("app-open-chat"), channelId: z.string() }),
  z.strictObject({ viewId: AppViewId, kind: z.literal("app-open-file"), path: z.string() }),
  z.strictObject({
    viewId: AppViewId,
    kind: z.literal("app-open-collection"),
    datasetPath: z.string(),
    datasetId: z.uuid(),
    tableId: z.uuid(),
    history: z.boolean(),
    recordKey: z.string().min(1).max(4096).optional(),
  }),
  ViewShortcutEvent,
]);
export type AppViewEvent = z.infer<typeof AppViewEvent>;
// A web page on a canvas. It counts toward the window's guest limit with its apps.
export const BrowserViewProfile = z.enum(["default", "incognito"]);
const BrowserViewUrl = z.string().min(1).max(8192);
export const BrowserViewRequest = z.discriminatedUnion("action", [
  z.strictObject({
    ...AppViewTarget,
    action: z.literal("open"),
    canvasId: AppViewId,
    placementId: AppViewId,
    url: BrowserViewUrl,
    profile: BrowserViewProfile,
  }),
  z.strictObject({ ...AppViewTarget, action: z.literal("navigate"), url: BrowserViewUrl }),
  z.strictObject({
    ...AppViewTarget,
    action: z.enum(["close", "back", "forward", "reload", "stop", "toggleDevTools"]),
  }),
  // The person's answer to a page's sign-in prompt. Only the window that shows the page can send it.
  z.strictObject({
    ...AppViewTarget,
    action: z.literal("auth"),
    challengeId: AppViewId,
    username: z.string().max(1024).optional(),
    password: z.string().max(1024).optional(),
    cancel: z.boolean().optional(),
  }),
  // The window placed, showed or focused the page an agent asked for, or says why it could not.
  z.strictObject({
    workspaceId: WORKSPACE_ID,
    action: z.literal("hostAck"),
    requestId: AppViewId,
    placementId: AppViewId.optional(),
    error: z.string().max(500).optional(),
  }),
]);
export type BrowserViewRequest = z.infer<typeof BrowserViewRequest>;
export const BrowserViewResult = z.discriminatedUnion("kind", [
  // The <webview> asks for this partition once. Main swaps in the profile's own.
  z.strictObject({ kind: z.literal("opened"), viewId: AppViewId, partition: z.string() }),
  z.strictObject({ kind: z.literal("done"), viewId: AppViewId }),
]);
export type BrowserViewResult = z.infer<typeof BrowserViewResult>;
export const BrowserViewEvent = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("state"),
    viewId: AppViewId,
    url: z.string(),
    title: z.string(),
    loading: z.boolean(),
    canGoBack: z.boolean(),
    canGoForward: z.boolean(),
    failed: z.strictObject({ code: z.number().int(), description: z.string() }).nullable(),
    crashed: z.boolean(),
    profile: BrowserViewProfile,
    control: z.enum(["none", "human", "agent"]),
    // A server asked for a name and password. Only the person answers it.
    auth: z
      .strictObject({
        challengeId: AppViewId,
        host: z.string().max(200),
        realm: z.string().max(200),
      })
      .nullable(),
  }),
  // An agent asked this window to place a page on a canvas and show it, to check the person can see it and
  // optionally give it the keyboard, or to pause it.
  z.strictObject({
    kind: z.literal("host-open"),
    requestId: AppViewId,
    workspaceId: WORKSPACE_ID,
    canvasId: AppViewId,
    placementId: AppViewId.optional(),
    url: BrowserViewUrl,
    profile: BrowserViewProfile,
  }),
  z.strictObject({
    kind: z.literal("host-focus"),
    requestId: AppViewId,
    workspaceId: WORKSPACE_ID,
    canvasId: AppViewId,
    placementId: AppViewId,
    viewId: AppViewId,
    focus: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("host-close"),
    workspaceId: WORKSPACE_ID,
    canvasId: AppViewId,
    placementId: AppViewId,
  }),
  CanvasInputEvent,
  // A link the page opened as a tab, to show beside its view.
  z.strictObject({
    kind: z.literal("open-link-beside"),
    viewId: AppViewId,
    url: z.string(),
    background: z.boolean(),
  }),
  DownloadBlockedEvent,
  ExternalLinkEvent,
  ViewShortcutEvent,
  // From the page's right-click menu. The selection is what Chromium reported, never read from the page.
  z.strictObject({
    kind: z.literal("context-action"),
    viewId: AppViewId,
    action: z.enum(["clip-to-note", "add-to-room-draft"]),
    selectionText: z.string().max(8192).optional(),
  }),
]);
export type BrowserViewEvent = z.infer<typeof BrowserViewEvent>;
// A window opens, themes and closes apps only in the workspace open in it.
const intakeHome = { workspaceId: WORKSPACE_ID };
const intakeField = z.strictObject({
  fieldId: z.string(),
  name: z.string(),
  required: z.boolean(),
  type: z.enum(["text", "number", "checkbox", "date", "url", "select", "multi-select"]).optional(),
  options: z.array(z.string()).optional(),
  hasDefault: z.boolean().optional(),
});
const intakeReview = z.strictObject({
  appRoot: SAFE_RELATIVE_PATH,
  listName: z.string(),
  action: z.string(),
  fields: z.array(intakeField),
  files: z.array(z.string()),
});
export const IntakeRequest = z.discriminatedUnion("action", [
  z.strictObject({ ...intakeHome, action: z.literal("list") }),
  z.strictObject({ ...intakeHome, action: z.literal("receive") }),
  z.strictObject({ ...intakeHome, action: z.literal("review"), appRoot: SAFE_RELATIVE_PATH }),
  z.strictObject({ ...intakeHome, action: z.literal("publish"), digest: Sha256Hex }),
  z.strictObject({ ...intakeHome, action: z.literal("link"), deploymentId: z.uuid() }),
  z.strictObject({ ...intakeHome, action: z.literal("end"), deploymentId: z.uuid() }),
]);
export type IntakeRequest = z.infer<typeof IntakeRequest>;
export const IntakeResult = z.strictObject({
  account: z.strictObject({ serverUrl: z.string(), email: z.string() }).nullable(),
  items: z.array(
    intakeReview.extend({
      deploymentId: z.uuid(),
      digest: Sha256Hex,
      serverUrl: z.string(),
      accountMatches: z.boolean(),
      phase: z.enum(["starting", "live", "draining"]),
      problem: z.string().optional(),
    }),
  ),
  review: intakeReview.extend({ digest: Sha256Hex }).optional(),
  link: z.strictObject({ url: z.string().url(), publicationId: Sha256Hex }).optional(),
});
export type IntakeResult = z.infer<typeof IntakeResult>;

export const appViewOperations = {
  publishIntake: {
    capabilityId: "app.intake.publish",
    channel: "desktop:publish-intake",
    payload: IntakeRequest,
    result: IntakeResult,
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage: "Open the original workspace to manage this published app.",
  },
  appView: {
    capabilityId: "app.view",
    channel: "desktop:app-view",
    payload: AppViewRequest,
    result: AppViewResult,
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage:
      "This app does not belong to this window's workspace. Open it from its workspace.",
  },
  // Only the window turns it on: no CLI or MCP route reaches this channel.
  setAppWorkSummary: {
    capabilityId: "app.work.summary.set",
    channel: "desktop:set-app-work-summary",
    payload: z.strictObject({
      workspaceId: WORKSPACE_ID,
      appRoot: z.string().min(1).max(1024),
      on: z.boolean(),
    }),
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage:
      "This app does not belong to this window's workspace. Open it from its workspace.",
  },
} as const satisfies OperationTable;
export const browserViewOperations = {
  browserView: {
    capabilityId: "browser.view",
    channel: "desktop:browser-view",
    payload: BrowserViewRequest,
    result: BrowserViewResult,
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage:
      "This web page does not belong to this window's workspace. Open it from its workspace.",
  },
} as const satisfies OperationTable;
export const appPreviewOperations = {
  appPreview: {
    capabilityId: "app.preview",
    channel: "desktop:app-preview",
    payload: AppPreviewRequest,
    result: AppPreviewResult,
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage: "Preview this app from its workspace window.",
  },
} as const satisfies OperationTable;

// One sandboxed HTML snapshot the renderer already holds, served to a frame in
// this window under an unguessable URL until it closes.
export const VisualPreviewRequest = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("open"),
    workspaceId: WORKSPACE_ID,
    kind: z.enum(["file", "inline"]),
    html: z.string().max(2 * 1024 * 1024),
  }),
  // An .html file in the workspace, which main reads the way the file's tab does.
  z.strictObject({
    action: z.literal("openFile"),
    workspaceId: WORKSPACE_ID,
    path: SAFE_RELATIVE_PATH.refine((path) => /\.html?$/i.test(path), "path must be an .html file"),
  }),
  z.strictObject({
    action: z.literal("close"),
    workspaceId: WORKSPACE_ID,
    token: Sha256Hex,
  }),
]);
export type VisualPreviewRequest = z.infer<typeof VisualPreviewRequest>;
export const VisualPreviewResult = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("opened"),
    token: Sha256Hex,
    url: z.url(),
    // For a file, whether it loads anything from the web, which the frame blocks.
    offline: z.boolean().optional(),
  }),
  z.strictObject({ kind: z.literal("closed") }),
]);
// An attribute or stylesheet that loads from another site, which the frame's
// policy blocks.
const WEB_ASSET =
  /(?:\b(?:src|href|srcset|poster)\s*=\s*["']?|url\(\s*["']?|@import\s+["'])\s*(?:https?:)?\/\//i;
export const loadsFromWeb = (html: string) => WEB_ASSET.test(html);
export const visualPreviewOperations = {
  visualPreview: {
    capabilityId: "visual.preview",
    channel: "desktop:visual-preview",
    payload: VisualPreviewRequest,
    result: VisualPreviewResult,
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage: "Open this preview from its workspace window.",
  },
} as const satisfies OperationTable;
