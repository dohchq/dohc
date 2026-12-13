import { useSyncExternalStore } from "react";
import type { CollectionRecord, CollectionSchema } from "@dohc/workspace-contracts";
import { activityAffectsFiles } from "../../ipc/bridgeConstants";
import type { WorkspaceActivityEvent } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import type { WorkspaceSession } from "../workspace/workspaceSession";
import type { RecordPlace } from "./findCollectionRecord";

const MAX_ENTRIES = 64;
const TTL_MS = 30_000;
const POLICY_PATHS = new Set([".dohc/visibility.toml", ".dohc/files.toml"]);

export type CachedRelationPeekEntry =
  | {
      status: "found";
      schema: CollectionSchema;
      record: CollectionRecord;
      place: RecordPlace;
      excerpt?: string;
    }
  | { status: "limit"; schema: CollectionSchema };

export interface RelationPeekScope {
  session: WorkspaceSession;
  workspaceId: string;
  versionEpoch: number;
  collectionPath: string;
  recordId: string;
}

interface StoredEntry {
  workspaceId: string;
  collectionPath: string;
  value: CachedRelationPeekEntry | null;
  knownPlace: { place: RecordPlace } | null;
  at: number;
  generation: number;
}

interface SessionCache {
  entries: Map<string, StoredEntry>;
  highestEpoch: number;
}

const sessions = new WeakMap<WorkspaceSession, SessionCache>();
const activeSessions = new Set<WeakRef<WorkspaceSession>>();
const activeTargets = new Map<
  string,
  { workspaceId: string; collectionPath: string; count: number }
>();
const collectionGenerations = new Map<string, number>();
const listeners = new Set<() => void>();
let nextGeneration = 0;
let globalGeneration = 0;
let unsubscribeActivity: (() => void) | null = null;

const entryKey = (s: Pick<RelationPeekScope, "versionEpoch" | "collectionPath" | "recordId">) =>
  JSON.stringify([s.versionEpoch, s.collectionPath, s.recordId]);
const targetKey = (workspaceId: string, collectionPath: string) =>
  JSON.stringify([workspaceId, collectionPath]);

function getCache(session: WorkspaceSession, versionEpoch: number): SessionCache {
  let cache = sessions.get(session);
  if (!cache) {
    cache = { entries: new Map(), highestEpoch: versionEpoch };
    sessions.set(session, cache);
    activeSessions.add(new WeakRef(session));
  } else if (versionEpoch > cache.highestEpoch) {
    cache.entries.clear();
    cache.highestEpoch = versionEpoch;
  }
  return cache;
}

function eachCache(visit: (cache: SessionCache) => void): void {
  for (const ref of activeSessions) {
    const session = ref.deref();
    if (!session) activeSessions.delete(ref);
    else {
      const cache = sessions.get(session);
      if (cache) visit(cache);
    }
  }
}

function ensureActivitySubscription(): void {
  if (unsubscribeActivity !== null) return;
  try {
    const subscribe = bridge().onWorkspaceActivity;
    if (typeof subscribe !== "function") return;
    unsubscribeActivity = subscribe((event: WorkspaceActivityEvent) => {
      if (event.workspaceId === undefined) return invalidateRelationPeekCache();
      if (!activityAffectsFiles(event)) return;
      const paths = event.paths;
      if (!paths?.length || paths.some((p) => POLICY_PATHS.has(p)))
        return invalidateRelationPeekCache(event.workspaceId);
      const touched = new Set<string>();
      const check = (workspaceId: string, collectionPath: string) => {
        if (
          workspaceId === event.workspaceId &&
          paths.some((p) => p === collectionPath || p.startsWith(`${collectionPath}/`))
        ) {
          touched.add(collectionPath);
        }
      };
      for (const target of activeTargets.values()) check(target.workspaceId, target.collectionPath);
      eachCache((cache) => {
        for (const e of cache.entries.values()) check(e.workspaceId, e.collectionPath);
      });
      for (const path of touched) invalidateRelationPeekCache(event.workspaceId, path);
    });
  } catch {}
}

export function relationPeekGeneration(workspaceId: string, collectionPath: string): number {
  ensureActivitySubscription();
  return Math.max(
    globalGeneration,
    collectionGenerations.get(targetKey(workspaceId, collectionPath)) ?? 0,
  );
}

export function useRelationPeekGeneration(workspaceId: string, collectionPath: string): number {
  return useSyncExternalStore(
    (listener) => {
      ensureActivitySubscription();
      const key = targetKey(workspaceId, collectionPath);
      const current = activeTargets.get(key);
      if (current) current.count += 1;
      else activeTargets.set(key, { workspaceId, collectionPath, count: 1 });
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        const entry = activeTargets.get(key);
        if (entry) {
          entry.count -= 1;
          if (entry.count <= 0) activeTargets.delete(key);
        }
      };
    },
    () => relationPeekGeneration(workspaceId, collectionPath),
  );
}

export function readRelationPeekCache(scope: RelationPeekScope): {
  hit: CachedRelationPeekEntry | null;
  knownPlace: { place: RecordPlace } | null;
} {
  ensureActivitySubscription();
  const cache = getCache(scope.session, scope.versionEpoch);
  const key = entryKey(scope);
  const stored = cache.entries.get(key);
  if (!stored) return { hit: null, knownPlace: null };
  if (
    stored.value !== null &&
    stored.workspaceId === scope.workspaceId &&
    stored.generation === relationPeekGeneration(scope.workspaceId, scope.collectionPath) &&
    Date.now() - stored.at < TTL_MS
  ) {
    cache.entries.delete(key);
    cache.entries.set(key, stored);
    return { hit: stored.value, knownPlace: null };
  }
  if (stored.knownPlace && stored.workspaceId === scope.workspaceId) {
    stored.value = null;
    return { hit: null, knownPlace: stored.knownPlace };
  }
  cache.entries.delete(key);
  return { hit: null, knownPlace: null };
}

export function writeRelationPeekCache(
  scope: RelationPeekScope,
  generation: number,
  value: CachedRelationPeekEntry,
  options?: { preserveAt?: boolean },
): void {
  if (generation !== relationPeekGeneration(scope.workspaceId, scope.collectionPath)) return;
  const cache = getCache(scope.session, scope.versionEpoch);
  if (scope.versionEpoch < cache.highestEpoch) return;
  const key = entryKey(scope);
  const existing = cache.entries.get(key);
  cache.entries.delete(key);
  cache.entries.set(key, {
    workspaceId: scope.workspaceId,
    collectionPath: scope.collectionPath,
    value,
    knownPlace: value.status === "found" ? { place: value.place } : null,
    at: options?.preserveAt && existing ? existing.at : Date.now(),
    generation,
  });
  while (cache.entries.size > MAX_ENTRIES) {
    const oldest = cache.entries.keys().next().value;
    if (oldest !== undefined) cache.entries.delete(oldest);
  }
  ensureActivitySubscription();
}

export function invalidateRelationPeekCache(workspaceId?: string, collectionPath?: string): void {
  if (workspaceId === undefined || collectionPath === undefined) {
    globalGeneration = ++nextGeneration;
    if (workspaceId === undefined) collectionGenerations.clear();
    else {
      const prefix = `[${JSON.stringify(workspaceId)},`;
      for (const key of [...collectionGenerations.keys()]) {
        if (key.startsWith(prefix)) collectionGenerations.delete(key);
      }
    }
  } else {
    collectionGenerations.set(targetKey(workspaceId, collectionPath), ++nextGeneration);
  }
  eachCache((cache) => {
    for (const [key, entry] of cache.entries) {
      if (
        (workspaceId === undefined || entry.workspaceId === workspaceId) &&
        (collectionPath === undefined || entry.collectionPath === collectionPath)
      )
        cache.entries.delete(key);
    }
  });
  for (const listener of listeners) listener();
}

export function clearRelationPeekCacheForTests(): void {
  unsubscribeActivity?.();
  unsubscribeActivity = null;
  nextGeneration = 0;
  globalGeneration = 0;
  collectionGenerations.clear();
  activeTargets.clear();
  eachCache((cache) => cache.entries.clear());
  activeSessions.clear();
}
