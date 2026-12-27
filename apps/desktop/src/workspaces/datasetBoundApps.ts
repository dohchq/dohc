import { parseAppPublicationCandidate } from "@dohc/security-contract/app-publication";
import {
  type AppDatasetBinding,
  type AppDatasetCapability,
  type DatasetRevision,
} from "@dohc/security-contract/dataset";
import { datasetRevisionsCompatibleWithSources } from "@dohc/app-backend-runtime/dataset-host";
import { assessAppDatasetDrift } from "@dohc/security-contract/dataset-authorization";
import type { DatasetBoundApp, DatasetPermissionsPage } from "@dohc/cli/dataset";
import type { LocalAppRow } from "./localAppStore";
import { APP_PUBLICATION_LIMITS } from "./ownerAppPublication";

export interface ShareLinkPublication {
  publicationId: string;
  active: boolean;
  linkCurrent?: boolean;
  operatorTakedown?: boolean;
  ownerState?: "pending" | "current" | "replaced";
  authorityRevision: number;
  /** The share; null for an Owner Publication. */
  shareId: string | null;
  /** The link grant; absent for a Workspace or Owner Publication. */
  grantId?: string;
  candidate: unknown;
}

export function parseShareLinkPublication(
  workspaceId: string,
  ownerUserId: string,
  publicationId: string,
  raw: unknown,
): ShareLinkPublication | null {
  const row = raw as Record<string, unknown> | null;
  const owner = row?.owner as Record<string, unknown> | undefined;
  const own =
    owner?.shareId === undefined && owner?.grantId === undefined && row?.ownerState !== undefined;
  const ownerState =
    row?.ownerState === "pending" || row?.ownerState === "current" || row?.ownerState === "replaced"
      ? row.ownerState
      : undefined;
  return !row ||
    row.publicationId !== publicationId ||
    typeof row.active !== "boolean" ||
    (row.linkCurrent !== undefined && typeof row.linkCurrent !== "boolean") ||
    (own && ownerState === undefined) ||
    !Number.isSafeInteger(row.authorityRevision) ||
    (row.authorityRevision as number) < 1 ||
    owner?.workspaceId !== workspaceId ||
    owner.ownerUserId !== ownerUserId ||
    (!own &&
      (typeof owner.shareId !== "string" ||
        owner.shareId.length < 1 ||
        owner.shareId.length > 200)) ||
    (owner.grantId !== undefined &&
      (typeof owner.grantId !== "string" || owner.grantId.length < 1 || owner.grantId.length > 200))
    ? null
    : {
        publicationId,
        active: row.active,
        linkCurrent: row.linkCurrent !== false,
        operatorTakedown: Boolean(row.operatorTakedown),
        ...(ownerState ? { ownerState } : {}),
        authorityRevision: row.authorityRevision as number,
        shareId: typeof owner.shareId === "string" ? owner.shareId : null,
        ...(typeof owner.grantId === "string" ? { grantId: owner.grantId } : {}),
        candidate: row.candidate,
      };
}

const capFor = (capabilities: readonly unknown[], datasetId: string) =>
  capabilities.find(
    (c): c is AppDatasetCapability =>
      Boolean(c) &&
      typeof c === "object" &&
      (c as AppDatasetCapability).kind === "dataset" &&
      (c as AppDatasetCapability).datasetId === datasetId,
  );

export interface LocalFormJudgement {
  appRoot: string;
  binding: AppDatasetBinding;
  refusal: string | null;
}

export async function discoverDatasetBoundApps(input: {
  datasetId: string;
  targetRevision: DatasetRevision | (() => Promise<DatasetRevision>);
  targetSources?: { schemaSql: string; operationSource: string };
  previousRevision?: DatasetRevision;
  previousSources?: { schemaSql: string; operationSource: string };
  initialPermissionsPage?: DatasetPermissionsPage;
  permissionsPage?(): Promise<DatasetPermissionsPage>;
  historyRevision?(
    sha: string,
  ): Promise<{ revision: DatasetRevision; schemaSql?: string; operationSource?: string }>;
  lookupLocalApps?(ids: readonly string[]): Promise<ReadonlyMap<string, LocalAppRow> | null>;
  readShareLinkPublication?(id: string, signal: AbortSignal): Promise<ShareLinkPublication | null>;
  /**
   * Forms published from this List on this computer, each judged against the target by the form's own rule:
   * `refusal` says why the form would stop, or is null. Null when one of `ids` may be such a form but it can't tell.
   */
  judgeLocalForms?(
    ids: readonly string[],
    target: DatasetRevision,
    targetSources: { schemaSql: string; operationSource: string } | undefined,
  ): Promise<ReadonlyMap<string, LocalFormJudgement> | null>;
  signal: AbortSignal;
  timeoutMs?: number;
}): Promise<{ boundApps: DatasetBoundApp[]; boundAppsIncomplete?: true }> {
  input.signal.throwIfAborted();
  const bounded = AbortSignal.any([input.signal, AbortSignal.timeout(input.timeoutMs ?? 5_000)]);
  const boundApps: DatasetBoundApp[] = [];
  let incomplete = false;
  const finish = () =>
    incomplete ? { boundApps, boundAppsIncomplete: true as const } : { boundApps };
  const safe = async <T>(work: () => Promise<T>, fallback: T): Promise<T> => {
    if (input.signal.aborted) input.signal.throwIfAborted();
    if (bounded.aborted) {
      incomplete = true;
      return fallback;
    }
    let onAbort: (() => void) | undefined;
    try {
      const pending = work();
      pending.catch(() => {});
      const value = await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          onAbort = () => reject(bounded.reason ?? new Error("Discovery timed out."));
          bounded.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
      input.signal.throwIfAborted();
      return value;
    } catch (error) {
      if (input.signal.aborted) throw input.signal.reason ?? error;
      incomplete = true;
      return fallback;
    } finally {
      if (onAbort) bounded.removeEventListener("abort", onAbort);
    }
  };

  const page =
    input.initialPermissionsPage ??
    (input.permissionsPage ? await safe(input.permissionsPage, undefined) : undefined);
  if (!page) return finish();
  if (page.nextCursor !== null) incomplete = true;
  let bindings = page.permissions.filter((e) => e.kind === "app");
  if (bindings.length === 0) return finish();

  const target =
    typeof input.targetRevision === "function"
      ? await safe(input.targetRevision, undefined)
      : input.targetRevision;
  if (!target) return { boundApps: [], boundAppsIncomplete: true };

  if (input.judgeLocalForms) {
    const forms = await safe(
      () =>
        input.judgeLocalForms!(
          bindings.filter((e) => e.current).map((e) => e.principal),
          target,
          input.targetSources,
        ),
      null,
    );
    if (!forms) incomplete = true;
    for (const [principal, form] of forms ?? []) {
      boundApps.push({
        scope: "form",
        publicationId: principal,
        appRoot: form.appRoot,
        pinnedRevision: form.binding.revision,
        pinnedRevisionSha256: form.binding.revisionSha256,
        operationIds: [...form.binding.operationIds],
        status: form.refusal ? "incompatible" : "compatible",
        ...(form.refusal
          ? {
              reasons: [
                form.refusal.length > 512 ? `${form.refusal.slice(0, 509)}...` : form.refusal,
              ],
            }
          : {}),
      });
    }
    bindings = bindings.filter((e) => !forms?.has(e.principal));
  }

  const localRows = input.lookupLocalApps
    ? await safe(() => input.lookupLocalApps!(bindings.map((e) => e.principal)), null)
    : new Map<string, LocalAppRow>();
  if (localRows === null) incomplete = true;

  type SavedEntry = { revision: DatasetRevision; schemaSql?: string; operationSource?: string };
  const targetEntry: SavedEntry = { revision: target, ...input.targetSources };
  const history = new Map<string, SavedEntry | undefined>([
    [target.revisionSha256, targetEntry],
    ...(input.previousRevision
      ? [
          [
            input.previousRevision.revisionSha256,
            { revision: input.previousRevision, ...input.previousSources },
          ] as const,
        ]
      : []),
  ]);
  const add = async (
    meta: Pick<
      Exclude<DatasetBoundApp, { scope: "form" }>,
      "scope" | "publicationId" | "authorityRevision" | "appRoot" | "shareId" | "grantId"
    >,
    cap: AppDatasetCapability,
    bindingCurrent: boolean,
  ) => {
    let pinnedEntry: SavedEntry | undefined;
    const sha = cap.revisionSha256;
    if (history.has(sha)) pinnedEntry = history.get(sha);
    else if (input.historyRevision && !bounded.aborted) {
      const saved = await safe(() => input.historyRevision!(sha), undefined);
      pinnedEntry =
        saved?.revision.datasetId === input.datasetId && saved.revision.revisionSha256 === sha
          ? saved
          : undefined;
      if (!pinnedEntry) incomplete = true;
      history.set(sha, pinnedEntry);
    } else if (bounded.aborted) {
      incomplete = true;
    }
    const pinnedRevision = pinnedEntry?.revision;
    const preservesAccess =
      input.previousRevision === undefined
        ? true
        : pinnedEntry !== undefined &&
          datasetRevisionsCompatibleWithSources(pinnedEntry, targetEntry);
    const drift = assessAppDatasetDrift(cap, target, {
      scope: meta.scope,
      bindingCurrent,
      preservesAccess,
      pinnedRevision,
    });
    boundApps.push({
      ...meta,
      ...(cap.alias !== undefined ? { alias: cap.alias } : {}),
      pinnedRevision: cap.revision,
      pinnedRevisionSha256: cap.revisionSha256,
      operationIds: [...cap.operationIds],
      status: drift.status,
      ...(drift.reasons.length > 0 ? { reasons: drift.reasons } : {}),
    });
  };

  const remote = [];
  for (const e of bindings) {
    const row = localRows?.get(e.principal);
    const cap = row ? capFor(row.candidate.capabilities, input.datasetId) : undefined;
    if (row && cap) {
      try {
        await add(
          {
            scope: "local",
            publicationId: e.principal,
            authorityRevision: row.authorityRevision,
            appRoot: row.appRoot,
          },
          cap,
          e.current,
        );
      } catch (error) {
        if (input.signal.aborted) throw error;
        incomplete = true;
      }
    } else remote.push(e);
  }

  if (remote.length > 0 && !input.readShareLinkPublication) incomplete = true;
  for (let i = 0; input.readShareLinkPublication && i < remote.length; i += 4) {
    input.signal.throwIfAborted();
    if (bounded.aborted) {
      incomplete = true;
      break;
    }
    const batch = await Promise.all(
      remote.slice(i, i + 4).map(async (e) => ({
        e,
        found: await safe(() => input.readShareLinkPublication!(e.principal, bounded), null),
      })),
    );
    for (const { e, found } of batch) {
      if (!found) {
        incomplete = true;
        continue;
      }
      if (
        !found.active ||
        found.operatorTakedown ||
        found.linkCurrent === false ||
        found.ownerState === "replaced"
      )
        continue;
      try {
        const cand = parseAppPublicationCandidate(found.candidate, APP_PUBLICATION_LIMITS);
        const cap = capFor(cand.capabilities, input.datasetId);
        if (!cap) {
          incomplete = true;
          continue;
        }
        await add(
          {
            scope:
              found.shareId === null ? "owner" : found.grantId === undefined ? "workspace" : "link",
            publicationId: e.principal,
            authorityRevision: found.authorityRevision,
            appRoot: cand.appRoot,
            ...(found.shareId === null ? {} : { shareId: found.shareId }),
            ...(found.grantId === undefined ? {} : { grantId: found.grantId }),
          },
          cap,
          e.current,
        );
      } catch (error) {
        if (input.signal.aborted) throw input.signal.reason ?? error;
        incomplete = true;
      }
    }
  }

  boundApps.sort(
    (a, b) =>
      a.scope.localeCompare(b.scope) ||
      a.appRoot.localeCompare(b.appRoot) ||
      a.publicationId.localeCompare(b.publicationId),
  );
  return finish();
}
