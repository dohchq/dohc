import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createAppDocument } from "@dohc/app-browser/document";
import { appBrokerSource } from "@dohc/app-browser/broker";
import {
  hostActionGate,
  type AppOpenCollectionRequest,
  type AppUser,
  type HostActionHandlers,
} from "@dohc/app-browser/host-actions";
import { isAppBackendRuntimeError } from "@dohc/app-backend-runtime";
import { parseDatasetAttemptRequest } from "@dohc/security-contract/dataset-attempts";
import {
  APP_PUBLICATION_MAX_BUNDLE_BYTES,
  APP_PUBLICATION_MAX_DOCUMENT_BYTES,
} from "@dohc/security-contract/app-publication";
import {
  APP_BACKEND_BULK_LIMITS,
  APP_BACKEND_REQUEST_BYTES,
  APP_BACKEND_RESULT_BYTES,
  APP_BACKEND_UPLOAD_BYTES,
  AppBackendLimitError,
  appBackendLimit,
  parseAppBackendFile,
  parseAppBackendInvokeRequest,
  parseAppBackendUploadMeta,
  parseAppBackendRefusal,
} from "@dohc/security-contract/app-backend";
import {
  APP_COLLECTION_REQUEST_BYTES,
  APP_COLLECTION_RESPONSE_BYTES,
  parseAppCollectionCreateRequest,
} from "@dohc/security-contract/app-publication";
import { isAppCollectionPageRequest } from "@dohc/security-contract/app-collection-checks";
import {
  appViewLimitError,
  encodeTransactionalRecordKey,
  type AppData,
} from "../ipc/bridgeContract";
import { palette } from "../renderer/tokens";
import { trackInternalLoopbackServer } from "../security/internalLoopbackPorts";
import { appFilesDigest, watchedRequest, type CollectionFile } from "./appData";
import type { WorkArrival } from "./workSummaryStore";
const BULK_INVOKE_REPLY_BYTES = APP_BACKEND_BULK_LIMITS.resultBytes + 4096;
export type LocalAppAction = "invoke" | "query" | "upload" | "attempt" | "list" | "create";
/** The workspace engine cannot answer now. The app may retry; this is not a refusal. */
export class LocalAppUnavailableError extends Error {}
export class LocalAppRateLimitError extends Error {
  readonly retryAfterMs?: number;
  constructor(message: string, retryAfterMs?: number, options?: ErrorOptions) {
    super(message, options);
    this.retryAfterMs = retryAfterMs;
  }
}
export class LocalAppConflictError extends Error {}
export class LocalAppNeedsApprovalError extends Error {}
export interface LocalAppLaunchBackend {
  browserPublication(publicationId: string): {
    authorityRevision: number;
    files: Parameters<typeof createAppDocument>[0];
  };
  assertBrowserPublication(publicationId: string, authorityRevision: number): void;
  checkBrowserPublication?(
    publicationId: string,
    authorityRevision: number,
    signal: AbortSignal,
  ): Promise<void>;
  /** activated: a person's click or key press in the app frame started this request, as dohc's tab saw it. Always false for a session `launch` opened. */
  request(
    publicationId: string,
    action: LocalAppAction,
    input: unknown,
    signal?: AbortSignal,
    activated?: boolean,
    visitor?: AppPreviewVisitor,
  ): Promise<unknown>;
  /** The Collection a named operation reaches, and whether it only reads. Null when it isn't approved. */
  operation?(
    publicationId: string,
    authorityRevision: number,
    name: string,
    dataset: string | undefined,
  ): { dataset: string; readOnly: boolean } | null;
  /** Every record file in the app's document Collection. */
  collectionFiles?(
    publicationId: string,
    authorityRevision: number,
    signal: AbortSignal | undefined,
  ): Promise<CollectionFile[]>;
  external?(
    publicationId: string,
    input: { authorityRevision: number; operation: string; input: unknown },
    signal: AbortSignal,
    visitor?: AppPreviewVisitor,
  ): Promise<unknown>;
  readBrowserFile(
    publicationId: string,
    input: {
      authorityRevision: number;
      fileId: string;
      operation: string;
      input: unknown;
      dataset?: string;
    },
    signal?: AbortSignal,
    visitor?: AppPreviewVisitor,
  ): Promise<unknown>;
  datasetRevisions?(
    publicationId: string,
    authorityRevision: number,
    visitor?: AppPreviewVisitor,
  ): Record<string, number> | null;
  subscribeDatasetChanges?(
    publicationId: string,
    authorityRevision: number,
    onWake: () => void,
    visitor?: AppPreviewVisitor,
  ): () => void;
  openCollection?(
    publicationId: string,
    authorityRevision: number,
    input: AppOpenCollectionRequest,
    signal: AbortSignal,
    show: (target: AppCollectionTarget) => boolean,
  ): Promise<boolean>;
  localBudget?(): boolean;
  /** Null unless the app asks for the work summary and its switch is on. */
  workSummary?(
    publicationId: string,
    authorityRevision: number,
  ): ((after: number) => WorkArrival[] | null) | null;
}
export interface AppCollectionTarget {
  datasetPath: string;
  datasetId: string;
  tableId: string;
  history: boolean;
  recordKey?: string;
}
/** A share link's visitor the owner runs the app as, on this computer: signed out when `user` is null. */
export interface AppPreviewVisitor {
  readonly user: AppUser | null;
  readonly sessionId?: string;
}
export type AppLaunchActions = {
  onNotice?(notice: AppNotice): void;
  /** The app's frame showed nothing after an uncaught error, which `message` names. */
  onCrash?(message: string): void;
  /** What the app read and wrote, as hashes and revision numbers, for its widget to compare. */
  onData?(data: AppData): void;
  /** The app's sign-in and sign-out switch the tab to the other visitor. */
  visitor?: AppPreviewVisitor & { switchTo(signedIn: boolean): boolean };
  beginOpenCollection?(): ((target: AppCollectionTarget) => boolean) | undefined;
  /** Main's apps in the owner's own tab read the work summary their switch allows. */
  workSummary?: true;
  /** Opens the app's review card at its Work summary switch. */
  beginOpenAccess?(): (() => boolean) | undefined;
  /** Uses the app's press to message the owner's agent, or with no text, to check for one. */
  beginAskAgent?(): ((text: string | undefined) => Promise<AppAskAgentResult>) | undefined;
  /** Uses the app's press to open a file from its own folder beside it. */
  beginOpenFile?(): ((path: string) => Promise<boolean>) | undefined;
};
export type AppAskAgentResult = "ready" | "sent" | "setup" | "unavailable";
export interface LocalAppLaunchHost {
  launch(publicationId: string, signal: AbortSignal): Promise<string>;
  /** keepAlive: dohc's own tab, which renews the session, gates the app frame's navigations in main, and credits a click in the frame. Main returns its URL only to the window that asked, and admits only a webview loading it; `/session` accepts only this origin. */
  launchSession(
    publicationId: string,
    signal: AbortSignal,
    options?: AppLaunchActions & {
      keepAlive?: boolean;
      observeBroker?: boolean;
      /** Live reload's build of the app's current source, in place of the approved bundle. Its approval still decides what it reaches. */
      files?: Parameters<typeof createAppDocument>[0];
      dev?: LocalAppDevLink;
    },
  ): Promise<LocalAppLaunchSession>;
  close(): Promise<void>;
}
/**
 * dohc-dev's link to the app it builds: the same port and secret for every build of one run, so an open page
 * loads the next build by itself. The link lasts until the run ends. Never with keepAlive.
 */
export interface LocalAppDevLink {
  port: number;
  secret: string;
  onCrash(message: string): void;
}
export interface AppNotice {
  message: string;
  detail?: string;
}
export interface LocalAppLaunchSession {
  url: string;
  ended: AbortSignal;
  isAlive(): boolean;
  stop(): Promise<void>;
}
// An app's frame is transparent. Its document reports whether the app uses a light or dark color scheme, and the
// frame's background follows it, so an app that paints no background shows its own scheme's page, as in a browser
// tab. This page's own words, before the app opens and after it ends, get dohc's colors.
const APP_STOPPED_WORKING = "This app stopped working. Open it again in dohc.";
const DEV_OPEN_LINK = "Open the link dohc-dev printed in your terminal.";
const DEV_NOT_ANSWERING =
  "dohc-dev is not answering. Check your terminal. If you started it again, open the new link.";
const DEV_APP_STOPPED = "This app stopped working. It reloads when you save a fix.";
const DEV_POLL_MS = 500,
  // A new build takes the port over from the last one in well under this.
  DEV_MISSES = 10;
const BOOTSTRAP_STYLE =
  `body{margin:0}iframe{background:Canvas}body:not(:has(iframe)){background:${palette.light.bg};color:${palette.light.ink};font:15px/1.5 system-ui,sans-serif;padding:8px 16px}` +
  `#detail{font:13px/1.5 ui-monospace,monospace;opacity:.75;overflow-wrap:anywhere}` +
  `@media (prefers-color-scheme:dark){body:not(:has(iframe)){background:${palette.dark.bg};color:${palette.dark.ink}}}` +
  `@media print{#status{display:none!important}body.dohc-printing iframe{height:var(--dohc-print-h,100vh)!important}}`;
const MAX_SESSIONS = 16,
  HANDOFF_MS = 30_000,
  SESSION_MS = 30 * 60_000,
  IDLE_MS = 90_000,
  LOCAL_MAX_PENDING = 12,
  LOCAL_BACKEND_BURST = 120,
  LOCAL_BACKEND_REFILL_MS = 50,
  FILE_BURST = 120,
  FILE_REFILL_MS = 250,
  MAX_EVENTS_PENDING = 2,
  MAX_EVENTS_HOLD_MS = 25_000;
const validEventAlias = (key: string) =>
  key === "" ||
  (/^[a-z][a-z0-9_-]{0,63}$/.test(key) &&
    key !== "__proto__" &&
    key !== "prototype" &&
    key !== "constructor");
function parseEventsRequest(
  value: unknown,
): { since: Record<string, number>; holdMs: number } | null {
  if (
    !exact(value, ["since"], ["holdMs"]) ||
    !value.since ||
    typeof value.since !== "object" ||
    Array.isArray(value.since)
  )
    return null;
  const entries = Object.entries(value.since as Record<string, unknown>);
  if (entries.length > 32) return null;
  const since: Record<string, number> = {};
  for (const [key, rev] of entries) {
    if (!validEventAlias(key) || typeof rev !== "number" || !Number.isSafeInteger(rev) || rev < 0)
      return null;
    since[key] = rev;
  }
  const holdMs = Object.hasOwn(value, "holdMs") ? value.holdMs : MAX_EVENTS_HOLD_MS;
  if (
    typeof holdMs !== "number" ||
    !Number.isSafeInteger(holdMs) ||
    holdMs < 0 ||
    holdMs > MAX_EVENTS_HOLD_MS
  )
    return null;
  return { since, holdMs };
}
const diffDatasetRevisions = (revisions: Record<string, number>, since: Record<string, number>) =>
  Object.entries(revisions)
    .filter(([dataset, rev]) => rev > (Object.hasOwn(since, dataset) ? since[dataset]! : 0))
    .map(([dataset, revision]) => ({ dataset, revision }));
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const token = () => randomBytes(32).toString("base64url");
const exact = (
  value: unknown,
  keys: string[],
  optional: string[] = [],
): value is Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const actual = Object.keys(value);
  return (
    keys.every((key) => Object.hasOwn(value, key)) &&
    actual.every((key) => keys.includes(key) || optional.includes(key))
  );
};

async function readJson(
  request: IncomingMessage,
  maxBytes: number,
  signal: AbortSignal,
): Promise<unknown> {
  if (request.headers["content-type"] !== "application/json") throw Error("Invalid request type");
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of request) {
    signal.throwIfAborted();
    size += part.length;
    if (size > maxBytes) throw new RangeError("App request is too large");
    parts.push(Buffer.from(part));
  }
  signal.throwIfAborted();
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts, size)));
}

async function readBinary(
  request: IncomingMessage,
  maxBytes: number,
  signal: AbortSignal,
  onChunk: () => void,
): Promise<Uint8Array> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of request) {
    signal.throwIfAborted();
    onChunk();
    size += part.length;
    if (size > maxBytes)
      throw new AppBackendLimitError(
        appBackendLimit("Attachment upload", maxBytes, size, "bytes", true),
      );
    parts.push(part);
  }
  signal.throwIfAborted();
  return Buffer.concat(parts, size);
}

/** Each approved local app gets its own loopback origin and an opaque, credential-free child frame. */
export async function createLocalAppLaunchHost(options: {
  backend: LocalAppLaunchBackend;
  lifetime: AbortSignal;
  /** A received build can reach only its own broker. Its grant must still hold on every handoff. */
  isolated?: boolean;
  /** Recheck a temporary page or a received app before each handoff, including browser refresh, and end its session
   * at once if that fails. */
  checkOnHandoff?: boolean;
  // Counts the days finished since the last count; a work summary read answers after it.
  countWorkSummary?: () => Promise<void> | undefined;
}): Promise<LocalAppLaunchHost> {
  options.lifetime.throwIfAborted();
  const sessions = new Set<() => Promise<void>>();
  // Documents by their bundle's digests, so a relaunch or resume of the same bundle builds it once. The backend
  // verified each file's bytes against its digest when it read them.
  const documents = new Map<string, ReturnType<typeof createAppDocument>>();
  const appDocument = (files: Parameters<typeof createAppDocument>[0]) => {
    const key = files.map((file) => `${file.path}:${file.byteLength}:${file.sha256}`).join();
    const document =
      documents.get(key) ??
      createAppDocument(files, {
        maxBundleBytes: APP_PUBLICATION_MAX_BUNDLE_BYTES,
        maxDocumentBytes: APP_PUBLICATION_MAX_DOCUMENT_BYTES,
      });
    documents.delete(key);
    if (document.byteLength <= 8 * 1024 * 1024) documents.set(key, document);
    if (documents.size > 4) documents.delete(documents.keys().next().value!);
    return document;
  };
  // At most two launches hold a stage until their page loads. Later launches wait for a stage in the order they started.
  const waiting: { wake(): void; end(reason: unknown): void }[] = [];
  let closed = false,
    preparing = 0,
    staged = 0;
  const close = async () => {
    closed = true;
    for (const waiter of waiting.splice(0))
      waiter.end(options.lifetime.reason ?? Error("The local app session ended."));
    await Promise.all([...sessions].map((stop) => stop()));
  };
  options.lifetime.addEventListener(
    "abort",
    () => {
      void close();
    },
    { once: true },
  );
  const host: LocalAppLaunchHost = {
    close,
    async launch(publicationId, signal) {
      return (await host.launchSession(publicationId, signal)).url;
    },
    async launchSession(publicationId, signal, launchOptions) {
      signal.throwIfAborted();
      options.lifetime.throwIfAborted();
      const used = sessions.size + preparing;
      if (closed || used >= MAX_SESSIONS) throw Error(appViewLimitError(used, MAX_SESSIONS));
      preparing++;
      let stageReleased = true;
      // A released stage passes straight to the next waiting launch, so no new launch can take it first.
      const releaseStage = () => {
        if (stageReleased) return;
        stageReleased = true;
        const next = waiting.shift();
        if (next) next.wake();
        else staged--;
      };
      try {
        if (staged < 2 && !waiting.length) staged++;
        else
          await new Promise<void>((resolve, reject) => {
            const cancel = AbortSignal.any([signal, options.lifetime]);
            const waiter = {
              wake() {
                cancel.removeEventListener("abort", abort);
                resolve();
              },
              end(reason: unknown) {
                cancel.removeEventListener("abort", abort);
                reject(reason);
              },
            };
            const abort = () => {
              waiting.splice(waiting.indexOf(waiter), 1);
              waiter.end(cancel.reason);
            };
            cancel.addEventListener("abort", abort, { once: true });
            waiting.push(waiter);
          });
        stageReleased = false;
        const approved = options.backend.browserPublication(publicationId);
        const { authorityRevision } = approved;
        const files = launchOptions?.files ?? approved.files;
        const onData = launchOptions?.keepAlive ? launchOptions.onData : undefined;
        const requestData = onData
          ? watchedRequest(options.backend, onData)
          : options.backend.request.bind(options.backend);
        const checkSignal = AbortSignal.any([
          signal,
          options.lifetime,
          AbortSignal.timeout(15_000),
        ]);
        const check = async (signal: AbortSignal) => {
          signal.throwIfAborted();
          if (!options.backend.checkBrowserPublication) {
            if (options.isolated || options.checkOnHandoff)
              throw new LocalAppNeedsApprovalError("This app cannot be checked.");
            return;
          }
          const pending = options.backend.checkBrowserPublication(
            publicationId,
            authorityRevision,
            signal,
          );
          if (!options.checkOnHandoff) return pending;
          // A temporary page must retire even if a storage or engine read never settles.
          const cancelled = Promise.withResolvers<never>();
          const abort = () => cancelled.reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
          try {
            signal.throwIfAborted();
            await Promise.race([pending, cancelled.promise]);
          } finally {
            signal.removeEventListener("abort", abort);
          }
        };
        const checked = check(checkSignal).catch((error: unknown) => {
          if (checkSignal.aborted || error instanceof LocalAppUnavailableError) throw error;
          throw new LocalAppNeedsApprovalError(
            error instanceof Error ? error.message : String(error),
            { cause: error },
          );
        });
        // The document builds while the check runs. Nothing opens until the check passes, and its refusal wins.
        let document: ReturnType<typeof createAppDocument>;
        try {
          document = appDocument(files);
        } finally {
          await checked;
        }
        let stagedHtml: string | undefined = document.html;
        const dev = launchOptions?.dev;
        const handoff = token(),
          proof = dev?.secret ?? token(),
          controller = new AbortController(),
          ended = new AbortController();
        const requestSignal = AbortSignal.any([signal, options.lifetime, controller.signal]);
        const highBudget = options.backend.localBudget ? options.backend.localBudget() : true;
        const maxPending = highBudget ? LOCAL_MAX_PENDING : 4,
          backendBurst = highBudget ? LOCAL_BACKEND_BURST : 30,
          backendRefillMs = highBudget ? LOCAL_BACKEND_REFILL_MS : 2000,
          fileRefillMs = highBudget ? LOCAL_BACKEND_REFILL_MS : FILE_REFILL_MS;
        const callBudget = { burst: backendBurst, refillMs: backendRefillMs, tokens: backendBurst },
          fileBudget = { burst: FILE_BURST, refillMs: fileRefillMs, tokens: FILE_BURST };
        let handoffDigest: string | null = dev ? null : digest(handoff),
          origin = "",
          pending = 0,
          eventsPending = 0,
          updated = Date.now();
        const lasting = launchOptions?.keepAlive || dev !== undefined;
        let expires = dev ? Infinity : Date.now() + HANDOFF_MS,
          hardExpires = expires;
        if (dev) {
          stagedHtml = undefined;
          releaseStage();
        }
        const common = {
          "cache-control": "private, no-store",
          "referrer-policy": "no-referrer",
          "x-content-type-options": "nosniff",
          "cross-origin-resource-policy": "same-origin",
        };
        /** Sends this exact JSON text. */
        const replyJson = (
          response: ServerResponse,
          status: number,
          json: string | undefined,
          extraHeaders?: Record<string, string>,
          bytes = json === undefined ? 0 : Buffer.byteLength(json),
        ) => {
          response.writeHead(status, {
            ...common,
            ...(json === undefined
              ? {}
              : { "content-type": "application/json", "content-length": String(bytes) }),
            ...extraHeaders,
          });
          response.end(json);
        };
        const reply = (
          response: ServerResponse,
          status: number,
          body?: unknown,
          extraHeaders?: Record<string, string>,
        ) =>
          replyJson(
            response,
            status,
            body === undefined ? undefined : JSON.stringify(body),
            extraHeaders,
          );
        const formatRateLimitDuration = (ms: number) => {
          const rounded = Math.max(1, Math.ceil(ms));
          if (rounded < 1000) return `${rounded} ms`;
          const seconds = rounded / 1000;
          return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1).replace(/\.0$/, "")} s`;
        };
        const current = () => {
          requestSignal.throwIfAborted();
          if (Date.now() >= expires) throw Error("The local app session expired.");
          options.backend.assertBrowserPublication(publicationId, authorityRevision);
        };
        const build = token();
        const browserLifetime = lasting
          ? ""
          : `const poll=async()=>{if(stopped)return;try{const r=await fetch('/status',{method:'POST',headers:{'x-dohc-app-proof':proof},signal:lifetime.signal});if(!r.ok){stop();return;}}catch{stop();return;}setTimeout(poll,15000);};setTimeout(poll,15000);setTimeout(stop,${SESSION_MS});`;
        const observe = launchOptions?.observeBroker
          ? "(event)=>{try{globalThis.__dohcVerifyObserve?.(JSON.stringify(event));}catch{}}"
          : "undefined";
        const brokerLimits = JSON.stringify({
          ...(highBudget ? { maxPending, backendBurst, backendRefillMs, fileRefillMs } : {}),
          invokeRequestBytes: APP_BACKEND_BULK_LIMITS.requestBytes,
          invokeResultBytes: BULK_INVOKE_REPLY_BYTES,
          trustRateLimitDetails: true,
        });
        // The host actions dohc's own tab grants. `/host` checks and paces each one (`hostActionGate`), as the
        // page's broker does first.
        const host: HostActionHandlers = {};
        if (launchOptions?.keepAlive) {
          const {
            onNotice,
            onCrash,
            beginOpenCollection,
            beginOpenAccess,
            beginAskAgent,
            beginOpenFile,
          } = launchOptions;
          const { openCollection, workSummary } = options.backend;
          if (onNotice)
            host.notice = (notice) => {
              onNotice(notice);
              return { recorded: true };
            };
          if (onCrash)
            host.crashed = ({ message }) => {
              onCrash(message);
              return { recorded: true };
            };
          if (beginOpenCollection && openCollection)
            host.openCollection = async ({ record, ...input }, { signal }) => {
              const show = beginOpenCollection(),
                recordKey = encodeTransactionalRecordKey(record);
              if (!show || (record !== undefined && !recordKey)) return false;
              return openCollection(publicationId, authorityRevision, input, signal, (target) => {
                signal.throwIfAborted();
                current();
                return show(recordKey ? { ...target, recordKey } : target);
              });
            };
          if (launchOptions.workSummary && workSummary)
            host.workSummary = async ({ after }, { signal }) => {
              current();
              const read = workSummary(publicationId, authorityRevision);
              if (!read || (options.countWorkSummary && pending >= maxPending))
                return { on: false };
              const run = options.countWorkSummary?.();
              if (run) {
                pending++;
                try {
                  await run;
                } finally {
                  pending--;
                }
                signal.throwIfAborted();
                current();
              }
              const arrivals = read(after);
              if (arrivals)
                onData?.({ kind: "work", id: Math.max(0, ...arrivals.map(({ id }) => id)) });
              return arrivals ? { on: true, arrivals } : { on: false };
            };
          if (beginOpenAccess) host.openAccess = () => beginOpenAccess()?.() ?? false;
          if (beginAskAgent)
            host.askAgent = async ({ text }) => {
              const ask = beginAskAgent();
              if (!ask) return "unavailable";
              const result = await ask(text);
              current();
              return result;
            };
          if (beginOpenFile) host.openFile = ({ path }) => beginOpenFile()?.(path) ?? false;
        }
        if (dev)
          host.crashed = ({ message }) => {
            dev.onCrash(message);
            return { recorded: true };
          };
        const visitor = launchOptions?.keepAlive ? launchOptions.visitor : undefined;
        if (visitor) {
          host.appUser = () => ({ user: visitor.user });
          host.signIn = () => !visitor.user && visitor.switchTo(true);
          host.signOut = () => !!visitor.user && visitor.switchTo(false);
        }
        const hostGate = hostActionGate(host);
        const hostActions = `Object.fromEntries(${JSON.stringify(Object.keys(host))}.map(name=>[name,(input,call)=>fetch('/host',{method:'POST',headers:{'content-type':'application/json','x-dohc-app-proof':proof,'x-dohc-app-activated':call.activated?'1':'0'},body:JSON.stringify({...input,op:'host.'+name}),signal:call.signal}).then(r=>r.ok?r.json():undefined)]))`;
        const hasEvents = Boolean(
          options.backend.datasetRevisions &&
          options.backend.subscribeDatasetChanges &&
          options.backend.datasetRevisions(publicationId, authorityRevision) !== null,
        );
        const eventLoop = hasEvents
          ? `let since={},backoff=500;const watch=async()=>{while(!stopped&&!lifetime.signal.aborted){if(document.hidden){await new Promise(ok=>{const go=()=>{if(!document.hidden||lifetime.signal.aborted){document.removeEventListener('visibilitychange',go);lifetime.signal.removeEventListener('abort',go);ok();}};document.addEventListener('visibilitychange',go);lifetime.signal.addEventListener('abort',go);go();});continue;}try{const er=await fetch('/events',{method:'POST',headers:{'content-type':'application/json','x-dohc-app-proof':proof},body:JSON.stringify({since,holdMs:${MAX_EVENTS_HOLD_MS}}),signal:lifetime.signal});if(er.status===204||er.status===404)return;if(!er.ok)throw Error();const payload=await er.json();if(stopped)return;backoff=500;if(Array.isArray(payload?.changed)){for(const item of payload.changed){if(item&&typeof item.dataset==='string'&&typeof item.revision==='number'){since[item.dataset]=Math.max(since[item.dataset]||0,item.revision);broker.notifyDatasetChanged(item.dataset,item.revision);}}}}catch{if(stopped||lifetime.signal.aborted)return;await new Promise(ok=>{const t=setTimeout(ok,backoff);lifetime.signal.addEventListener('abort',()=>{clearTimeout(t);ok();},{once:true});});backoff=Math.min(5000,backoff*2);}}};void watch();`
          : "";
        // dohc's own tab tells main, which shows the error beside the app. The person's own browser, from Open in
        // browser, has no dohc around it, so the page itself says so, with the error. The verifier reads the frame
        // itself and keeps it.
        const crashed = launchOptions?.keepAlive
          ? "host.crashed?.({message},{activated:false,signal:lifetime.signal}).catch(()=>{})"
          : launchOptions?.observeBroker
            ? "undefined"
            : dev
              ? `(()=>{if(stopped)return;host.crashed({message},{activated:false,signal:AbortSignal.timeout(5000)}).catch(()=>{});stop(${JSON.stringify(DEV_APP_STOPPED)},message);})()`
              : `(()=>{if(stopped)return;stop();const status=document.getElementById('status'),detail=document.createElement('p');status.textContent=${JSON.stringify(APP_STOPPED_WORKING)};detail.id='detail';detail.textContent=message.slice(0,500);status.after(detail);})()`;
        // A dohc-dev page keeps asking which build is running, also after the app stopped, and loads the next one.
        const stopSource = dev
          ? `const stop=(text=${JSON.stringify(DEV_OPEN_LINK)},message)=>{if(stopped)return;stopped=true;lifetime.abort();frame?.remove();const status=document.getElementById('status');status.style.margin='';status.textContent=text;if(message){const detail=document.createElement('p');detail.id='detail';detail.textContent=message.slice(0,500);status.after(detail);}};`
          : `const stop=()=>{if(stopped)return;stopped=true;saveProof(null);if(proof)fetch('/close',{method:'POST',headers:{'x-dohc-app-proof':proof},keepalive:true}).catch(()=>{});lifetime.abort();frame?.remove();const status=document.getElementById('status');status.style.margin='';status.textContent='This app session ended. Open the app again in dohc.';};`;
        const watchBuild = dev
          ? `let misses=0,leaving=false;addEventListener('pagehide',()=>{leaving=true;},{once:true});const look=async()=>{if(leaving)return;try{const r=await fetch('/status',{method:'POST',headers:{'x-dohc-app-proof':proof}});if(!r.ok)throw Error();if(leaving)return;if(misses>=${DEV_MISSES}||r.headers.get('x-dohc-app-build')!==${JSON.stringify(build)}){location.reload();return;}misses=0;}catch{if(++misses===${DEV_MISSES})stop(${JSON.stringify(DEV_NOT_ANSWERING)});}setTimeout(look,${DEV_POLL_MS});};if(proof)setTimeout(look,${DEV_POLL_MS});`
          : "";
        const script = `(()=>{
          const handoff=location.hash.slice(1),key='dohc-local-app-proof';history.replaceState(null,'','/bootstrap');
          const lifetime=new AbortController();let frame,proof,stopped=false;
          const readProof=()=>{try{return sessionStorage.getItem(key);}catch{return null;}};
          const saveProof=value=>{try{if(value)sessionStorage.setItem(key,value);else sessionStorage.removeItem(key);}catch{}};
          ${stopSource}
          addEventListener('pagehide',()=>{stopped=true;lifetime.abort();frame?.remove();},{once:true});
          addEventListener('pageshow',event=>{if(event.persisted)location.reload();});
          proof=${dev ? "handoff||readProof()" : "handoff?null:readProof()"};${watchBuild}
          const request=proof?fetch('/resume',{method:'POST',headers:{'x-dohc-app-proof':proof},signal:lifetime.signal}):fetch('/session',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({handoff}),signal:lifetime.signal});
          request.then(async r=>{if(!r.ok)throw Error();const value=await r.json();if(stopped)return;proof=value.proof;saveProof(proof);
            frame=document.createElement('iframe');frame.title='Local app';frame.sandbox='allow-scripts allow-forms${options.isolated ? "" : " allow-downloads allow-popups allow-popups-to-escape-sandbox"}';frame.style='display:block;border:0;width:100%;height:100vh';
            const host=${hostActions};const broker=(${appBrokerSource})(frame,(body,signal,request)=>{if(body.op==='backend.upload'){const{bytes,...meta}=body;return fetch('/backend',{method:'POST',headers:{'content-type':'application/octet-stream','x-dohc-app-proof':proof,'x-dohc-app-activated':request.activated?'1':'0','x-dohc-app-meta':encodeURIComponent(JSON.stringify(meta))},body:bytes,signal});}return fetch(body.op==='backend.file'?'/file':'/backend',{method:'POST',headers:{'content-type':'application/json','x-dohc-app-proof':proof,'x-dohc-app-activated':request.activated?'1':'0'},body:request.bodyJson??JSON.stringify(body),signal});},lifetime.signal,${observe},${brokerLimits},host);
            addEventListener('message',event=>{if(event.source!==frame.contentWindow)return;const scheme=event.data?.kind==='dohc-color-scheme'?event.data.scheme:null;if(scheme==='light'||scheme==='dark')frame.style.colorScheme=scheme;const message=event.data?.kind==='dohc-app-error'?event.data.message:null;if(typeof message==='string')${crashed};},{signal:lifetime.signal});
            frame.srcdoc=value.html;document.body.append(frame);const enter=()=>{const at=document.activeElement;if(document.hasFocus()&&(at===document.body||at===frame))frame.contentWindow?.focus();};frame.addEventListener('load',enter,{signal:lifetime.signal});addEventListener('focus',enter,{signal:lifetime.signal});const status=document.getElementById('status');status.textContent='';status.style.margin='0';
            ${eventLoop}
            ${browserLifetime}
          }).catch(()=>{if(!stopped)stop();});
        })();`;
        // This page has nothing to focus of its own. Focus that lands on it, as when dohc opens the app, goes on into
        // the app, so the app's first key press reaches it.
        const scriptHash = `'sha256-${createHash("sha256").update(script).digest("base64")}'`;
        // In dohc's tab, main stops every navigation of the app frame and sends an outside link to the browser, so the
        // frame's navigations must reach main. A browser has no such gate, so there the frame stays on this origin, and
        // the app document opens a plain link to another site in a new tab.
        const frameSources = launchOptions?.keepAlive ? "'self' http: https: mailto:" : "'self'";
        const resources = options.isolated
          ? "connect-src 'self'; img-src data: blob:; font-src data:; media-src data: blob:; frame-src 'self'"
          : `connect-src http: https: ws: wss:; img-src data: blob: http: https:; font-src data: http: https:; media-src data: blob: http: https:; frame-src ${frameSources}`;
        const csp = `default-src 'none'; script-src ${scriptHash} ${document.scriptSources.join(" ")}; style-src 'unsafe-inline'; ${resources}; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
        const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Local app</title><style>${BOOTSTRAP_STYLE}</style></head><body><p id="status" role="status">Opening app</p><script>${script}</script></body></html>`;
        const server = createServer(async (request, response) => {
          const abort = new AbortController(),
            requestAborted = () => abort.abort(),
            responseClosed = () => {
              if (!response.writableEnded) abort.abort();
            };
          request.once("aborted", requestAborted);
          response.once("close", responseClosed);
          // A file can take longer than any fixed limit. Its request waits at most 15 s between chunks. An upload's
          // answer waits as long as a server's Collection takes the file: a minute and the file at 128 KiB/s, and 30 s more.
          const streamed =
            request.url === "/file" ||
            (request.url === "/backend" &&
              request.headers["content-type"] === "application/octet-stream");
          const idle = new AbortController();
          let idleTimer: NodeJS.Timeout | undefined;
          const renew = (ms = 15_000) => {
            clearTimeout(idleTimer);
            idleTimer = setTimeout(
              () => idle.abort(new DOMException("The app request timed out.", "TimeoutError")),
              ms,
            );
          };
          if (streamed) renew();
          // Node's own request limit is off, so a body that stops arriving ends here.
          const stalled = () => {
            if (!request.complete) request.destroy();
          };
          let timeoutSignal = streamed ? idle.signal : AbortSignal.timeout(15_000);
          timeoutSignal.addEventListener("abort", stalled, { once: true });
          let activeSignal = AbortSignal.any([requestSignal, abort.signal, timeoutSignal]);
          const checkHandoff = async () => {
            try {
              await check(activeSignal);
            } catch (error) {
              if (options.checkOnHandoff && !abort.signal.aborted && !requestSignal.aborted) {
                reply(response, 404);
                ended.abort("needs-approval");
                void stop();
              }
              throw error;
            }
          };
          let admitted = false,
            eventsAdmitted = false;
          try {
            const url = new URL(request.url ?? "/", origin);
            if (
              request.headers.host !== new URL(origin).host ||
              url.origin !== origin ||
              url.search ||
              url.hash ||
              ![
                "/bootstrap",
                "/session",
                "/resume",
                "/backend",
                "/file",
                "/events",
                "/status",
                "/host",
                "/close",
              ].includes(url.pathname)
            )
              return reply(response, 404);
            current();
            if (request.method === "GET" && url.pathname === "/bootstrap") {
              response.writeHead(200, {
                ...common,
                "content-type": "text/html; charset=utf-8",
                "content-security-policy": csp,
                ...(options.isolated && { "x-dns-prefetch-control": "off" }),
                "cross-origin-opener-policy": "same-origin",
              });
              response.end(html);
              return;
            }
            if (request.method !== "POST" || request.headers.origin !== origin)
              return reply(response, 404);
            if (url.pathname === "/session") {
              if (!handoffDigest || pending >= maxPending) return reply(response, 404);
              pending++;
              admitted = true;
              const body = await readJson(request, 1024, activeSignal);
              if (
                !exact(body, ["handoff"]) ||
                typeof body.handoff !== "string" ||
                body.handoff.length !== 43 ||
                digest(body.handoff) !== handoffDigest
              )
                return reply(response, 404);
              current();
              handoffDigest = null;
              if (options.isolated || options.checkOnHandoff) {
                await checkHandoff();
                current();
              }
              hardExpires = launchOptions?.keepAlive ? Infinity : Date.now() + SESSION_MS;
              expires = launchOptions?.keepAlive ? Infinity : Date.now() + IDLE_MS;
              const html = stagedHtml;
              stagedHtml = undefined;
              releaseStage();
              return reply(response, 200, { proof, html });
            }
            if (
              handoffDigest !== null ||
              typeof request.headers["x-dohc-app-proof"] !== "string" ||
              digest(request.headers["x-dohc-app-proof"]) !== digest(proof)
            )
              return reply(response, 404);
            if (url.pathname === "/close") {
              response.once("finish", () => {
                void stop();
              });
              return reply(response, 204);
            }
            expires = lasting ? Infinity : Math.min(hardExpires, Date.now() + IDLE_MS);
            if (url.pathname === "/status")
              return reply(response, 204, undefined, dev && { "x-dohc-app-build": build });
            if (url.pathname === "/host") {
              // 16 KiB holds the longest body any action accepts: a 2,000-character agent message.
              const action = hostGate.accept(await readJson(request, 16_384, activeSignal));
              if (!action) return reply(response, 404);
              if ("reject" in action) return reply(response, action.reject.status);
              const activated =
                launchOptions?.keepAlive === true &&
                request.headers["x-dohc-app-activated"] === "1";
              return reply(response, 200, await action.run({ activated, signal: activeSignal }));
            }
            if (url.pathname === "/events") {
              if (eventsPending >= MAX_EVENTS_PENDING) return reply(response, 429);
              eventsPending++;
              eventsAdmitted = true;
              timeoutSignal.removeEventListener("abort", stalled);
              timeoutSignal = AbortSignal.timeout(MAX_EVENTS_HOLD_MS + 5_000);
              timeoutSignal.addEventListener("abort", stalled, { once: true });
              activeSignal = AbortSignal.any([requestSignal, abort.signal, timeoutSignal]);
              const parsed = parseEventsRequest(await readJson(request, 4096, activeSignal));
              if (!parsed) return reply(response, 400);
              if (!options.backend.datasetRevisions || !options.backend.subscribeDatasetChanges)
                return reply(response, 204);
              const deadline = Date.now() + parsed.holdMs;
              let woken = false,
                wake: (() => void) | null = null;
              const unsubscribe = options.backend.subscribeDatasetChanges(
                publicationId,
                authorityRevision,
                () => {
                  woken = true;
                  wake?.();
                },
                visitor,
              );
              try {
                for (;;) {
                  woken = false;
                  activeSignal.throwIfAborted();
                  current();
                  const revisions = options.backend.datasetRevisions(
                    publicationId,
                    authorityRevision,
                    visitor,
                  );
                  if (revisions === null) return reply(response, 204);
                  const changed = diffDatasetRevisions(revisions, parsed.since);
                  const remaining = deadline - Date.now();
                  if (changed.length > 0 || remaining <= 0)
                    return reply(response, 200, { changed });
                  if (woken) continue;
                  await new Promise<void>((resolve) => {
                    const finish = () => {
                      wake = null;
                      clearTimeout(timer);
                      activeSignal.removeEventListener("abort", finish);
                      resolve();
                    };
                    wake = finish;
                    const timer = setTimeout(finish, remaining);
                    timer.unref?.();
                    activeSignal.addEventListener("abort", finish, { once: true });
                    if (woken || activeSignal.aborted) finish();
                  });
                }
              } finally {
                wake = null;
                unsubscribe();
              }
            }
            if (!["/backend", "/file", "/resume"].includes(url.pathname))
              return reply(response, 404);
            const fileRoute = url.pathname === "/file",
              lane = fileRoute ? fileBudget : callBudget;
            const now = Date.now();
            for (const bucket of [callBudget, fileBudget])
              bucket.tokens = Math.min(
                bucket.burst,
                bucket.tokens + (now - updated) / bucket.refillMs,
              );
            updated = now;
            if (pending >= maxPending)
              return reply(response, 429, {
                code: "rate_limited",
                message: `Rate limit reached: at most ${maxPending} concurrent requests allowed (${pending} currently in flight). Wait for an active request to finish, then try again.`,
              });
            // A call waited out in full can sit a rounding error below one.
            if (lane.tokens < 1 - 1e-9) {
              const retryAfterMs = Math.max(1, Math.ceil((1 - lane.tokens) * lane.refillMs));
              return reply(
                response,
                429,
                {
                  code: "rate_limited",
                  message: `Rate limit reached: ${lane.burst} of ${lane.burst} ${fileRoute ? "file reads" : "requests"} used in the ${formatRateLimitDuration(lane.burst * lane.refillMs)} burst window (refills 1 ${fileRoute ? "file read" : "request"} every ${formatRateLimitDuration(lane.refillMs)}). Try again in ${formatRateLimitDuration(retryAfterMs)}.`,
                  retryAfterMs,
                },
                { "retry-after": String(Math.max(1, Math.ceil(retryAfterMs / 1000))) },
              );
            }
            lane.tokens--;
            pending++;
            admitted = true;
            if (url.pathname === "/resume") {
              if (options.isolated || options.checkOnHandoff) await checkHandoff();
              const latest = options.backend.browserPublication(publicationId);
              if (latest.authorityRevision !== authorityRevision) return reply(response, 404);
              const resumed = appDocument(files);
              activeSignal.throwIfAborted();
              current();
              return reply(response, 200, { proof, html: resumed.html });
            }
            // The app frame has neither the proof nor this origin. Only dohc's tab can claim a click, though: a session
            // for a browser handed its URL, and so its proof, to whoever asked, an agent included, which can send this header.
            const activated =
              launchOptions?.keepAlive === true && request.headers["x-dohc-app-activated"] === "1";
            if (fileRoute && request.headers["content-type"] !== "application/json")
              return reply(response, 400);
            if (request.headers["content-type"] === "application/octet-stream") {
              const rawMeta = request.headers["x-dohc-app-meta"];
              if (typeof rawMeta !== "string" || !rawMeta || rawMeta.length > 4096)
                return reply(response, 400);
              let meta: unknown;
              try {
                meta = JSON.parse(decodeURIComponent(rawMeta));
              } catch {
                return reply(response, 400);
              }
              if (
                !exact(
                  meta,
                  ["id", "op", "idempotencyKey", "name", "contentType", "byteLength"],
                  ["dataset"],
                ) ||
                meta.op !== "backend.upload" ||
                typeof meta.id !== "string" ||
                meta.id.length > 64 ||
                !/^[A-Za-z0-9_-]+$/.test(meta.id)
              )
                return reply(response, 400);
              const input = parseAppBackendUploadMeta({
                authorityRevision,
                idempotencyKey: meta.idempotencyKey,
                name: meta.name,
                contentType: meta.contentType,
                byteLength: meta.byteLength,
                ...(Object.hasOwn(meta, "dataset") ? { dataset: meta.dataset } : {}),
              });
              const bytes = await readBinary(request, input.byteLength, activeSignal, renew);
              renew(90_000 + Math.ceil(input.byteLength / 131.072));
              if (bytes.byteLength !== input.byteLength) return reply(response, 400);
              const uploaded = await requestData(
                publicationId,
                "upload",
                { ...input, bytes },
                activeSignal,
                activated,
                visitor,
              );
              activeSignal.throwIfAborted();
              current();
              const json = JSON.stringify(uploaded),
                size = Buffer.byteLength(json);
              if (size > APP_BACKEND_RESULT_BYTES) return reply(response, 503);
              return replyJson(response, 200, json, undefined, size);
            }
            const body = await readJson(
              request,
              APP_BACKEND_BULK_LIMITS.requestBytes,
              activeSignal,
            );
            if (fileRoute) clearTimeout(idleTimer);
            if (!body || typeof body !== "object" || Array.isArray(body))
              return reply(response, 400);
            const row = body as Record<string, unknown>;
            if (
              typeof row.id !== "string" ||
              row.id.length > 64 ||
              !/^[A-Za-z0-9_-]+$/.test(row.id)
            )
              return reply(response, 400);
            if (fileRoute !== (row.op === "backend.file")) return reply(response, 400);
            const collection = row.op === "collection.list" || row.op === "collection.create";
            if (
              row.op !== "backend.invoke" &&
              Buffer.byteLength(JSON.stringify(row)) >
                (collection ? APP_COLLECTION_REQUEST_BYTES : APP_BACKEND_REQUEST_BYTES)
            )
              return reply(response, 413);
            let result: unknown;
            if (
              row.op === "collection.list" &&
              (exact(row, ["id", "op", "limit"]) || exact(row, ["id", "op", "limit", "afterPath"]))
            ) {
              if (!isAppCollectionPageRequest(row.limit, row.afterPath))
                return reply(response, 400);
              result = await requestData(
                publicationId,
                "list",
                {
                  authorityRevision,
                  limit: row.limit,
                  ...(row.afterPath === undefined ? {} : { afterPath: row.afterPath }),
                },
                activeSignal,
                activated,
                visitor,
              );
            } else if (
              row.op === "collection.create" &&
              exact(row, ["id", "op", "idempotencyKey", "fields"])
            ) {
              const input = parseAppCollectionCreateRequest({
                authorityRevision,
                idempotencyKey: row.idempotencyKey,
                fields: row.fields,
              });
              result = await requestData(
                publicationId,
                "create",
                input,
                activeSignal,
                activated,
                visitor,
              );
            } else if (
              row.op === "backend.attempt" &&
              exact(row, ["id", "op", "operation", "request"], ["dataset"])
            ) {
              const identity = parseAppBackendInvokeRequest({
                authorityRevision,
                operation: row.operation,
                idempotencyKey: "attempt",
                input: {},
                ...(Object.hasOwn(row, "dataset") ? { dataset: row.dataset } : {}),
              });
              result = await requestData(
                publicationId,
                "attempt",
                {
                  authorityRevision,
                  operation: identity.operation,
                  ...(identity.dataset === undefined ? {} : { dataset: identity.dataset }),
                  ...parseDatasetAttemptRequest(row.request),
                },
                activeSignal,
                activated,
                visitor,
              );
            } else if (
              row.op === "backend.invoke" &&
              exact(
                row,
                ["id", "op", "operation", "idempotencyKey", "input"],
                ["dataset", "readOnly"],
              )
            ) {
              if (Object.hasOwn(row, "readOnly") && row.readOnly !== true)
                return reply(response, 400);
              // Every backend parses an invoke's whole request before it acts, so its input is walked once.
              result = await requestData(
                publicationId,
                row.readOnly === true ? "query" : "invoke",
                {
                  authorityRevision,
                  operation: row.operation,
                  idempotencyKey: row.idempotencyKey,
                  input: row.input,
                  ...(Object.hasOwn(row, "dataset") ? { dataset: row.dataset } : {}),
                },
                activeSignal,
                activated,
                visitor,
              );
            } else if (
              row.op === "backend.external" &&
              exact(row, ["id", "op", "operation", "input"]) &&
              options.backend.external
            ) {
              if (
                typeof row.operation !== "string" ||
                !/^[a-z][A-Za-z0-9_-]{0,63}$/.test(row.operation)
              )
                return reply(response, 400);
              result = await options.backend.external(
                publicationId,
                { authorityRevision, operation: row.operation, input: row.input },
                activeSignal,
                visitor,
              );
            } else if (
              row.op === "backend.file" &&
              exact(row, ["id", "op", "fileId", "operation", "input"], ["dataset"])
            ) {
              if (
                typeof row.fileId !== "string" ||
                row.fileId.length > 128 ||
                !/^[A-Za-z0-9_-]{16,128}$/.test(row.fileId)
              )
                return reply(response, 400);
              const input = parseAppBackendInvokeRequest({
                authorityRevision: authorityRevision,
                idempotencyKey: "file-read",
                operation: row.operation,
                input: row.input,
                ...(Object.hasOwn(row, "dataset") ? { dataset: row.dataset } : {}),
              });
              const downloaded = await options.backend.readBrowserFile(
                publicationId,
                {
                  authorityRevision: input.authorityRevision,
                  fileId: row.fileId,
                  operation: input.operation,
                  input: input.input,
                  ...(input.dataset === undefined ? {} : { dataset: input.dataset }),
                },
                activeSignal,
                visitor,
              );
              activeSignal.throwIfAborted();
              current();
              if (
                !downloaded ||
                typeof downloaded !== "object" ||
                Array.isArray(downloaded) ||
                !("file" in downloaded) ||
                !("bytes" in downloaded) ||
                !(downloaded.bytes instanceof Uint8Array)
              )
                return reply(response, 503);
              const file = parseAppBackendFile(downloaded.file);
              if (
                downloaded.bytes.byteLength !== file.byteLength ||
                downloaded.bytes.byteLength > APP_BACKEND_UPLOAD_BYTES
              )
                return reply(response, 503);
              response.writeHead(200, {
                ...common,
                "content-type": "application/octet-stream",
                "x-dohc-app-file": encodeURIComponent(JSON.stringify(file)),
              });
              response.end(downloaded.bytes);
              return;
            } else return reply(response, 400);
            activeSignal.throwIfAborted();
            current();
            const bulk =
              !!result &&
              typeof result === "object" &&
              (result as { profile?: unknown }).profile === "bulk";
            const json = JSON.stringify(result),
              bytes = Buffer.byteLength(json);
            if (
              bytes >
              (collection
                ? APP_COLLECTION_RESPONSE_BYTES
                : bulk
                  ? BULK_INVOKE_REPLY_BYTES
                  : APP_BACKEND_RESULT_BYTES)
            )
              return reply(response, 503);
            return replyJson(response, 200, json, undefined, bytes);
          } catch (error) {
            if (
              eventsAdmitted &&
              !abort.signal.aborted &&
              !(error instanceof LocalAppUnavailableError)
            )
              isAlive();
            if (!response.headersSent && !response.destroyed) {
              if (isAppBackendRuntimeError(error)) {
                try {
                  activeSignal.throwIfAborted();
                  current();
                  return reply(response, 200, parseAppBackendRefusal(error.refusal), {
                    "x-dohc-app-refusal": "1",
                  });
                } catch {}
              }
              if (error instanceof AppBackendLimitError)
                return reply(response, 413, { error: error.message });
              if (error instanceof LocalAppRateLimitError) {
                return reply(
                  response,
                  429,
                  {
                    code: "rate_limited",
                    message: error.message || "Rate limit reached. Wait a moment and try again.",
                    ...(error.retryAfterMs !== undefined
                      ? { retryAfterMs: error.retryAfterMs }
                      : {}),
                  },
                  error.retryAfterMs !== undefined
                    ? { "retry-after": String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))) }
                    : undefined,
                );
              }
              if (error instanceof LocalAppConflictError) return reply(response, 409);
              let timedOut =
                timeoutSignal.aborted && !abort.signal.aborted && !requestSignal.aborted;
              if (timedOut) {
                try {
                  current();
                } catch {
                  timedOut = false;
                }
              }
              reply(
                response,
                error instanceof RangeError
                  ? 413
                  : error instanceof LocalAppUnavailableError || timedOut
                    ? 503
                    : 404,
              );
            }
          } finally {
            clearTimeout(idleTimer);
            timeoutSignal.removeEventListener("abort", stalled);
            request.removeListener("aborted", requestAborted);
            response.removeListener("close", responseClosed);
            if (admitted) pending--;
            if (eventsAdmitted) eventsPending--;
          }
        });
        server.requestTimeout = 0;
        server.headersTimeout = 10_000;
        server.maxConnections = highBudget ? 24 : 16;
        let stopped: Promise<void> | undefined;
        const stop = () =>
          (stopped ??= Promise.resolve().then(async () => {
            if (!ended.signal.aborted) ended.abort("ended");
            requestSignal.removeEventListener("abort", onAbort);
            controller.abort();
            sessions.delete(stop);
            clearInterval(expiry);
            clearInterval(approvalCheck);
            stagedHtml = undefined;
            releaseStage();
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
          }));
        const onAbort = () => {
          void stop();
        };
        const isAlive = () => {
          if (ended.signal.aborted || requestSignal.aborted) return false;
          if (Date.now() >= expires) {
            ended.abort("ended");
            void stop();
            return false;
          }
          try {
            options.backend.assertBrowserPublication(publicationId, authorityRevision);
          } catch (error) {
            if (error instanceof LocalAppUnavailableError) return true;
            ended.abort("needs-approval");
            void stop();
            return false;
          }
          return true;
        };
        const expiry = setInterval(isAlive, 1000);
        expiry.unref();
        let checking = false;
        const approvalCheck =
          launchOptions?.keepAlive && options.backend.checkBrowserPublication
            ? setInterval(() => {
                if (checking || !isAlive()) return;
                checking = true;
                void check(AbortSignal.any([requestSignal, AbortSignal.timeout(15_000)]))
                  .catch((error) => {
                    if (
                      !requestSignal.aborted &&
                      !(error instanceof LocalAppUnavailableError) &&
                      (options.isolated ||
                        options.checkOnHandoff ||
                        !(error instanceof DOMException && error.name === "TimeoutError"))
                    ) {
                      ended.abort("needs-approval");
                      void stop();
                    }
                  })
                  .finally(() => {
                    checking = false;
                  });
              }, 15_000)
            : undefined;
        approvalCheck?.unref();
        try {
          trackInternalLoopbackServer(server);
          await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(dev?.port ?? 0, "127.0.0.1", resolve);
          });
          const address = server.address();
          if (!address || typeof address === "string") throw Error("Could not open the local app.");
          origin = `http://127.0.0.1:${address.port}`;
          sessions.add(stop);
          requestSignal.addEventListener("abort", onAbort, { once: true });
          if (requestSignal.aborted || closed) {
            await stop();
            throw Error("The local app session ended.");
          }
          onData?.({ kind: "files", digest: appFilesDigest(files) });
          return {
            url: origin + "/bootstrap#" + (dev ? proof : handoff),
            ended: ended.signal,
            isAlive,
            stop,
          };
        } catch (error) {
          await stop();
          throw error;
        }
      } catch (error) {
        releaseStage();
        throw error;
      } finally {
        preparing--;
      }
    },
  };
  return host;
}
