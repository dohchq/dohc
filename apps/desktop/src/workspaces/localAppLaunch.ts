import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createAppDocument } from "@dohc/app-browser/document";
import { attachAppCollectionBroker, type AppOpenCollectionRequest } from "@dohc/app-browser/broker";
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
  assertAppBackendUploadBytes,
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
import { encodeTransactionalRecordKey } from "../ipc/bridgeContract";
import { palette } from "../renderer/tokens";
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
  ): Promise<unknown>;
  external?(
    publicationId: string,
    input: { authorityRevision: number; operation: string; input: unknown },
    signal: AbortSignal,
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
  ): Promise<unknown>;
  datasetRevisions?(
    publicationId: string,
    authorityRevision: number,
  ): Record<string, number> | null;
  subscribeDatasetChanges?(
    publicationId: string,
    authorityRevision: number,
    onWake: () => void,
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
export type AppLaunchActions = {
  onNotice?(notice: AppNotice): void;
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
export const isAgentMessageText = (value: unknown): value is string =>
  typeof value === "string" &&
  value.trim() !== "" &&
  value.length <= 2000 &&
  !/[^\P{Cc}\n]/u.test(value);
export interface LocalAppLaunchHost {
  launch(publicationId: string, signal: AbortSignal): Promise<string>;
  /** keepAlive: dohc's own tab, which renews the session, gates the app frame's navigations in main, and credits a click in the frame. Main returns its URL only to the window that asked, and admits only a webview loading it; `/session` accepts only this origin. */
  launchSession(
    publicationId: string,
    signal: AbortSignal,
    options?: AppLaunchActions & { keepAlive?: boolean; observeBroker?: boolean },
  ): Promise<LocalAppLaunchSession>;
  close(): Promise<void>;
}
export interface AppNotice {
  message: string;
  detail?: string;
}
const isAppNoticeLine = (value: unknown, max: number): value is string =>
  typeof value === "string" &&
  value.trim() !== "" &&
  value.length <= max &&
  !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
export interface LocalAppLaunchSession {
  url: string;
  ended: AbortSignal;
  isAlive(): boolean;
  stop(): Promise<void>;
}
// An app's frame is transparent. Its document reports whether the app uses a light or dark color scheme, and the
// frame's background follows it, so an app that paints no background shows its own scheme's page, as in a browser
// tab. This page's own words, before the app opens and after it ends, get dohc's colors.
const BOOTSTRAP_STYLE =
  `body{margin:0}iframe{background:Canvas}body:not(:has(iframe)){background:${palette.light.bg};color:${palette.light.ink}}` +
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
  NOTICE_COOLDOWN_MS = 5_000,
  OPEN_COLLECTION_COOLDOWN_MS = 5_000,
  ASK_AGENT_COOLDOWN_MS = 10_000,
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
): Promise<Uint8Array> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of request) {
    signal.throwIfAborted();
    size += part.length;
    if (size > maxBytes)
      throw new AppBackendLimitError(
        appBackendLimit("Attachment upload", maxBytes, size, "bytes", true),
      );
    parts.push(Buffer.from(part));
  }
  signal.throwIfAborted();
  return Buffer.concat(parts, size);
}

/** Each approved local app gets its own loopback origin and an opaque, credential-free child frame. */
export async function createLocalAppLaunchHost(options: {
  backend: LocalAppLaunchBackend;
  lifetime: AbortSignal;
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
      if (closed || sessions.size + preparing >= MAX_SESSIONS)
        throw Error("Close another app before opening this one.");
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
        const { authorityRevision, files } = options.backend.browserPublication(publicationId);
        const checkSignal = AbortSignal.any([
          signal,
          options.lifetime,
          AbortSignal.timeout(15_000),
        ]);
        const checked = options.backend
          .checkBrowserPublication?.(publicationId, authorityRevision, checkSignal)
          .catch((error: unknown) => {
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
        const handoff = token(),
          proof = token(),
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
        const onNotice = launchOptions?.keepAlive ? launchOptions.onNotice : undefined;
        const beginOpenCollection =
          launchOptions?.keepAlive && options.backend.openCollection
            ? launchOptions.beginOpenCollection
            : undefined;
        const workSummary =
          launchOptions?.keepAlive && launchOptions.workSummary
            ? options.backend.workSummary
            : undefined;
        const beginOpenAccess = launchOptions?.keepAlive
          ? launchOptions.beginOpenAccess
          : undefined;
        const beginAskAgent = launchOptions?.keepAlive ? launchOptions.beginAskAgent : undefined;
        const beginOpenFile = launchOptions?.keepAlive ? launchOptions.beginOpenFile : undefined;
        let asking = false,
          nextAskAt = 0;
        let handoffDigest: string | null = digest(handoff),
          origin = "",
          pending = 0,
          eventsPending = 0,
          updated = Date.now(),
          nextNoticeAt = 0,
          nextOpenAt = 0;
        let expires = Date.now() + HANDOFF_MS,
          hardExpires = expires;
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
        const browserLifetime = launchOptions?.keepAlive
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
        const hostActions = [
          onNotice
            ? "notice:n=>fetch('/notice',{method:'POST',headers:{'content-type':'application/json','x-dohc-app-proof':proof},body:JSON.stringify(n),signal:lifetime.signal}).then(async r=>r.ok&&(await r.json()).recorded===true)"
            : "",
          beginOpenCollection
            ? "openCollection:(n,a)=>fetch('/open',{method:'POST',headers:{'content-type':'application/json','x-dohc-app-proof':proof,'x-dohc-app-activated':a.activated?'1':'0'},body:JSON.stringify(n),signal:lifetime.signal}).then(async r=>r.ok&&(await r.json())===true)"
            : "",
          workSummary
            ? "workSummary:after=>fetch('/work-summary',{method:'POST',headers:{'content-type':'application/json','x-dohc-app-proof':proof},body:JSON.stringify({after}),signal:lifetime.signal}).then(r=>r.ok?r.json():{on:false})"
            : "",
          beginOpenAccess
            ? "openAccess:a=>fetch('/open-access',{method:'POST',headers:{'x-dohc-app-proof':proof,'x-dohc-app-activated':a.activated?'1':'0'},signal:lifetime.signal}).then(async r=>r.ok&&(await r.json())===true)"
            : "",
          beginAskAgent
            ? "askAgent:(n,a)=>fetch('/ask-agent',{method:'POST',headers:{'content-type':'application/json','x-dohc-app-proof':proof,'x-dohc-app-activated':a.activated?'1':'0'},body:JSON.stringify(n),signal:lifetime.signal}).then(r=>r.ok?r.json():'unavailable')"
            : "",
          beginOpenFile
            ? "openFile:(n,a)=>fetch('/open-file',{method:'POST',headers:{'content-type':'application/json','x-dohc-app-proof':proof,'x-dohc-app-activated':a.activated?'1':'0'},body:JSON.stringify(n),signal:lifetime.signal}).then(async r=>r.ok&&(await r.json())===true)"
            : "",
        ]
          .filter(Boolean)
          .join(",");
        const hasEvents = Boolean(
          options.backend.datasetRevisions &&
          options.backend.subscribeDatasetChanges &&
          options.backend.datasetRevisions(publicationId, authorityRevision) !== null,
        );
        const eventLoop = hasEvents
          ? `let since={},backoff=500;const watch=async()=>{while(!stopped&&!lifetime.signal.aborted){if(document.hidden){await new Promise(ok=>{const go=()=>{if(!document.hidden||lifetime.signal.aborted){document.removeEventListener('visibilitychange',go);lifetime.signal.removeEventListener('abort',go);ok();}};document.addEventListener('visibilitychange',go);lifetime.signal.addEventListener('abort',go);go();});continue;}try{const er=await fetch('/events',{method:'POST',headers:{'content-type':'application/json','x-dohc-app-proof':proof},body:JSON.stringify({since,holdMs:${MAX_EVENTS_HOLD_MS}}),signal:lifetime.signal});if(er.status===204||er.status===404)return;if(!er.ok)throw Error();const payload=await er.json();if(stopped)return;backoff=500;if(Array.isArray(payload?.changed)){for(const item of payload.changed){if(item&&typeof item.dataset==='string'&&typeof item.revision==='number'){since[item.dataset]=Math.max(since[item.dataset]||0,item.revision);broker.notifyDatasetChanged(item.dataset,item.revision);}}}}catch{if(stopped||lifetime.signal.aborted)return;await new Promise(ok=>{const t=setTimeout(ok,backoff);lifetime.signal.addEventListener('abort',()=>{clearTimeout(t);ok();},{once:true});});backoff=Math.min(5000,backoff*2);}}};void watch();`
          : "";
        const script = `(()=>{
          const handoff=location.hash.slice(1),key='dohc-local-app-proof';history.replaceState(null,'','/bootstrap');
          const lifetime=new AbortController();let frame,proof,stopped=false;
          const readProof=()=>{try{return sessionStorage.getItem(key);}catch{return null;}};
          const saveProof=value=>{try{if(value)sessionStorage.setItem(key,value);else sessionStorage.removeItem(key);}catch{}};
          const stop=()=>{if(stopped)return;stopped=true;saveProof(null);if(proof)fetch('/close',{method:'POST',headers:{'x-dohc-app-proof':proof},keepalive:true}).catch(()=>{});lifetime.abort();frame?.remove();const status=document.getElementById('status');status.style.margin='';status.textContent='This app session ended. Open the app again in dohc.';};
          addEventListener('pagehide',()=>{stopped=true;lifetime.abort();frame?.remove();},{once:true});
          addEventListener('pageshow',event=>{if(event.persisted)location.reload();});
          proof=handoff?null:readProof();
          const request=proof?fetch('/resume',{method:'POST',headers:{'x-dohc-app-proof':proof},signal:lifetime.signal}):fetch('/session',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({handoff}),signal:lifetime.signal});
          request.then(async r=>{if(!r.ok)throw Error();const value=await r.json();if(stopped)return;proof=value.proof;saveProof(proof);
            frame=document.createElement('iframe');frame.title='Local app';frame.sandbox='allow-scripts allow-forms allow-downloads allow-popups allow-popups-to-escape-sandbox';frame.style='display:block;border:0;width:100%;height:100vh';
            const broker=(${attachAppCollectionBroker.toString()})(frame,(body,signal,request)=>{if(body.op==='backend.upload'){const{bytes,...meta}=body;return fetch('/backend',{method:'POST',headers:{'content-type':'application/octet-stream','x-dohc-app-proof':proof,'x-dohc-app-activated':request.activated?'1':'0','x-dohc-app-meta':encodeURIComponent(JSON.stringify(meta))},body:bytes,signal});}return fetch(body.op==='backend.file'?'/file':'/backend',{method:'POST',headers:{'content-type':'application/json','x-dohc-app-proof':proof,'x-dohc-app-activated':request.activated?'1':'0'},body:request.bodyJson??JSON.stringify(body),signal});},lifetime.signal,${observe},${brokerLimits},{${hostActions}});
            addEventListener('message',event=>{const scheme=event.data?.kind==='dohc-color-scheme'?event.data.scheme:null;if(event.source===frame.contentWindow&&(scheme==='light'||scheme==='dark'))frame.style.colorScheme=scheme;},{signal:lifetime.signal});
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
        const csp = `default-src 'none'; script-src ${scriptHash} ${document.scriptSources.join(" ")}; style-src 'unsafe-inline'; connect-src http: https: ws: wss:; img-src data: blob: http: https:; font-src data: http: https:; media-src data: blob: http: https:; frame-src ${frameSources}; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
        const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Local app</title><style>${BOOTSTRAP_STYLE}</style></head><body><p id="status" role="status">Opening app</p><script>${script}</script></body></html>`;
        const server = createServer(async (request, response) => {
          const abort = new AbortController(),
            requestAborted = () => abort.abort(),
            responseClosed = () => {
              if (!response.writableEnded) abort.abort();
            };
          request.once("aborted", requestAborted);
          response.once("close", responseClosed);
          const timeoutMs =
            request.url === "/backend" &&
            request.headers["content-type"] === "application/octet-stream"
              ? 90_000
              : 15_000;
          let timeoutSignal = AbortSignal.timeout(timeoutMs);
          let activeSignal = AbortSignal.any([requestSignal, abort.signal, timeoutSignal]);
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
                "/notice",
                "/open",
                "/work-summary",
                "/open-access",
                "/ask-agent",
                "/open-file",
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
            expires = launchOptions?.keepAlive
              ? Infinity
              : Math.min(hardExpires, Date.now() + IDLE_MS);
            if (url.pathname === "/status") return reply(response, 204);
            if (url.pathname === "/open") {
              if (!beginOpenCollection || !options.backend.openCollection)
                return reply(response, 404);
              if (request.headers["x-dohc-app-activated"] !== "1")
                return reply(response, 200, false);
              const now = Date.now();
              if (now < nextOpenAt) return reply(response, 200, false);
              nextOpenAt = now + OPEN_COLLECTION_COOLDOWN_MS;
              let accepted = false;
              try {
                const show = beginOpenCollection();
                if (!show) return reply(response, 200, false);
                const body = await readJson(request, 4096, activeSignal);
                if (
                  exact(body, ["table", "history"], ["dataset", "record"]) &&
                  typeof body.table === "string" &&
                  typeof body.history === "boolean" &&
                  (!Object.hasOwn(body, "dataset") ||
                    (typeof body.dataset === "string" &&
                      body.dataset !== "" &&
                      validEventAlias(body.dataset))) &&
                  // A record opens in the side panel, which History would take.
                  (!Object.hasOwn(body, "record") ||
                    (!body.history && encodeTransactionalRecordKey(body.record) !== undefined))
                ) {
                  const recordKey = encodeTransactionalRecordKey(body.record);
                  accepted = await options.backend.openCollection(
                    publicationId,
                    authorityRevision,
                    {
                      table: body.table,
                      history: body.history,
                      ...(typeof body.dataset === "string" ? { dataset: body.dataset } : {}),
                    },
                    activeSignal,
                    (target) => {
                      activeSignal.throwIfAborted();
                      current();
                      return show(recordKey ? { ...target, recordKey } : target);
                    },
                  );
                }
              } catch {}
              return reply(response, 200, accepted === true);
            }
            if (url.pathname === "/work-summary") {
              if (!workSummary) return reply(response, 404);
              const body = await readJson(request, 256, activeSignal);
              if (
                !exact(body, ["after"]) ||
                typeof body.after !== "number" ||
                !Number.isSafeInteger(body.after) ||
                body.after < 0
              )
                return reply(response, 400);
              current();
              const read = workSummary(publicationId, authorityRevision);
              if (!read) return reply(response, 200, { on: false });
              if (options.countWorkSummary && pending >= maxPending) return reply(response, 429);
              const run = options.countWorkSummary?.();
              if (run) {
                pending++;
                admitted = true;
                await run;
                activeSignal.throwIfAborted();
                current();
              }
              const arrivals = read(body.after);
              return reply(response, 200, arrivals ? { on: true, arrivals } : { on: false });
            }
            if (url.pathname === "/open-access") {
              if (!beginOpenAccess) return reply(response, 404);
              if (request.headers["x-dohc-app-activated"] !== "1")
                return reply(response, 200, false);
              const now = Date.now();
              if (now < nextOpenAt) return reply(response, 200, false);
              nextOpenAt = now + OPEN_COLLECTION_COOLDOWN_MS;
              return reply(response, 200, beginOpenAccess()?.() === true);
            }
            if (url.pathname === "/ask-agent") {
              if (!beginAskAgent) return reply(response, 404);
              const body = await readJson(request, 16_384, activeSignal);
              if (!exact(body, [], ["text"]) || ("text" in body && !isAgentMessageText(body.text)))
                return reply(response, 400);
              if (request.headers["x-dohc-app-activated"] !== "1")
                return reply(response, 200, "unavailable");
              const text = body.text as string | undefined;
              const now = Date.now();
              // One message in flight and one per 10 s; a check for an agent sends nothing.
              if (text !== undefined && (asking || now < nextAskAt))
                return reply(response, 200, "busy");
              const ask = beginAskAgent();
              if (!ask) return reply(response, 200, "unavailable");
              if (text !== undefined) asking = true;
              try {
                const result = await ask(text);
                // Only a message sent starts the wait, so a press after setup isn't kept waiting.
                if (result === "sent") nextAskAt = Date.now() + ASK_AGENT_COOLDOWN_MS;
                current();
                return reply(response, 200, result);
              } catch {
                return reply(response, 200, "unavailable");
              } finally {
                if (text !== undefined) asking = false;
              }
            }
            if (url.pathname === "/open-file") {
              if (!beginOpenFile) return reply(response, 404);
              if (request.headers["x-dohc-app-activated"] !== "1")
                return reply(response, 200, false);
              if (Date.now() < nextOpenAt) return reply(response, 200, false);
              let opened = false;
              try {
                const open = beginOpenFile();
                // The broker passes a path of up to 1,024 characters, at most 6 bytes each in JSON.
                const body = await readJson(request, 8192, activeSignal);
                if (open && exact(body, ["path"]) && typeof body.path === "string")
                  opened = await open(body.path);
              } catch {}
              // A path that opens nothing doesn't keep the next press waiting.
              if (opened === true) nextOpenAt = Date.now() + OPEN_COLLECTION_COOLDOWN_MS;
              return reply(response, 200, opened === true);
            }
            if (url.pathname === "/notice") {
              if (!onNotice) return reply(response, 404);
              const body = await readJson(request, 4096, activeSignal);
              if (
                !exact(body, ["message"], ["detail"]) ||
                !isAppNoticeLine(body.message, 200) ||
                (Object.hasOwn(body, "detail") && !isAppNoticeLine(body.detail, 500))
              )
                return reply(response, 400);
              const now = Date.now();
              if (now < nextNoticeAt) return reply(response, 200, { recorded: false });
              nextNoticeAt = now + NOTICE_COOLDOWN_MS;
              onNotice(
                typeof body.detail === "string"
                  ? { message: body.message, detail: body.detail }
                  : { message: body.message },
              );
              return reply(response, 200, { recorded: true });
            }
            if (url.pathname === "/events") {
              if (eventsPending >= MAX_EVENTS_PENDING) return reply(response, 429);
              eventsPending++;
              eventsAdmitted = true;
              timeoutSignal = AbortSignal.timeout(MAX_EVENTS_HOLD_MS + 5_000);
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
              );
              try {
                for (;;) {
                  woken = false;
                  activeSignal.throwIfAborted();
                  current();
                  const revisions = options.backend.datasetRevisions(
                    publicationId,
                    authorityRevision,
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
            if (lane.tokens < 1) {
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
              const latest = options.backend.browserPublication(publicationId);
              if (latest.authorityRevision !== authorityRevision) return reply(response, 404);
              const resumed = appDocument(latest.files);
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
                !exact(meta, ["id", "op", "idempotencyKey", "name", "contentType"], ["dataset"]) ||
                meta.op !== "backend.upload" ||
                typeof meta.id !== "string" ||
                meta.id.length > 64 ||
                !/^[A-Za-z0-9_-]+$/.test(meta.id)
              )
                return reply(response, 400);
              const bytes = await readBinary(request, APP_BACKEND_UPLOAD_BYTES, activeSignal);
              assertAppBackendUploadBytes(bytes.byteLength);
              const input = parseAppBackendUploadMeta({
                authorityRevision,
                idempotencyKey: meta.idempotencyKey,
                name: meta.name,
                contentType: meta.contentType,
                ...(Object.hasOwn(meta, "dataset") ? { dataset: meta.dataset } : {}),
              });
              const uploaded = await options.backend.request(
                publicationId,
                "upload",
                { ...input, bytes },
                activeSignal,
                activated,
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
              result = await options.backend.request(
                publicationId,
                "list",
                {
                  authorityRevision,
                  limit: row.limit,
                  ...(row.afterPath === undefined ? {} : { afterPath: row.afterPath }),
                },
                activeSignal,
                activated,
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
              result = await options.backend.request(
                publicationId,
                "create",
                input,
                activeSignal,
                activated,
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
              result = await options.backend.request(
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
              result = await options.backend.request(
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
              response.end(Buffer.from(downloaded.bytes));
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
            request.removeListener("aborted", requestAborted);
            response.removeListener("close", responseClosed);
            if (admitted) pending--;
            if (eventsAdmitted) eventsPending--;
          }
        });
        server.requestTimeout = 15_000;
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
                void options.backend.checkBrowserPublication!(
                  publicationId,
                  authorityRevision,
                  AbortSignal.any([requestSignal, AbortSignal.timeout(15_000)]),
                )
                  .catch((error) => {
                    if (
                      !requestSignal.aborted &&
                      !(error instanceof LocalAppUnavailableError) &&
                      !(error instanceof DOMException && error.name === "TimeoutError")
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
          await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", resolve);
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
          return { url: origin + "/bootstrap#" + handoff, ended: ended.signal, isAlive, stop };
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
