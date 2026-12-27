import { readBoundedBytes, readBoundedJson } from "@dohc/service-http";
import { parseLiveAuthorSnapshot } from "@dohc/live-session-contract/live-authorship";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { selfHostedLiveProfile } from "@dohc/sync-relay/self-host-live-profile";
import type { ServerOwnerDelivery } from "./ownerLiveDelivery";
import type { CloudCredentials } from "./cloudCredentialStore";
import type { RegistryEntry } from "./registryStore";
import { workspaceRemoteMatchesCredentials } from "./chatRelayIdentity";
import { canonicalRelayUrl } from "./syncCode";
import { OwnerLiveRefusalsResult } from "../ipc/bridgeContract";
import { ServerKeptEditsConflict, ServerRecoveryCopyRefusedError } from "./ownerLiveQuarantine";
import { OwnerJournalPage } from "./ownerJournal";
import { z } from "zod";
import { validateUserWritePath } from "@dohc/workspace-core";

const LIVE_PAUSE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// A list page holds up to 256 rows of edits the server kept. A row is at most
// about 13 KiB: its 4096-character path alone can take 12 KiB of UTF-8.
const KEPT_EDITS_PAGE_BYTES = 256 * 13 * 1024 + 64 * 1024;
// The live document list carries its documents and the first such page.
const LIVE_DOCUMENTS_BYTES = 1_048_576 + KEPT_EDITS_PAGE_BYTES;
// A page of saves holds at least one, of up to 20 MiB, as base64.
const JOURNAL_PAGE_BYTES = 28 * 1024 * 1024;

export class OwnerLiveDiscoveryError extends Error {
  constructor(
    readonly reason: "live-hosting-unavailable" | "server-unreachable",
    options?: ErrorOptions,
  ) {
    super(`Owner live document discovery failed: ${reason}.`, options);
  }
}
export function createServerOwnerConnection(options: {
  stateDir(): string;
  workspaces(): RegistryEntry[];
  credentials(): { value: CloudCredentials; signal: AbortSignal } | null;
  fetch(input: string, init: RequestInit): Promise<Response>;
  onRefusalsChanged?(workspaceId: string): void;
}): ServerOwnerDelivery {
  const endpointCache = new Map<
    string,
    {
      credentials: CloudCredentials;
      rootPath: string;
      until: number;
      value: unknown;
      etag?: string;
      tag?: string;
    }
  >();
  const cacheEpoch = new Map<string, number>();
  const bumpEpoch = (key: string) => cacheEpoch.set(key, (cacheEpoch.get(key) ?? 0) + 1);
  const refusalScan = new Map<
    string,
    {
      credentials: CloudCredentials;
      rootPath: string;
      after?: string;
      seen: boolean;
      published: boolean;
    }
  >();
  const refusalAttempts = new Map<
    string,
    { credentials: CloudCredentials; rootPath: string; until: number }
  >();
  const eligible = (workspace: RegistryEntry, credentials: CloudCredentials) =>
    !!workspace.remote &&
    !workspace.shareView &&
    !workspace.joinBootstrapPending &&
    workspaceRemoteMatchesCredentials(workspace.remote, credentials);
  return {
    hasRefusals(workspaceId) {
      const session = options.credentials(),
        state = refusalScan.get(workspaceId);
      const workspace = options.workspaces().find((row) => row.workspaceId === workspaceId);
      if (
        !state ||
        !session ||
        session.signal.aborted ||
        state.credentials !== session.value ||
        !workspace ||
        workspace.rootPath !== state.rootPath ||
        !eligible(workspace, session.value)
      ) {
        refusalScan.delete(workspaceId);
        return undefined;
      }
      return state.published;
    },
    async prepare() {
      const dir = options.stateDir(),
        nativeConfigPath = join(dir, "owner-live-ingress.json");
      await mkdir(dir, { recursive: true });
      await writeFile(nativeConfigPath, JSON.stringify(selfHostedLiveProfile.nativeIngress), {
        mode: 0o600,
      });
      const { nativeIngress: _ingress, ...profile } = structuredClone(selfHostedLiveProfile);
      return { ...profile, nativeConfigPath };
    },
    workspaceIds() {
      const session = options.credentials();
      if (!session || session.signal.aborted || !session.value.relayUrl) {
        for (const key of cacheEpoch.keys()) bumpEpoch(key);
        endpointCache.clear();
        refusalScan.clear();
        refusalAttempts.clear();
        return [];
      }
      const ids = options
        .workspaces()
        .filter((workspace) => eligible(workspace, session.value))
        .map((workspace) => workspace.workspaceId);
      for (const key of cacheEpoch.keys()) {
        const cached = endpointCache.get(key);
        if (
          !ids.includes(key.slice(0, key.lastIndexOf(":"))) ||
          (cached && cached.credentials !== session.value)
        ) {
          endpointCache.delete(key);
          bumpEpoch(key);
        }
      }
      for (const cache of [refusalScan, refusalAttempts])
        for (const [id, cached] of cache)
          if (!ids.includes(id) || cached.credentials !== session.value) cache.delete(id);
      return ids;
    },
    async connect(workspace, lifetime) {
      const session = options.credentials();
      if (!session || session.signal.aborted || !eligible(workspace, session.value)) return null;
      const relayUrl = canonicalRelayUrl(session.value.relayUrl ?? "");
      if (!relayUrl) return null;
      // The operation carries realpath's spelling of the root. The authority operation has just matched
      // the registry row against its registered spelling, so the session pins that one and compares it exactly.
      const rootPath = options
        .workspaces()
        .find((row) => row.workspaceId === workspace.workspaceId)?.rootPath;
      if (rootPath === undefined) return null;
      const signal = AbortSignal.any([lifetime, session.signal]);
      const assertCurrent = () => {
        signal.throwIfAborted();
        const current = options.credentials();
        const registered = options
          .workspaces()
          .find((row) => row.workspaceId === workspace.workspaceId);
        if (
          !current ||
          current.value !== session.value ||
          !registered ||
          registered.rootPath !== rootPath ||
          !eligible(registered, session.value)
        ) {
          throw new Error("Owner delivery connection changed.");
        }
      };
      const creds = session.value;
      const pinnedRoot = rootPath;
      const cacheKey = (slot: string) => `${workspace.workspaceId}:${slot}`;
      const savedRefusals = () => {
        const saved = refusalScan.get(workspace.workspaceId);
        return saved?.credentials === creds && saved.rootPath === pinnedRoot ? saved : undefined;
      };
      const forget = (slot: string) => {
        const key = cacheKey(slot);
        endpointCache.delete(key);
        bumpEpoch(key);
      };
      async function cachedJsonGet<T>(config: {
        slot: string;
        url: string;
        attempt: AbortSignal;
        ttlMs?: number;
        fresh?: boolean;
        tag?: string;
        maxBytes: number;
        parse: (raw: unknown) => T;
        onFetchError?: (error: unknown, requestSignal: AbortSignal) => never;
        onBadStatus: (status: number) => never;
        limitMessage: string;
      }): Promise<T> {
        assertCurrent();
        const requestSignal = AbortSignal.any([signal, config.attempt]);
        requestSignal.throwIfAborted();
        const key = cacheKey(config.slot);
        const epoch = cacheEpoch.get(key) ?? 0;
        if (!cacheEpoch.has(key)) cacheEpoch.set(key, epoch);
        const sameEpoch = () => (cacheEpoch.get(key) ?? 0) === epoch;
        const saved = endpointCache.get(key);
        const cached =
          saved?.credentials === creds && saved.rootPath === pinnedRoot && saved.tag === config.tag
            ? saved
            : undefined;
        const ttlMs = config.ttlMs ?? 0;
        if (!config.fresh && cached && cached.until > Date.now()) return cached.value as T;
        const response = await options
          .fetch(config.url, {
            headers: {
              authorization: `Bearer ${creds.token}`,
              ...(cached?.etag ? { "if-none-match": cached.etag } : {}),
            },
            signal: requestSignal,
            redirect: "error",
          })
          .catch((error: unknown) => {
            if (sameEpoch()) endpointCache.delete(key);
            if (config.onFetchError) config.onFetchError(error, requestSignal);
            throw error;
          });
        assertCurrent();
        requestSignal.throwIfAborted();
        if (response.status === 304 && cached?.etag) {
          await response.body?.cancel();
          if (sameEpoch()) {
            endpointCache.set(key, {
              ...cached,
              until: Date.now() + ttlMs,
              etag: response.headers.get("etag") ?? cached.etag,
            });
          }
          return cached.value as T;
        }
        if (!response.ok || !response.body) {
          if (sameEpoch()) endpointCache.delete(key);
          await response.body?.cancel();
          config.onBadStatus(response.status);
        }
        try {
          const raw = await readBoundedJson(response, config.maxBytes, requestSignal).catch(
            (error: unknown) => {
              throw error instanceof RangeError ? new Error(config.limitMessage) : error;
            },
          );
          assertCurrent();
          requestSignal.throwIfAborted();
          const value = config.parse(raw);
          const etag = response.headers.get("etag") ?? undefined;
          if (sameEpoch()) {
            if (ttlMs > 0 || etag)
              endpointCache.set(key, {
                credentials: creds,
                rootPath: pinnedRoot,
                until: Date.now() + ttlMs,
                value,
                etag,
                tag: config.tag,
              });
            else endpointCache.delete(key);
          }
          return value;
        } catch (error) {
          if (sameEpoch()) endpointCache.delete(key);
          throw error;
        }
      }
      /** One of the owner's paused-note routes; a refusal throws. */
      const pauseRoute = async (
        path: string,
        method: "GET" | "POST",
        attempt: AbortSignal,
        body?: object,
      ) => {
        assertCurrent();
        const requestSignal = AbortSignal.any([signal, attempt]);
        const response = await options.fetch(
          `${relayUrl}/sync/${encodeURIComponent(workspace.workspaceId)}/live-pauses${path}`,
          {
            method,
            headers: {
              authorization: `Bearer ${session.value.token}`,
              ...(body ? { "content-type": "application/json" } : {}),
            },
            ...(body ? { body: JSON.stringify(body) } : {}),
            signal: requestSignal,
            redirect: "error",
          },
        );
        assertCurrent();
        if (!response.ok) {
          await response.body?.cancel();
          if (method === "POST" && (response.status === 404 || response.status === 409))
            forget("live-pauses");
          throw new Error("dohc could not reach this workspace's paused notes on the server.");
        }
        return response;
      };
      return {
        bearer: session.value.token,
        accountId: session.value.userId,
        relayUrl,
        signal: session.signal,
        assertCurrent,
        async refusals(attempt) {
          assertCurrent();
          const requestSignal = AbortSignal.any([signal, attempt]);
          requestSignal.throwIfAborted();
          const priorAttempt = refusalAttempts.get(workspace.workspaceId);
          if (
            priorAttempt?.credentials === session.value &&
            priorAttempt.rootPath === rootPath &&
            priorAttempt.until > Date.now()
          )
            return;
          // The existing serial delivery loop visits one bounded page at most
          // every ten seconds. Failed pages retain the last confirmed state.
          refusalAttempts.set(workspace.workspaceId, {
            credentials: session.value,
            rootPath,
            until: Date.now() + 10_000,
          });
          const state = savedRefusals();
          const after = state?.after;
          const suffix = after === undefined ? "" : `&after=${encodeURIComponent(after)}`;
          const value = await cachedJsonGet({
            slot: "refusals",
            url: `${relayUrl}/sync/${encodeURIComponent(workspace.workspaceId)}/live-host?refusals=1${suffix}`,
            attempt,
            tag: after,
            maxBytes: 1_048_576,
            parse: (raw) => OwnerLiveRefusalsResult.extend({ ok: z.literal(true) }).parse(raw),
            onBadStatus: () => {
              throw new Error("Owner live refusal discovery failed.");
            },
            limitMessage: "Owner live refusal response exceeds its byte limit.",
          });
          if (value.nextCursor !== null && value.nextCursor === after)
            throw new Error("Owner live refusal cursor did not advance.");
          const next = value.nextCursor === null ? undefined : value.nextCursor;
          const seen = (state?.seen ?? false) || value.refusals.length > 0;
          const published = next === undefined ? seen : seen || (state?.published ?? false);
          refusalScan.set(workspace.workspaceId, {
            credentials: session.value,
            rootPath,
            after: next,
            seen: next === undefined ? false : seen,
            published,
          });
          if (state?.published !== published) options.onRefusalsChanged?.(workspace.workspaceId);
        },
        noRefusals() {
          assertCurrent();
          const published = savedRefusals()?.published;
          refusalScan.set(workspace.workspaceId, {
            credentials: session.value,
            rootPath,
            seen: false,
            published: false,
          });
          if (published !== false) options.onRefusalsChanged?.(workspace.workspaceId);
        },
        // A page carries at most one engine response frame of the queue, 8 MiB, in base64.
        async keptEdits(input, attempt) {
          assertCurrent();
          const requestSignal = AbortSignal.any([signal, attempt]);
          const response = await options.fetch(
            `${relayUrl}/sync/${encodeURIComponent(workspace.workspaceId)}/live-host/kept-edits`,
            {
              method: "POST",
              headers: {
                authorization: `Bearer ${session.value.token}`,
                "content-type": "application/json",
              },
              body: JSON.stringify(input),
              signal: requestSignal,
              redirect: "error",
            },
          );
          assertCurrent();
          requestSignal.throwIfAborted();
          const value = await readBoundedJson(response, 9 * 1024 * 1024, requestSignal);
          assertCurrent();
          if (response.status === 409) {
            const code =
              value && typeof value === "object" && "code" in value ? value.code : undefined;
            if (code === "kept-edits-changed" || code === "kept-edits-earlier")
              throw new ServerKeptEditsConflict(code === "kept-edits-earlier");
            if (code === "kept-edits-unrecoverable")
              throw new ServerRecoveryCopyRefusedError(
                value && typeof value === "object" && "reason" in value ? value.reason : undefined,
              );
            throw new Error(
              value &&
                typeof value === "object" &&
                "error" in value &&
                typeof value.error === "string"
                ? value.error
                : "This document changed. Check where it stands now, then try again.",
            );
          }
          if (!response.ok)
            throw new Error("dohc could not reach your kept edits on the server. Try again.");
          // The next pass reads the list the action changed, not one cached before it.
          if (input.action !== "page") forget("live-host");
          return value;
        },
        // A later page of the list of edits the server kept, after the cursor its previous page named.
        async keptEditsPage(after, attempt) {
          assertCurrent();
          const requestSignal = AbortSignal.any([signal, attempt]);
          const response = await options.fetch(
            `${relayUrl}/sync/${encodeURIComponent(workspace.workspaceId)}/live-host?kept=1&after=${after}`,
            {
              headers: { authorization: `Bearer ${session.value.token}` },
              signal: requestSignal,
              redirect: "error",
            },
          );
          assertCurrent();
          requestSignal.throwIfAborted();
          if (!response.ok) {
            await response.body?.cancel();
            throw new Error("Owner kept edits discovery failed.");
          }
          const value = await readBoundedJson(response, KEPT_EDITS_PAGE_BYTES, requestSignal);
          assertCurrent();
          return value;
        },
        // The owner's open of a document the server does not list as ready. The
        // server enrolls one that retired without a Stop, and answers `refused`
        // for any answer only the owner can change: a Pause or Stop, a document
        // it can't host, a full host, or quota.
        async open(path, attempt) {
          assertCurrent();
          const requestSignal = AbortSignal.any([signal, attempt]);
          const response = await options.fetch(
            `${relayUrl}/sync/${encodeURIComponent(workspace.workspaceId)}/live-host`,
            {
              method: "POST",
              headers: {
                authorization: `Bearer ${session.value.token}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ path, open: true }),
              signal: requestSignal,
              redirect: "error",
            },
          );
          assertCurrent();
          requestSignal.throwIfAborted();
          if (response.status === 404 || response.status === 409 || response.status === 413) {
            await response.body?.cancel();
            forget("live-host");
            return "refused";
          }
          if (!response.ok) {
            await response.body?.cancel();
            throw new Error("Owner live open failed.");
          }
          const value = z
            .object({
              ok: z.literal(true),
              status: z.enum(["ready", "preparing", "paused", "unavailable"]),
            })
            .parse(await readBoundedJson(response, 16 * 1024, requestSignal));
          assertCurrent();
          // The next pass reads the list the open changed, not one cached before it.
          forget("live-host");
          return value.status === "ready" || value.status === "preparing" ? "hosted" : "refused";
        },
        async retire(binding, attempt) {
          assertCurrent();
          const requestSignal = AbortSignal.any([signal, attempt]);
          const response = await options.fetch(
            `${relayUrl}/sync/${encodeURIComponent(workspace.workspaceId)}/live-host`,
            {
              method: "DELETE",
              headers: {
                authorization: `Bearer ${session.value.token}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                path: binding.currentPath,
                objectId: binding.objectId,
                retire: true,
                restoreFenceGeneration: binding.restoreFenceGeneration,
              }),
              signal: requestSignal,
              redirect: "error",
            },
          );
          assertCurrent();
          requestSignal.throwIfAborted();
          if (!response.ok && response.status !== 409) {
            await response.body?.cancel();
            throw new Error("dohc could not stop live editing. Try again.");
          }
          const value = await readBoundedJson(response, 16 * 1024, requestSignal);
          if (
            response.status === 409 &&
            value &&
            typeof value === "object" &&
            "code" in value &&
            ["restore-fenced", "restore-in-progress"].includes(String(value.code))
          )
            return null;
          if (!response.ok) throw new Error("dohc could not stop live editing. Try again.");
          const retired = z
            .object({
              ok: z.literal(true),
              path: z.string().min(1),
              objectId: z.literal(binding.objectId),
              status: z.literal("retired"),
              acceptedCursor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
            })
            .parse(value);
          forget("live-host");
          return retired.acceptedCursor;
        },
        livePauses(attempt) {
          return cachedJsonGet({
            slot: "live-pauses",
            url: `${relayUrl}/sync/${encodeURIComponent(workspace.workspaceId)}/live-pauses`,
            attempt,
            ttlMs: 2_000,
            maxBytes: 4 * 1024 * 1024,
            parse: (raw) =>
              z
                .object({
                  pauses: z
                    .array(
                      z.object({
                        pauseId: z.string().regex(LIVE_PAUSE_ID),
                        objectId: z.string().min(1),
                        lineageClaimId: z.string().min(1),
                        pausedAtMs: z.number(),
                        savedCursor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
                        // The copy is written next to it.
                        path: z.string().refine((path) => validateUserWritePath(path).ok),
                        cause: z.enum(["refused", "failing"]),
                        refusal: z.string().nullable(),
                        named: z.array(z.unknown()),
                        copy: z
                          .object({
                            sha256: z.string().regex(/^[0-9a-f]{64}$/),
                            byteLength: z.number().int().nonnegative(),
                          })
                          .nullable(),
                      }),
                    )
                    .max(64),
                })
                .parse(raw)
                .pauses.map(({ pausedAtMs: _, ...pause }) => ({
                  ...pause,
                  named: pause.named.map(parseLiveAuthorSnapshot),
                })),
            onBadStatus: () => {
              throw new Error("dohc could not reach this workspace's paused notes on the server.");
            },
            limitMessage: "Owner live pauses response exceeds its byte limit.",
          });
        },
        async livePauseCopy(pauseId, byteLength, attempt) {
          const response = await pauseRoute(`/${pauseId}/copy`, "GET", attempt);
          const bytes = await readBoundedBytes(response, byteLength, attempt);
          assertCurrent();
          return bytes;
        },
        async livePauseCopyWritten(pauseId, sha256, attempt) {
          const response = await pauseRoute(`/${pauseId}/copy-written`, "POST", attempt, {
            sha256,
          });
          await response.body?.cancel();
          assertCurrent();
          forget("live-pauses");
        },
        async resumeLivePause(pauseId, attempt) {
          const response = await pauseRoute(`/${pauseId}/resume`, "POST", attempt, {});
          await response.body?.cancel();
          assertCurrent();
          forget("live-pauses");
        },
        async journal(binding, after, attempt) {
          assertCurrent();
          const requestSignal = AbortSignal.any([signal, attempt]);
          const query = new URLSearchParams({
            objectId: binding.objectId,
            lineageClaimId: binding.lineageClaimId,
            restoreFenceGeneration: String(binding.restoreFenceGeneration),
            after: String(after),
          });
          const response = await options.fetch(
            `${relayUrl}/sync/${encodeURIComponent(workspace.workspaceId)}/live-host/journal?${query}`,
            {
              headers: { authorization: `Bearer ${session.value.token}` },
              signal: requestSignal,
              redirect: "error",
            },
          );
          assertCurrent();
          requestSignal.throwIfAborted();
          if (!response.ok && response.status !== 409) {
            await response.body?.cancel();
            throw new Error("dohc could not read this note's saves on the server. Try again.");
          }
          const value = await readBoundedJson(response, JOURNAL_PAGE_BYTES, requestSignal);
          assertCurrent();
          if (response.status === 409) {
            if (
              value &&
              typeof value === "object" &&
              "code" in value &&
              value.code === "retirement-not-found"
            )
              return "not-retired";
            throw new Error("dohc could not read this note's saves on the server. Try again.");
          }
          return OwnerJournalPage.parse(value);
        },
        documents(attempt, fresh = false) {
          return cachedJsonGet({
            slot: "live-host",
            url: `${relayUrl}/sync/${encodeURIComponent(workspace.workspaceId)}/live-host`,
            attempt,
            ttlMs: 2_000,
            fresh,
            maxBytes: LIVE_DOCUMENTS_BYTES,
            parse: (raw) => raw,
            onFetchError: (error, requestSignal) => {
              requestSignal.throwIfAborted();
              throw new OwnerLiveDiscoveryError("server-unreachable", { cause: error });
            },
            onBadStatus: (status) => {
              if (status === 404) throw new OwnerLiveDiscoveryError("live-hosting-unavailable");
              throw new Error("Owner live document discovery failed.");
            },
            limitMessage: "Owner live document response exceeds its byte limit.",
          });
        },
      };
    },
  };
}
