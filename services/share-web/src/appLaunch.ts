import { createHash, randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { gzip as gzipCallback } from "node:zlib";
import {
  APP_PUBLICATION_MAX_BUNDLE_BYTES,
  APP_PUBLICATION_MAX_DOCUMENT_BYTES,
  APP_PUBLICATION_MAX_BLOB_BYTES,
  APP_PUBLICATION_MAX_FILES,
  APP_PUBLICATION_MAX_METADATA_BYTES,
} from "@dohc/security-contract/app-publication";
import { holdSource, readBoundedJson, TokenBucketLimiter } from "@dohc/service-http";
import {
  APP_BUNDLE_CONTENT_TYPES,
  createAppDocument,
  type AppDocumentFile,
} from "@dohc/app-browser/document";
import { parseAppLaunchConfig, type AppLaunchConfig } from "./appLaunchConfig";
import { isSessionDiscriminator } from "./sessionDiscriminator";
import type { LinkBrowserMaterial } from "./server";
import { appBrokerSource } from "@dohc/app-browser/broker";
import { forwardAppCollection } from "./appCollectionProxy";
import {
  type AppEventRevisions,
  forwardAppBackend,
  forwardAppEvents,
  relayAppEvents,
} from "./appBackendProxy";
import {
  APP_BACKEND_CHANGES_HEADER,
  APP_BACKEND_PAGE_ROWS_HEADER,
} from "@dohc/security-contract/app-backend";
import { LINK_REFUSALS, linkRefusalBody } from "@dohc/security-contract/link-refusal";
import { opaqueLinkRefusal } from "./linkRefusal";
import { namedAccountCookie } from "./namedAccountCookie";
import { SHARE_WEB_SECURITY_HEADERS } from "./securityHeaders";

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const PUBLICATION = /^[a-f0-9]{64}$/;
const COOKIE = "__Host-dohc-app";
/** A share-link visitor's sign-in to the apps on that link, held on the viewer origin. Apps never see it. */
const USER_COOKIE = "__Host-dohc-app-user-";
const USER_SESSION_HEADER = "x-dohc-app-user-session";
const userCookie = (discriminator: string, token: string, maxAgeSeconds: number) =>
  `${USER_COOKIE}${discriminator}=${token}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}`;
/** JSON for a script inside HTML: no tag, entity, or line terminator can end it early. */
const scriptJson = (value: unknown) =>
  JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
const SIGN_IN_KEYS = new Map([
  ["code", "discriminator,email,publicationId,step"],
  ["verify", "code,discriminator,email,publicationId,step"],
  ["account", "discriminator,expectedUserId,publicationId,step"],
  ["sign-out", "discriminator,publicationId,step"],
]);
/** The visitor's session for the link's apps, from this browser's own cookie. */
function userSession(request: Request, discriminator: string): string | null {
  const name = `${USER_COOKIE}${discriminator}=`;
  const found = (request.headers.get("cookie") ?? "")
    .split(";")
    .map((value) => value.trim())
    .filter((value) => value.startsWith(name));
  const value = found.length === 1 ? found[0]!.slice(name.length) : "";
  return TOKEN.test(value) ? value : null;
}
function parsedUser(value: unknown): { appUserId: string; email: string } | null {
  return exact(value, "appUserId,email") &&
    typeof value.appUserId === "string" &&
    value.appUserId.length <= 128 &&
    typeof value.email === "string" &&
    value.email.length <= 320
    ? { appUserId: value.appUserId, email: value.email }
    : null;
}
const MAX_BUNDLE = APP_PUBLICATION_MAX_BUNDLE_BYTES,
  MAX_DOCUMENT = APP_PUBLICATION_MAX_DOCUMENT_BYTES;
/** An app session: long enough for a 100 MiB upload at the relay's slowest allowed rate, about 14 minutes. */
export const APP_SESSION_MS = 30 * 60_000;
/** Hard upper bound on a sliding phone app session so abandoned screens cannot hold launch slots indefinitely. */
export const PHONE_APP_MAX_SESSION_MS = 12 * 60 * 60_000;
/** How long a launch waits for its page to start the app session. */
export const APP_HANDOFF_MS = 30_000;
const MAX_LAUNCHES = 512,
  MAX_PENDING = 64,
  MAX_BUILDS = 2,
  MAX_BLOB_CACHE_BYTES = 32 * 1024 * 1024;
const headers = {
  "cache-control": "private, no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "cross-origin-resource-policy": "same-origin",
};
const unavailable = () => new Response(null, { status: 503, headers });
const rateLimited = (seconds = 2) =>
  new Response(null, { status: 429, headers: { ...headers, "retry-after": String(seconds) } });
class RelayUnavailable extends Error {}
/** Whether the relay said no, rather than failing to answer. */
const relayRefused = (status: number) => status >= 400 && status < 500;
class RelayRateLimited extends Error {}
class CollectionMissing extends Error {}
class AppUpdated extends Error {}
/** The launch page's look: dohc's system sans and paper, ink and danger colors in both themes, with nothing fetched. */
const PAGE_STYLE =
  ":root{color-scheme:light dark;--bg:#faf9f5;--ink:#1c1b18;--muted:#55524a;--danger:#a43e2a}" +
  "@media (prefers-color-scheme:dark){:root{--bg:#131211;--ink:#f6f4ee;--muted:#a9a599;--danger:#e08065}}" +
  'body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 system-ui,"Segoe UI",sans-serif}' +
  "#message{box-sizing:border-box;display:flex;min-height:100vh;min-height:100dvh;flex-direction:column;align-items:center;justify-content:center;gap:16px;padding:24px 16px;text-align:center}" +
  "#status{max-width:320px;margin:0;color:var(--muted);text-wrap:balance}#mark{display:none;color:var(--danger)}" +
  "[data-state=stopped] #mark{display:block}[data-state=stopped] #status{color:var(--ink)}" +
  // While the app runs, the empty status stays in the accessibility tree, so a screen reader announces the session ending.
  "[data-state=running] #message{position:absolute;width:1px;height:1px;min-height:0;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap}" +
  // An app without its own background sits on the browser's canvas, white in light, as its author saw it.
  "[data-state=running]{background:Canvas}" +
  "@media print{body.dohc-printing iframe{height:var(--dohc-print-h,100vh)!important}}";
/** Lucide's circle-alert, shown once the session stops. */
const STOPPED_MARK = `<svg id="mark" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/></svg>`;
const PAGE_HEAD = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><title>Shared app</title><style>${PAGE_STYLE}</style></head>`;
const SESSION_ENDED = "This app session ended. Reopen the share link.";
// The app's own error can name private data, so others see only that it failed. Its owner sees the error in dohc.
const APP_STOPPED_WORKING = "This app stopped working. Tell the person who shared it with you.";
// The phone opens a table or record the app asks for above the running app, as the desktop does beside it. Only this
// page can navigate its own top frame, and the phone acts on exactly that address (apps/mobile/src/apps/appNavigation.ts).
// The phone has no History, so a request for it answers false.
// When a phone launch's session ends with its app still there, the page asks the phone to open it again the same way.
const PHONE_ENDED = "if(!over)location.assign('/ended');";
// The app should be on screen by now, for the phone's one moment as an app it just approved arrives. Its document can load
// well before it's drawn, so this gives it two frames, which is likely enough but no promise, and an app that fills
// itself in later is still empty. One whose first render threw says so just after its load, so this waits that out. One
// that took long, as with a slow picture, may be in use already, so its moment has passed.
const PHONE_SHOWN =
  "const from=Date.now(),drawn=requestAnimationFrame;frame.addEventListener('load',()=>drawn(()=>drawn(()=>setTimeout(()=>{if(!stopped&&Date.now()-from<3000)location.assign('/shown');},150))),{once:true});";
const PHONE_HOST_ACTIONS = `,undefined,undefined,{openCollection:async r=>{if(r.history)return false;const q=new URLSearchParams({table:r.table});if(r.dataset)q.set('dataset',r.dataset);if(r.record!==undefined)q.set('record',JSON.stringify(r.record));location.assign('/open-collection?'+q);return true;}}`;
/** What a reload shows once its session has ended: the launch page's stopped state, with no script. It names nothing about the app or the share. */
const stoppedPage = (status: 404 | 409 | 410, words: string) =>
  new Response(
    `${PAGE_HEAD}<body data-state="stopped"><main id="message">${STOPPED_MARK}<p id="status" role="status">${words}</p></main></body></html>`,
    {
      status,
      headers: {
        ...headers,
        "x-robots-tag": SHARE_WEB_SECURITY_HEADERS["x-robots-tag"],
        "content-type": "text/html; charset=utf-8",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      },
    },
  );
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const token = () => randomBytes(32).toString("base64url");
const exact = (v: unknown, keys: string): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).sort().join() === keys;
const label = (value: unknown) => typeof value === "string" && value.length <= 320;
const list = (value: unknown, max: number, item: (value: unknown) => boolean) =>
  Array.isArray(value) && value.length <= max && value.every(item);
const memberReview = (value: unknown) =>
  exact(value, "authorityRevision,collections,consent,scopeDigest,source") &&
  Number.isSafeInteger(value.authorityRevision) &&
  ["none", "changed", "current"].includes(String(value.consent)) &&
  PUBLICATION.test(String(value.scopeDigest)) &&
  list(
    value.collections,
    64,
    (collection) =>
      exact(collection, "access,name,operations") &&
      label(collection.name) &&
      ["view", "comment", "edit"].includes(String(collection.access)) &&
      list(
        collection.operations,
        256,
        (operation) =>
          exact(operation, "name,readOnly") &&
          label(operation.name) &&
          typeof operation.readOnly === "boolean",
      ),
  ) &&
  list(
    value.source,
    APP_PUBLICATION_MAX_FILES,
    (file) =>
      exact(file, "byteLength,path,sha256") &&
      typeof file.path === "string" &&
      file.path.length > 0 &&
      Number.isSafeInteger(file.byteLength) &&
      PUBLICATION.test(String(file.sha256)),
  );
const MAX_SOURCE_BYTES = 256 * 1024;
interface Descriptor {
  publicationId: string;
  authorityRevision: number;
  files: Omit<AppDocumentFile, "bytes">[];
  /** The app lets the link's visitors sign in. */
  signIn: boolean;
}
export type AppNamedBrowserMaterial =
  | {
      ok: true;
      kind: "named";
      userId?: string;
      admissionKey: string;
      setCookie: string | null;
      /** A phone's launch, held as the relay's launch ID. The relay ends launches by the ID's sha256 hex. */
      phone?: { launchHash: string };
      fetchRelay(request: Request): Promise<Response>;
    }
  | { ok: false; status: 401 | 403 | 404 | 503 };
type LaunchMaterial = Extract<LinkBrowserMaterial | AppNamedBrowserMaterial, { ok: true }>;
const namedMaterial = (
  material: LaunchMaterial,
): material is Extract<AppNamedBrowserMaterial, { ok: true }> =>
  "kind" in material && material.kind === "named";
/** A document its page hasn't collected yet. While it's being read, dropping it would free nothing. */
interface StagedDocument {
  html: string;
  expires: number;
  reading?: boolean;
}
interface Launch {
  origin: string;
  publicationId: string;
  material: LaunchMaterial;
  revision: number;
  expires: number;
  maxExpires?: number;
  handoffHash?: string;
  cookieHash?: string;
  proofHash?: string;
  staged?: StagedDocument;
  rebuilding?: boolean;
  watching?: boolean;
  /** A link launch, where a visitor can sign in to the link's apps: its share page and who signed in, if anyone. */
  link?: { discriminator: string; user: { appUserId: string; email: string } | null };
  /** The signed-in visitor's session, sent only with backend calls. */
  appUserSession?: string;
}

const gzip = promisify(gzipCallback);
/** A string can take two bytes a character. */
const stagedBytes = (staged: StagedDocument) => 2 * staged.html.length;
const acceptsGzip = (value: string | null) =>
  !!value?.split(",").some((part) => {
    const [name, ...params] = part.split(";").map((item) => item.trim().toLowerCase());
    return name === "gzip" && !params.some((param) => /^q=0(?:\.0*)?$/.test(param));
  });

async function boundedBytes(
  response: Request | Response,
  max: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const parts: Uint8Array[] = [];
  let length = 0;
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const next = await reader.read();
      signal.throwIfAborted();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > max) throw new Error("Byte limit exceeded.");
      parts.push(next.value);
    }
    return Buffer.concat(parts, length);
  } finally {
    signal.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => {});
  }
}

/** Server-only launch bindings. Restart drops sessions; the viewer must issue a fresh handoff. */
export function createAppLaunchHandler(options: {
  config: AppLaunchConfig;
  relayUrl: string;
  nowMs?: () => number;
  fetchRelay(request: Request): Promise<Response>;
  resolveMaterial(
    discriminator: string,
    cookie: string | null,
    signal: AbortSignal,
  ): Promise<LinkBrowserMaterial>;
  resolveNamedMaterial?(
    workspaceId: string,
    publicationId: string,
    cookie: string | null,
    signal: AbortSignal,
  ): Promise<AppNamedBrowserMaterial>;
  redeemPhoneGrant?(
    workspaceId: string,
    publicationId: string,
    grant: string,
    launchHost: string,
    signal: AbortSignal,
  ): Promise<AppNamedBrowserMaterial>;
  onLaunched?: (callerKind: "link" | "named") => void;
  maxBlobCacheBytes?: number;
  /** The relay exchange key. With it, share-link visitors can sign in to the link's apps. */
  exchangeKey?: string;
}) {
  const config = parseAppLaunchConfig(options.config),
    viewerHost = new URL(config.viewerOrigin).host;
  const now = options.nowMs ?? Date.now,
    launches = new Map<string, Launch>(),
    blobCache = new Map<string, Uint8Array>(),
    maxBlobCacheBytes = options.maxBlobCacheBytes ?? MAX_BLOB_CACHE_BYTES;
  let blobCacheBytes = 0;
  const dropBlob = (key: string) => {
    blobCacheBytes -= blobCache.get(key)?.byteLength ?? 0;
    blobCache.delete(key);
  };
  const evictPublication = (id: string) => {
    for (const key of blobCache.keys()) if (key.startsWith(`${id}:`)) dropBlob(key);
  };
  const cacheBlob = (key: string, bytes: Uint8Array) => {
    if (maxBlobCacheBytes <= 0 || bytes.byteLength > maxBlobCacheBytes) return;
    dropBlob(key);
    while (blobCacheBytes + bytes.byteLength > maxBlobCacheBytes)
      dropBlob(blobCache.keys().next().value!);
    blobCache.set(key, bytes);
    blobCacheBytes += bytes.byteLength;
  };
  const requests = new Set<{
    publicationId: string;
    material?: LaunchMaterial;
    abort: AbortController;
    /** Its app or account was deleted. A deadline can end the request first, so its signal can't say this. */
    removed?: boolean;
  }>();
  /** Every document held in memory for a page, oldest first, with those a launch gave up while they were being read. */
  const documents = new Map<StagedDocument, Launch>();
  const unstage = (launch: Launch) => {
    if (launch.staged && !launch.staged.reading) documents.delete(launch.staged);
    launch.staged = undefined;
  };
  /**
   * Holds a document for its page to collect. All of them share the room of one document of the maximum size, or of
   * this one if it's larger, so the oldest are pushed out first. Says no when those being read leave too little room.
   */
  const stage = (launch: Launch, html: string): boolean => {
    const staged: StagedDocument = { html, expires: now() + APP_HANDOFF_MS },
      room = Math.max(MAX_DOCUMENT, stagedBytes(staged));
    let bytes = stagedBytes(staged);
    for (const held of documents.keys()) if (held.reading) bytes += stagedBytes(held);
    if (bytes > room) return false;
    unstage(launch);
    for (const held of documents.keys()) if (!held.reading) bytes += stagedBytes(held);
    for (const [oldest, owner] of documents)
      if (bytes > room && !oldest.reading) {
        bytes -= stagedBytes(oldest);
        unstage(owner);
      }
    launch.staged = staged;
    documents.set(staged, launch);
    return true;
  };
  /** The builds under way, by app. */
  const building = new Map<string, Promise<unknown>>();
  const issueRate = new TokenBucketLimiter(12, 0.2, 2048),
    sessionRate = new TokenBucketLimiter(12, 0.2, MAX_LAUNCHES);
  const issueAddressRate = new TokenBucketLimiter(600, 10, 10_000),
    issueGlobalRate = new TokenBucketLimiter(2400, 40, 1);
  const issueByAddress = new Map<string, number>();
  let issuePending = 0;
  const collectionRate = new TokenBucketLimiter(12, 0.2, MAX_LAUNCHES),
    backendRate = new TokenBucketLimiter(30, 0.5, MAX_LAUNCHES),
    fileRate = new TokenBucketLimiter(120, 4, MAX_LAUNCHES);
  let pending = 0,
    statusPending = 0,
    collectionPending = 0,
    eventsPending = 0;
  const hostPattern = new RegExp(`^[a-f0-9]{48}\\.${config.appDomain.replaceAll(".", "\\.")}$`);
  const appHost = (host: string) => hostPattern.test(host);
  async function fetchForLaunch(
    launch: Pick<Launch, "material" | "appUserSession">,
    request: Request,
    asUser = false,
  ) {
    const material = launch.material;
    if (namedMaterial(material)) {
      try {
        return await material.fetchRelay(request);
      } catch {
        throw new RelayUnavailable();
      }
    }
    const capability = await material.currentCapability();
    if (!capability) return opaqueLinkRefusal();
    // A streamed upload's body goes once, with the current capability.
    const streamed = request.headers.has("x-dohc-app-meta");
    const send = (token: string) => {
      const headers = new Headers(request.headers);
      headers.set("authorization", `LinkCapability ${token}`);
      headers.set("x-dohc-link-profile-secret", material.profileSecret);
      // The relay takes a visitor's session only from share-web, by its exchange key.
      if (asUser && launch.appUserSession && options.exchangeKey) {
        headers.set(USER_SESSION_HEADER, launch.appUserSession);
        headers.set("origin", config.viewerOrigin);
        headers.set("x-dohc-relay-exchange-key", options.exchangeKey);
      }
      const rebuilt = new Request(streamed ? request : request.clone(), {
        headers,
        signal: request.signal,
      });
      return options.fetchRelay(holdSource(rebuilt, request));
    };
    try {
      const response = await send(capability);
      if (streamed || ![401, 403, 404].includes(response.status)) return response;
      const current = await material.currentCapability();
      if (!current || current === capability) return response;
      await response.body?.cancel().catch(() => {});
      return await send(current);
    } catch {
      throw new RelayUnavailable();
    }
  }
  async function relay(
    launch: Pick<Launch, "publicationId" | "material">,
    suffix: string,
    signal: AbortSignal,
  ) {
    return fetchForLaunch(
      launch,
      new Request(
        new URL(`/sync/link/app-publications/${launch.publicationId}${suffix}`, options.relayUrl),
        { signal, redirect: "manual" },
      ),
    );
  }
  /** One app sign-in step at the relay, for the visitor at `address`. */
  function signInStep(
    launch: Pick<Launch, "publicationId" | "material">,
    step: string,
    body: Record<string, unknown>,
    session: string | null,
    address: string,
    signal: AbortSignal,
    accountCookie?: string | null,
  ) {
    return fetchForLaunch(
      launch,
      new Request(
        new URL(
          `/sync/link/app-publications/${launch.publicationId}/sign-in/${step}`,
          options.relayUrl,
        ),
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: config.viewerOrigin,
            "x-dohc-relay-exchange-key": options.exchangeKey!,
            "x-dohc-relay-client-ip": address,
            ...(session ? { [USER_SESSION_HEADER]: session } : {}),
            ...(accountCookie ? { cookie: accountCookie } : {}),
          },
          body: JSON.stringify(body),
          signal,
          redirect: "manual",
        },
      ),
    );
  }
  async function descriptor(
    launch: Pick<Launch, "publicationId" | "material"> & { revision?: number },
    signal: AbortSignal,
  ): Promise<Descriptor> {
    const response = await relay(launch, "", signal);
    try {
      if (response.status === 404 || response.status === 410)
        evictPublication(launch.publicationId);
      if (response.status === 429) throw new RelayRateLimited();
      if (response.status === 410) throw new CollectionMissing();
      if (response.status >= 500) throw new RelayUnavailable();
      if (response.status !== 200 || response.redirected || response.headers.has("location"))
        throw new Error("Unavailable publication.");
      const value = await readBoundedJson(response, 4096, signal);
      if (
        !(
          exact(value, "authorityRevision,files,publicationId") ||
          (exact(value, "authorityRevision,files,publicationId,signIn") && value.signIn === true)
        ) ||
        typeof value.publicationId !== "string" ||
        !PUBLICATION.test(value.publicationId) ||
        !Number.isSafeInteger(value.authorityRevision) ||
        (value.authorityRevision as number) < 1 ||
        !Array.isArray(value.files) ||
        value.files.length < 1 ||
        value.files.length > 3
      )
        throw new Error("Invalid publication.");
      // The relay answers a replaced version with the version that replaced it.
      if (value.publicationId !== launch.publicationId && launch.revision !== undefined)
        throw new AppUpdated();
      if (launch.revision !== undefined && launch.revision !== value.authorityRevision)
        throw new Error("Invalid publication.");
      let total = 0;
      const paths = new Set<string>(),
        files: Descriptor["files"] = [];
      for (const file of value.files) {
        if (
          !exact(file, "byteLength,contentType,path,sha256") ||
          typeof file.path !== "string" ||
          paths.has(file.path) ||
          !Object.hasOwn(APP_BUNDLE_CONTENT_TYPES, file.path) ||
          file.contentType !== APP_BUNDLE_CONTENT_TYPES[file.path] ||
          typeof file.sha256 !== "string" ||
          !/^[a-f0-9]{64}$/.test(file.sha256) ||
          !Number.isSafeInteger(file.byteLength) ||
          (file.byteLength as number) < 0
        )
          throw new Error("Invalid bundle.");
        const byteLength = file.byteLength as number;
        paths.add(file.path);
        if (byteLength > APP_PUBLICATION_MAX_BLOB_BYTES)
          throw new Error("Bundle file exceeds blob limit.");
        total += byteLength;
        files.push({
          path: file.path,
          contentType: file.contentType as string,
          sha256: file.sha256,
          byteLength,
        });
      }
      if (!paths.has("bundle.js") || total > MAX_BUNDLE) throw new Error("Invalid bundle size.");
      return {
        publicationId: value.publicationId,
        authorityRevision: value.authorityRevision as number,
        files,
        signIn: value.signIn === true,
      };
    } finally {
      await response.body?.cancel().catch(() => {});
    }
  }
  async function document(launch: Launch, signal: AbortSignal) {
    const current = await descriptor(launch, signal),
      files: AppDocumentFile[] = [];
    for (const file of current.files) {
      const key = `${current.publicationId}:${file.sha256}`,
        cached = blobCache.get(key);
      if (cached?.byteLength === file.byteLength) {
        blobCache.delete(key);
        blobCache.set(key, cached);
        files.push({ ...file, bytes: cached });
        continue;
      }
      const response = await relay(
        launch,
        `/blobs/${file.sha256}?authorityRevision=${launch.revision}`,
        signal,
      );
      try {
        if (response.status === 429) throw new RelayRateLimited();
        if (response.status >= 500) throw new RelayUnavailable();
        if (
          response.status !== 200 ||
          response.redirected ||
          response.headers.has("location") ||
          response.headers.get("content-type") !== file.contentType
        )
          throw new Error("Unavailable bundle.");
        const bytes = await boundedBytes(response, file.byteLength, signal);
        if (bytes.byteLength === file.byteLength && hash(bytes) === file.sha256)
          cacheBlob(key, bytes);
        files.push({ ...file, bytes });
      } finally {
        await response.body?.cancel().catch(() => {});
      }
    }
    return createAppDocument(files, { maxBundleBytes: MAX_BUNDLE, maxDocumentBytes: MAX_DOCUMENT });
  }
  function prune() {
    for (const [host, launch] of launches) {
      if (launch.staged && launch.staged.expires <= now()) unstage(launch);
      if (launch.expires <= now()) {
        unstage(launch);
        launches.delete(host);
      }
    }
  }
  function end(matches: (publicationId: string, material?: LaunchMaterial) => boolean) {
    for (const request of requests)
      if (matches(request.publicationId, request.material)) {
        request.removed = true;
        request.abort.abort();
      }
    for (const [host, launch] of launches)
      if (matches(launch.publicationId, launch.material)) {
        evictPublication(launch.publicationId);
        unstage(launch);
        launches.delete(host);
      }
  }
  // Like any launch, a phone's never outlives its handoff and one session; the relay ends its launch ID then too.
  const phoneLaunch = (launch: Launch) =>
    namedMaterial(launch.material) && launch.material.phone !== undefined;
  const extendPhoneLaunch = (launch: Launch, nowMs: number) => {
    const cap = launch.maxExpires ?? launch.expires;
    const next = Math.min(cap, nowMs + APP_SESSION_MS);
    if (next > launch.expires) launch.expires = next;
  };
  // Signing in or out is a trip to the link's share page, where only dohc's own page takes the address and code.
  const hostActions = (launch: Launch) => {
    if (phoneLaunch(launch)) return PHONE_HOST_ACTIONS;
    if (!launch.link) return "";
    const page = `${config.viewerOrigin}/s/${launch.link.discriminator}?app=${launch.publicationId}`;
    return `,undefined,undefined,{appUser:()=>({user:${scriptJson(launch.link.user)}}),signIn:()=>{location.assign(${scriptJson(`${page}&sign-in`)});return true;},signOut:()=>{location.assign(${scriptJson(`${page}&sign-out`)});return true;}}`;
  };
  // A phone launch's limits follow its account across launches; every other launch's follow its host.
  const rateKey = (launch: Launch, host: string) => {
    const material = launch.material;
    return namedMaterial(material) && material.phone ? `phone:${material.admissionKey}` : host;
  };
  return {
    deleteAccount(userId: string, grantIds: readonly string[], publicationIds: readonly string[]) {
      for (const publicationId of publicationIds) evictPublication(publicationId);
      end(
        (publicationId, material) =>
          publicationIds.includes(publicationId) ||
          (!!material &&
            (namedMaterial(material)
              ? material.userId === userId
              : !!material.grantId && grantIds.includes(material.grantId))),
      );
    },
    /**
     * Ends now the phone launches the relay has ended, named by their launch IDs' hashes. A launch opened
     * after the relay ended these has another ID, so a late purge leaves it running.
     */
    endPhoneLaunches(launchHashes: readonly string[]) {
      end(
        (_publicationId, material) =>
          !!material &&
          namedMaterial(material) &&
          material.phone !== undefined &&
          launchHashes.includes(material.phone.launchHash),
      );
    },
    matches(request: Request) {
      return (
        appHost(request.headers.get("host") ?? "") ||
        [
          "/api/apps/launch",
          "/api/apps/summary",
          "/api/apps/source",
          "/api/apps/phone-launch",
          "/api/apps/sign-in",
        ].includes(new URL(request.url).pathname)
      );
    },
    async handle(request: Request): Promise<Response> {
      const url = new URL(request.url),
        host = request.headers.get("host") ?? "";
      prune();
      const statusRequest = url.pathname === "/status" && appHost(host);
      const eventsRequest = url.pathname === "/events" && appHost(host);
      const collectionRequest =
        ["/collection", "/backend", "/file"].includes(url.pathname) && appHost(host);
      const bootstrapRequest = url.pathname === "/bootstrap" && appHost(host);
      // A browser navigating to /bootstrap, such as a reload after the session ended, gets the stopped page. Other callers keep the JSON refusal.
      const navigation = bootstrapRequest && request.headers.get("sec-fetch-mode") === "navigate";
      const refusal = () => (navigation ? stoppedPage(404, SESSION_ENDED) : opaqueLinkRefusal());
      if (
        (request.method !== "POST" && !(bootstrapRequest && request.method === "GET")) ||
        url.search ||
        request.signal.aborted
      )
        return refusal();
      const summaryRequest = url.pathname === "/api/apps/summary";
      const sourceRequest = url.pathname === "/api/apps/source";
      const phoneIssue = host === viewerHost && url.pathname === "/api/apps/phone-launch";
      const signInRequest = host === viewerHost && url.pathname === "/api/apps/sign-in";
      const issue =
        phoneIssue ||
        signInRequest ||
        (host === viewerHost &&
          (url.pathname === "/api/apps/launch" || summaryRequest || sourceRequest));
      if (!issue && !appHost(host)) return refusal();
      const address = request.headers.get("x-dohc-share-web-client-ip") ?? "unknown";
      if (issue) {
        // Untrusted bodies have their own bounded lane; they cannot occupy document builds.
        if (
          issuePending >= 64 ||
          (issueByAddress.get(address) ?? 0) >= 16 ||
          !issueAddressRate.allow(address, now()) ||
          !issueGlobalRate.allow("issue", now())
        )
          return rateLimited();
        issuePending++;
        issueByAddress.set(address, (issueByAddress.get(address) ?? 0) + 1);
      } else {
        if (eventsRequest && eventsPending >= MAX_LAUNCHES) return rateLimited();
        if (
          statusRequest
            ? statusPending >= 64
            : collectionRequest
              ? collectionPending >= 16
              : !eventsRequest && pending >= MAX_PENDING
        )
          // Every launch shares these, so being full says nothing about this one.
          return statusRequest || collectionRequest ? rateLimited() : refusal();
        if (statusRequest) statusPending++;
        else if (eventsRequest) eventsPending++;
        else if (collectionRequest) collectionPending++;
        else pending++;
      }
      const abort = new AbortController();
      // Each chunk of an upload or file read renews its deadline.
      const streaming =
        url.pathname === "/file" ||
        (url.pathname === "/backend" &&
          request.headers.get("content-type") === "application/octet-stream");
      const timeoutMs = eventsRequest ? 35_000 : streaming ? 30_000 : 15_000;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const renew = () => {
        clearTimeout(timer);
        timer = setTimeout(
          () => abort.abort(new DOMException("App request timed out.", "TimeoutError")),
          timeoutMs,
        );
        timer.unref();
      };
      renew();
      const renewing = (end?: () => void) =>
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            renew();
            controller.enqueue(chunk);
          },
          flush: end,
          cancel: end,
        } as Transformer<Uint8Array, Uint8Array>);
      const signal = AbortSignal.any([request.signal, abort.signal]);
      let scope:
        | {
            publicationId: string;
            material?: LaunchMaterial;
            abort: AbortController;
            removed?: boolean;
          }
        | undefined;
      // A failed sign-in can work on another try, unless its app was deleted or the visitor left.
      const signInUnavailable = () =>
        scope?.removed || request.signal.aborted ? refusal() : unavailable();
      let namedIssue = false;
      let watching: Launch | undefined, reading: StagedDocument | undefined;
      // A file read holds its slot until its bytes end.
      let held = false,
        ended = false;
      const done = () => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        if (scope) requests.delete(scope);
        if (watching) watching.watching = false;
        if (reading) {
          reading.reading = false;
          if (documents.get(reading)?.staged !== reading) documents.delete(reading);
        }
        if (issue) {
          issuePending--;
          const remaining = issueByAddress.get(address)! - 1;
          if (remaining) issueByAddress.set(address, remaining);
          else issueByAddress.delete(address);
        } else if (statusRequest) statusPending--;
        else if (eventsRequest) eventsPending--;
        else if (collectionRequest) collectionPending--;
        else pending--;
      };
      try {
        if (issue) {
          if (
            // The phone's native code sends no Origin, and a page always does.
            (phoneIssue
              ? request.headers.has("origin")
              : request.headers.get("origin") !== config.viewerOrigin) ||
            request.headers.get("content-type") !== "application/json" ||
            // The relay limits sign-ins by the visitor's network, so a request without one goes no further.
            (signInRequest
              ? !options.exchangeKey || address === "unknown"
              : launches.size >= MAX_LAUNCHES)
          )
            return refusal();
          const body = await readBoundedJson(request, 1024, signal);
          if (
            !body ||
            typeof body !== "object" ||
            Array.isArray(body) ||
            !("publicationId" in body) ||
            typeof body.publicationId !== "string" ||
            body.publicationId.length !== 64 ||
            !PUBLICATION.test(body.publicationId)
          )
            return refusal();
          scope = { publicationId: body.publicationId, abort };
          requests.add(scope);
          const issueBody = body as Record<string, unknown>;
          let material: LinkBrowserMaterial | AppNamedBrowserMaterial;
          // The grant binds to this host when it is redeemed.
          const launchHost = `${randomBytes(24).toString("hex")}.${config.appDomain}`;
          if (phoneIssue) {
            if (
              !exact(issueBody, "grant,publicationId,workspaceId") ||
              typeof issueBody.grant !== "string" ||
              !TOKEN.test(issueBody.grant) ||
              typeof issueBody.workspaceId !== "string" ||
              !options.redeemPhoneGrant
            )
              return refusal();
            namedIssue = true;
            material = await options.redeemPhoneGrant(
              issueBody.workspaceId,
              body.publicationId,
              issueBody.grant,
              launchHost,
              signal,
            );
          } else if (
            exact(
              issueBody,
              signInRequest
                ? typeof issueBody.step === "string"
                  ? (SIGN_IN_KEYS.get(issueBody.step) ?? "")
                  : ""
                : "discriminator,publicationId",
            ) &&
            typeof issueBody.discriminator === "string" &&
            isSessionDiscriminator(issueBody.discriminator)
          ) {
            if (
              signInRequest &&
              issueBody.step === "account" &&
              (typeof issueBody.expectedUserId !== "string" ||
                issueBody.expectedUserId.length === 0 ||
                issueBody.expectedUserId.length > 256)
            )
              return refusal();
            material = await options.resolveMaterial(
              issueBody.discriminator,
              request.headers.get("cookie"),
              signal,
            );
          } else if (
            !signInRequest &&
            exact(
              issueBody,
              sourceRequest
                ? "authorityRevision,publicationId,sha256,workspaceId"
                : "publicationId,workspaceId",
            ) &&
            typeof issueBody.workspaceId === "string" &&
            /^[A-Za-z0-9_-]{1,128}$/.test(issueBody.workspaceId) &&
            !issueBody.workspaceId.includes("\n") &&
            options.resolveNamedMaterial
          ) {
            namedIssue = true;
            material = await options.resolveNamedMaterial(
              issueBody.workspaceId,
              issueBody.publicationId as string,
              request.headers.get("cookie"),
              signal,
            );
          } else return refusal();
          if (!material.ok) {
            if (signInRequest && material.status === 503) return signInUnavailable();
            return namedIssue && material.status === 503 ? unavailable() : refusal();
          }
          scope.material = material;
          signal.throwIfAborted();
          if (signInRequest) {
            if (namedMaterial(material)) return refusal();
            const discriminator = String(issueBody.discriminator),
              step = String(issueBody.step),
              app = { publicationId: body.publicationId, material };
            if (step === "sign-out") {
              const session = userSession(request, discriminator);
              if (session) {
                const ended = await signInStep(app, step, {}, session, address, signal);
                await ended.body?.cancel().catch(() => {});
                // The cookie stays until the relay ends the session, so other open apps never act signed in after it.
                if (scope.removed) return refusal();
                if (ended.status === 429) return rateLimited();
                if (ended.status !== 204)
                  return relayRefused(ended.status) ? refusal() : signInUnavailable();
              }
              return new Response(null, {
                status: 204,
                headers: { ...headers, "set-cookie": userCookie(discriminator, "", 0) },
              });
            }
            let response: Response;
            if (step === "account") {
              const accountCookie = namedAccountCookie(
                request.headers.get("cookie"),
                config.viewerOrigin,
              );
              if (!accountCookie) {
                return Response.json(
                  {
                    code: "APP_SIGN_IN_ACCOUNT_CHANGED",
                    message: "Your dohc sign-in ended. Sign in again or use an email code.",
                  },
                  { status: 409, headers },
                );
              }
              response = await signInStep(
                app,
                "account",
                { expectedUserId: issueBody.expectedUserId },
                null,
                address,
                signal,
                accountCookie,
              );
            } else {
              const { email, code } = issueBody;
              response = await signInStep(
                app,
                step,
                step === "code" ? { email } : { email, code },
                null,
                address,
                signal,
              );
            }
            const data =
              response.status < 500
                ? await readBoundedJson(response, 2048, signal).catch(() => null)
                : null;
            await response.body?.cancel().catch(() => {});
            // Nothing below waits, so this sees every deletion before the answer.
            if (scope.removed) return refusal();
            if (response.status === 200 && step === "code")
              return Response.json({ ok: true }, { headers });
            const user =
              exact(data, "appUserId,email,expiresAtMs,sessionToken") &&
              parsedUser({ appUserId: data.appUserId, email: data.email });
            if (
              response.status === 200 &&
              user &&
              TOKEN.test(String(data.sessionToken)) &&
              Number.isSafeInteger(data.expiresAtMs)
            ) {
              const seconds = Math.max(1, Math.ceil(((data.expiresAtMs as number) - now()) / 1000));
              return Response.json(
                { email: user.email },
                {
                  headers: {
                    ...headers,
                    "set-cookie": userCookie(discriminator, String(data.sessionToken), seconds),
                  },
                },
              );
            }
            // A wrong code, a limit, or a server that can't email codes: the form shows the relay's words.
            const refused = data as { code?: unknown; message?: unknown } | null;
            if (
              [400, 409, 429].includes(response.status) &&
              typeof refused?.code === "string" &&
              typeof refused.message === "string"
            )
              return Response.json(
                { code: refused.code, message: refused.message },
                { status: response.status, headers },
              );
            if (response.status === 429) return rateLimited();
            // Without its words, a 400 or 409 says nothing about the link, so only the others refuse it.
            return relayRefused(response.status) &&
              !(data === null && [400, 409].includes(response.status))
              ? refusal()
              : signInUnavailable();
          }
          if (sourceRequest) {
            if (
              !namedMaterial(material) ||
              !PUBLICATION.test(String(issueBody.sha256)) ||
              !Number.isSafeInteger(issueBody.authorityRevision) ||
              (issueBody.authorityRevision as number) < 1
            )
              return refusal();
            const response = await relay(
              { publicationId: body.publicationId, material },
              `/blobs/${String(issueBody.sha256)}?authorityRevision=${String(issueBody.authorityRevision)}`,
              signal,
            );
            try {
              if (response.status >= 500) throw new RelayUnavailable();
              if (
                response.status !== 200 ||
                response.redirected ||
                response.headers.has("location")
              )
                return refusal();
              const bytes = await boundedBytes(response, MAX_SOURCE_BYTES, signal);
              return Response.json({ text: new TextDecoder().decode(bytes) }, { headers });
            } finally {
              await response.body?.cancel().catch(() => {});
            }
          }
          if (summaryRequest) {
            if (!namedMaterial(material)) return refusal();
            const response = await relay(
              { publicationId: body.publicationId, material },
              "/summary",
              signal,
            );
            try {
              if (response.status >= 500) throw new RelayUnavailable();
              if (
                response.status !== 200 ||
                response.redirected ||
                response.headers.has("location")
              )
                return refusal();
              const data = await readBoundedJson(
                response,
                2 * APP_PUBLICATION_MAX_METADATA_BYTES,
                signal,
              );
              const member =
                !!data && typeof data === "object" && "review" in data && memberReview(data.review);
              if (
                !exact(
                  data,
                  member ? "access,review,sharerName,subjectName" : "access,sharerName,subjectName",
                ) ||
                !(member ? ["member"] : ["view", "comment", "edit", "owner"]).includes(
                  String(data.access),
                ) ||
                [data.subjectName, data.sharerName].some(
                  (value) => value !== null && (typeof value !== "string" || value.length > 320),
                )
              )
                return refusal();
              return Response.json(data, { headers });
            } finally {
              await response.body?.cancel().catch(() => {});
            }
          }
          let current = await descriptor({ publicationId: body.publicationId, material }, signal);
          // A signed-in launch binds to one publication, so an updated app's launch binds to its newest version.
          if (current.publicationId !== body.publicationId && namedMaterial(material)) {
            const newest = current.publicationId;
            if (phoneIssue || !options.resolveNamedMaterial) return refusal();
            material = await options.resolveNamedMaterial(
              String(issueBody.workspaceId),
              newest,
              request.headers.get("cookie"),
              signal,
            );
            if (!material.ok) return material.status === 503 ? unavailable() : refusal();
            scope.material = material;
            current = await descriptor({ publicationId: newest, material }, signal);
            if (current.publicationId !== newest) return refusal();
          }
          // The relay authorizes the resolved profile/account cookies before they get a budget.
          const identity = namedMaterial(material)
            ? `named:${material.admissionKey}`
            : `link:${hash(material.profileSecret)}`;
          if (!issueRate.allow(identity, now()))
            return namedMaterial(material)
              ? rateLimited()
              : Response.json(linkRefusalBody("link_read_rate_limited"), { status: 429, headers });
          signal.throwIfAborted();
          const answer = new Headers(headers);
          if (material.setCookie) answer.append("set-cookie", material.setCookie);
          // A link launch of an app that signs visitors in binds the visitor's sign-in now, from this browser's cookie, so
          // no one else's launch gets it. Other apps never ask, so opening one leaves the sign-in alone.
          let link: Launch["link"], appUserSession: string | undefined;
          if (!namedMaterial(material) && options.exchangeKey && current.signIn) {
            link = { discriminator: String(issueBody.discriminator), user: null };
            const session = userSession(request, link.discriminator);
            if (session) {
              const response = await signInStep(
                { publicationId: current.publicationId, material },
                "session",
                {},
                session,
                address,
                signal,
              );
              try {
                // A busy link keeps the sign-in, so the visitor tries again rather than signs in again.
                if (response.status === 429) throw new RelayRateLimited();
                if (response.status >= 500) throw new RelayUnavailable();
                const data =
                  response.status === 200 ? await readBoundedJson(response, 2048, signal) : null;
                link.user = exact(data, "user") ? parsedUser(data.user) : null;
              } finally {
                await response.body?.cancel().catch(() => {});
              }
              if (link.user) appUserSession = session;
              else answer.append("set-cookie", userCookie(link.discriminator, "", 0));
            }
          }
          if (launches.size >= MAX_LAUNCHES) return refusal();
          const handoff = token();
          launches.set(launchHost, {
            origin: `https://${launchHost}`,
            publicationId: current.publicationId,
            material,
            revision: current.authorityRevision,
            expires: now() + APP_HANDOFF_MS,
            handoffHash: hash(handoff),
            ...(link ? { link } : {}),
            ...(appUserSession ? { appUserSession } : {}),
          });
          return Response.json(
            { action: `https://${launchHost}/bootstrap`, handoff },
            { headers: answer },
          );
        }
        const launch = launches.get(host);
        if (!launch) return refusal();
        scope = { publicationId: launch.publicationId, material: launch.material, abort };
        requests.add(scope);
        if (url.pathname === "/bootstrap") {
          let cookie: string;
          if (request.method === "GET") {
            const origin = request.headers.get("origin");
            const supplied = (request.headers.get("cookie") ?? "")
              .split(";")
              .map((value) => value.trim())
              .filter((value) => value.startsWith(`${COOKIE}=`));
            cookie = supplied.length === 1 ? supplied[0]!.slice(COOKIE.length + 1) : "";
            if (
              (origin !== null && origin !== launch.origin) ||
              ["cross-site", "same-site"].includes(request.headers.get("sec-fetch-site") ?? "") ||
              !TOKEN.test(cookie) ||
              hash(cookie) !== launch.cookieHash
            )
              return refusal();
          } else {
            const origin = request.headers.get("origin");
            // The viewer's no-referrer policy makes cross-site form POSTs use Origin: null.
            // The phone's native code may send none, so only a phone launch accepts that.
            if (
              (origin !== config.viewerOrigin &&
                origin !== "null" &&
                !(origin === null && phoneLaunch(launch))) ||
              request.headers.get("content-type") !== "application/x-www-form-urlencoded" ||
              !launch.handoffHash
            )
              return refusal();
            const form = new URLSearchParams(
              new TextDecoder("utf-8", { fatal: true }).decode(
                await boundedBytes(request, 128, signal),
              ),
            );
            const handoff = form.get("handoff");
            if (
              [...form.keys()].join() !== "handoff" ||
              !handoff ||
              !TOKEN.test(handoff) ||
              hash(handoff) !== launch.handoffHash
            )
              return refusal();
            cookie = token();
            // Consume before awaiting authority or bytes: concurrent redemptions have one winner.
            delete launch.handoffHash;
          }
          if (launch.rebuilding || !sessionRate.allow(rateKey(launch, host), now()))
            return namedMaterial(launch.material) ? unavailable() : refusal();
          launch.rebuilding = true;
          const app = launch.publicationId,
            left = new Promise((resolve) => signal.addEventListener("abort", resolve));
          try {
            // One build an app at a time, so the people after the first find its files in the blob cache. Everyone
            // waiting wakes in the order they came. Those ahead run out of time first, so a turn comes in time.
            for (
              signal.throwIfAborted();
              building.has(app) || building.size >= MAX_BUILDS;
              signal.throwIfAborted()
            )
              await Promise.race([left, ...building.values()]);
          } catch {
            launch.rebuilding = false;
            throw new RelayUnavailable();
          }
          const watched = relayAppEvents(
            {
              relayUrl: options.relayUrl,
              publicationId: launch.publicationId,
              authorityRevision: launch.revision,
              link: !namedMaterial(launch.material),
              signal,
              fetchRelay: (request) => fetchForLaunch(launch, request),
            },
            [],
            0,
          )
            .then(async (response) =>
              response.ok
                ? Object.fromEntries(
                    ((await response.json()) as { changed: AppEventRevisions }).changed.map(
                      ({ dataset, revision }) => [dataset, revision],
                    ),
                  )
                : [429, 503].includes(response.status)
                  ? {}
                  : null,
            )
            .catch(() => null);
          // The event check is part of the turn, so finished documents can't pile up behind a slow one.
          const build = Promise.all([
            document(launch, signal).then((doc) => {
              signal.throwIfAborted();
              return doc;
            }),
            watched,
          ]).finally(() => {
            building.delete(app);
            launch.rebuilding = false;
          });
          building.set(
            app,
            build.then(
              () => {},
              () => {},
            ),
          );
          const [doc, seen] = await build;
          if (launches.get(host) !== launch) return refusal();
          if (launch.expires <= now()) {
            unstage(launch);
            launches.delete(host);
            return refusal();
          }
          if (!stage(launch, doc.html)) throw new RelayUnavailable();
          const proof = token();
          launch.cookieHash = hash(cookie);
          launch.proofHash = hash(proof);
          const isPhone = phoneLaunch(launch);
          if (request.method === "POST") {
            const started = now();
            launch.expires = started + APP_SESSION_MS;
            if (isPhone) launch.maxExpires = started + PHONE_APP_MAX_SESSION_MS;
            options.onLaunched?.(namedMaterial(launch.material) ? "named" : "link");
          } else if (isPhone) {
            extendPhoneLaunch(launch, now());
          }
          const script = `(()=>{history.replaceState(null,'','/bootstrap');const proof=${JSON.stringify(proof)};let stopped=false,over=false,polling=false,pollTimer=0,expTimer=0;const frame=document.createElement('iframe');frame.title='Shared app';frame.sandbox='allow-scripts allow-forms allow-downloads allow-popups allow-popups-to-escape-sandbox';frame.allow='fullscreen';frame.allowFullscreen=true;frame.style='display:block;border:0;width:100%;height:100vh;height:100dvh';const lifetime=new AbortController();addEventListener('message',e=>{if(!frame.contentWindow||e.source!==frame.contentWindow)return;const s=e.data?.kind==='dohc-color-scheme'?e.data.scheme:null;if(s==='light'||s==='dark')frame.style.colorScheme=s;if(e.data?.kind==='dohc-app-error')crashed();},{signal:lifetime.signal});const broker=(${appBrokerSource})(frame,(body,signal,request)=>{const upload=body.op==='backend.upload';const{bytes,...meta}=upload?body:{bytes:null};return fetch(body.op==='backend.file'?'/file':body.op.startsWith('backend.')?'/backend':'/collection',{method:'POST',headers:{'content-type':upload?'application/octet-stream':'application/json',...(upload?{'x-dohc-app-meta':encodeURIComponent(JSON.stringify(meta))}:{}),...(request.pageRows?{'${APP_BACKEND_PAGE_ROWS_HEADER}':String(request.pageRows)}:{}),...(request.changes?{'${APP_BACKEND_CHANGES_HEADER}':request.changes}:{}),'x-dohc-app-proof':proof},credentials:'same-origin',cache:'no-store',body:upload?bytes:JSON.stringify(body),signal}).then(r=>{if(r.status===410)gone();return r;});},lifetime.signal${hostActions(launch)});const stop=()=>{stopped=true;clearTimeout(pollTimer);clearTimeout(expTimer);lifetime.abort();frame.remove();document.body.dataset.state='stopped';document.getElementById('status').textContent=${JSON.stringify(SESSION_ENDED)};${isPhone ? PHONE_ENDED : ""}};const arm=()=>{clearTimeout(expTimer);expTimer=setTimeout(stop,${Math.max(1, launch.expires - now())});};const gone=()=>{over=true;stop();document.getElementById('status').textContent=${JSON.stringify(LINK_REFUSALS.app_collection_missing.error)};};const updated=()=>{over=true;stop();document.getElementById('status').textContent=${JSON.stringify(LINK_REFUSALS.app_updated.error)};};const crashed=()=>{over=true;stop();document.getElementById('status').textContent=${JSON.stringify(APP_STOPPED_WORKING)};};const call=path=>fetch(path,{method:'POST',headers:{'x-dohc-app-proof':proof},credentials:'same-origin',cache:'no-store'});const readDocument=async()=>{let r=await call('/document');if(r.status===503)r=await call('/document');return r;};readDocument().then(async r=>{if(r.status===410){gone();return;}if(r.status===409){updated();return;}if(!r.ok)throw Error();const html=await r.text();if(stopped)return;frame.srcdoc=html;${isPhone ? PHONE_SHOWN : ""}document.body.append(frame);document.body.dataset.state='running';document.getElementById('status').textContent='';${seen ? "void watch();" : ""}}).catch(stop);const watch=async()=>{const since=${JSON.stringify(seen ?? {})};let wait=500;while(!stopped){try{const r=await fetch('/events',{method:'POST',headers:{'content-type':'application/json','x-dohc-app-proof':proof},credentials:'same-origin',cache:'no-store',body:JSON.stringify({since}),signal:lifetime.signal});if(r.status===410){gone();return;}if(r.status===404)return;if(!r.ok)throw Error();for(const{dataset,revision}of(await r.json()).changed){since[dataset]=revision;broker.notifyDatasetChanged(dataset,revision);}wait=500;}catch{if(stopped)return;await new Promise(ok=>setTimeout(ok,wait));wait=Math.min(wait*2,30000);}}};let misses=0;const poll=async()=>{if(stopped||polling)return;polling=true;clearTimeout(pollTimer);try{const r=await call('/status');if(r.status===404){stop();return;}if(r.status===410){gone();return;}if(r.status===409){updated();return;}if(r.status!==429){if(!r.ok)throw Error();misses=0;${isPhone ? "arm();" : ""}}}catch{if(++misses>=2)stop();}finally{polling=false;}if(!stopped){clearTimeout(pollTimer);pollTimer=setTimeout(poll,15000);}};pollTimer=setTimeout(poll,15000);arm();addEventListener('pagehide',e=>{if(!e.persisted){over=true;stop();}});addEventListener('pageshow',e=>{if(e.persisted&&!stopped)void poll();});})();`;
          const source = `'sha256-${createHash("sha256").update(script).digest("base64")}'`;
          const csp = `default-src 'none'; script-src ${source} ${doc.scriptSources.join(" ")}; style-src 'unsafe-inline'; connect-src https: http: wss: ws:; img-src data: blob: https: http:; font-src data: https: http:; media-src data: blob: https: http:; frame-src 'self'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
          return new Response(
            `${PAGE_HEAD}<body data-state="opening"><main id="message">${STOPPED_MARK}<p id="status" role="status">Opening app</p></main><script>${script}</script></body></html>`,
            {
              headers: {
                ...headers,
                "content-type": "text/html; charset=utf-8",
                "content-security-policy": csp,
                "cross-origin-opener-policy": "same-origin",
                "permissions-policy":
                  "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
                "set-cookie": `${COOKIE}=${cookie}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.max(1, Math.ceil((launch.expires - now()) / 1000))}`,
              },
            },
          );
        }
        const cookies = (request.headers.get("cookie") ?? "")
          .split(";")
          .map((v) => v.trim())
          .filter((v) => v.startsWith(`${COOKIE}=`));
        const cookie = cookies.length === 1 ? cookies[0]!.slice(COOKIE.length + 1) : "",
          proof = request.headers.get("x-dohc-app-proof") ?? "";
        if (
          !launch.cookieHash ||
          !TOKEN.test(cookie) ||
          hash(cookie) !== launch.cookieHash ||
          !TOKEN.test(proof) ||
          hash(proof) !== launch.proofHash ||
          request.headers.get("origin") !== launch.origin
        )
          return refusal();
        if (eventsRequest) {
          if (launch.watching) return rateLimited();
          watching = launch;
          launch.watching = true;
          return await forwardAppEvents({
            request,
            relayUrl: options.relayUrl,
            publicationId: launch.publicationId,
            authorityRevision: launch.revision,
            link: !namedMaterial(launch.material),
            signal,
            fetchRelay: (request) => fetchForLaunch(launch, request),
          });
        }
        const rate =
          url.pathname === "/backend"
            ? backendRate
            : url.pathname === "/file"
              ? fileRate
              : collectionRequest
                ? collectionRate
                : sessionRate;
        if (!rate.allow(rateKey(launch, host), now()))
          // Only this launch's own page, with its cookie and proof, reaches its limits.
          return rateLimited(rate === collectionRate || rate === sessionRate ? 5 : 2);
        if (url.pathname === "/collection" && !namedMaterial(launch.material))
          return await forwardAppCollection({
            request,
            relayUrl: options.relayUrl,
            publicationId: launch.publicationId,
            authorityRevision: launch.revision,
            capability: launch.material.capabilityToken,
            profileSecret: launch.material.profileSecret,
            signal,
            fetchRelay: (request) => fetchForLaunch(launch, request),
          });
        if (url.pathname === "/backend" || url.pathname === "/file") {
          const answer = await forwardAppBackend({
            request:
              streaming && request.body
                ? new Request(request, {
                    body: request.body.pipeThrough(renewing()),
                    duplex: "half",
                  } as RequestInit)
                : request,
            fileRoute: url.pathname === "/file",
            relayUrl: options.relayUrl,
            publicationId: launch.publicationId,
            authorityRevision: launch.revision,
            ...(namedMaterial(launch.material)
              ? {}
              : {
                  capability: launch.material.capabilityToken,
                  profileSecret: launch.material.profileSecret,
                }),
            signal,
            fetchRelay: (request) => fetchForLaunch(launch, request, true),
          });
          let response = answer;
          if (phoneLaunch(launch) && answer.ok && launches.get(host) === launch) {
            const t = now();
            extendPhoneLaunch(launch, t);
            if (launch.expires > t) {
              const refreshed = new Headers(answer.headers);
              refreshed.append(
                "set-cookie",
                `${COOKIE}=${cookie}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.max(1, Math.ceil((launch.expires - t) / 1000))}`,
              );
              response = new Response(answer.body, {
                status: answer.status,
                statusText: answer.statusText,
                headers: refreshed,
              });
            }
          }
          if (url.pathname !== "/file" || response.status !== 200 || !response.body)
            return response;
          held = true;
          return new Response(response.body.pipeThrough(renewing(done)), response);
        }
        if (url.pathname === "/status") {
          await descriptor(launch, signal);
          if (phoneLaunch(launch) && launches.get(host) === launch) {
            const t = now();
            extendPhoneLaunch(launch, t);
            if (launch.expires > t) {
              return new Response(null, {
                status: 204,
                headers: {
                  ...headers,
                  "set-cookie": `${COOKIE}=${cookie}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.max(1, Math.ceil((launch.expires - t) / 1000))}`,
                },
              });
            }
          }
          return new Response(null, { status: 204, headers });
        }
        if (url.pathname !== "/document") return refusal();
        // Compress before the relay check, so a revocation can't land between that check and the response.
        const staged = launch.staged;
        if (staged?.reading) return unavailable();
        reading = staged;
        if (staged) staged.reading = true;
        const compressed =
          staged && acceptsGzip(request.headers.get("accept-encoding"))
            ? await gzip(staged.html)
            : undefined;
        await descriptor(launch, signal);
        signal.throwIfAborted();
        // A reload while this was checked has its own page, which collects its own document.
        if (!staged || launch.staged !== staged) return refusal();
        launch.staged = undefined;
        if (launch.expires <= now()) return refusal();
        if (launches.get(host) !== launch) return refusal();
        return new Response(compressed ? new Uint8Array(compressed) : staged.html, {
          headers: {
            ...headers,
            "content-type": "text/html; charset=utf-8",
            "content-length": String(
              compressed ? compressed.byteLength : Buffer.byteLength(staged.html),
            ),
            vary: "Accept-Encoding",
            ...(compressed && { "content-encoding": "gzip" }),
          },
        });
      } catch (error) {
        const launch = launches.get(host);
        if (error instanceof RelayRateLimited) return rateLimited();
        if (error instanceof AppUpdated)
          return navigation
            ? stoppedPage(409, LINK_REFUSALS.app_updated.error)
            : Response.json(linkRefusalBody("app_updated"), { status: 409, headers });
        if (error instanceof CollectionMissing)
          return navigation
            ? stoppedPage(410, LINK_REFUSALS.app_collection_missing.error)
            : Response.json(linkRefusalBody("app_collection_missing"), { status: 410, headers });
        // Before there is a scope, the visitor's own request was unreadable.
        if (signInRequest && scope) return signInUnavailable();
        return (namedIssue || (launch && namedMaterial(launch.material))) &&
          error instanceof RelayUnavailable
          ? unavailable()
          : refusal();
      } finally {
        if (!held) done();
      }
    },
  };
}
