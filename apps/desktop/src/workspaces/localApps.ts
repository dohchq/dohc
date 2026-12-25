import type { AppApprover } from "./appApproval";
import { AppBackendRuntimeError } from "@dohc/app-backend-runtime";
import { parseAppPublicationCandidate } from "@dohc/security-contract/app-publication";
import { parseDatasetPath } from "@dohc/security-contract/dataset";
import type { LocalAppExternal } from "./localAppExternal";
import type { LocalAppLaunchBackend } from "./localAppLaunch";
import type { LocalAppKind, LocalAppPrepared, LocalAppRow, LocalAppStore } from "./localAppStore";
import type { createLocalCollectionApps } from "./localCollectionApps";
import { approvedOperation, type DatasetAppKind } from "./localDatasetApps";
import type { createServerDatasetApps } from "./serverDatasetApps";
import { APP_PUBLICATION_LIMITS } from "./ownerAppPublication";
import type { WorkSummaryStore } from "./workSummaryStore";

type Activated = ReturnType<LocalAppStore["activate"]>;

/** What every app kind answers. A kind refuses what it can't do itself, with the error people see for it. */
export interface LocalAppKindAdapter {
  /** Throws unless the app is approved as this kind now, at `expected` when given. */
  current(publicationId: string, expected?: number): unknown;
  activate(
    prepared: LocalAppPrepared,
    signal: AbortSignal,
    by: AppApprover,
    expectedAuthorityRevision: number | undefined,
    /** Ends the binding of an approval this one replaces, in the same commit. */
    displace: (displaced: LocalAppRow | undefined, commit: () => void) => void,
  ): Activated | Promise<Activated>;
  /** Review app's row. Each kind adds what the app was approved for. */
  describe(value: LocalAppRow): {
    publicationId: string;
    authorityRevision: number;
    appRoot: string;
    sourceRevision: string;
    approved: boolean;
    active: boolean;
  };
  request: LocalAppLaunchBackend["request"];
  readBrowserFile: LocalAppLaunchBackend["readBrowserFile"];
  checkBrowserPublication: NonNullable<LocalAppLaunchBackend["checkBrowserPublication"]>;
  datasetRevisions: NonNullable<LocalAppLaunchBackend["datasetRevisions"]>;
  subscribeDatasetChanges: NonNullable<LocalAppLaunchBackend["subscribeDatasetChanges"]>;
  /** The Collection whose table the app may open beside it, or null. */
  collectionForTable: DatasetAppKind["collectionForTable"];
}

/** The answers of a kind whose apps reach no Collection rows. */
export const noCollectionRows = (current: LocalAppKindAdapter["current"]) => ({
  readBrowserFile: async (): Promise<unknown> => {
    throw new Error("This app cannot read Collection files.");
  },
  datasetRevisions(publicationId: string, authorityRevision: number) {
    current(publicationId, authorityRevision);
    return null;
  },
  subscribeDatasetChanges(publicationId: string, authorityRevision: number) {
    current(publicationId, authorityRevision);
    return () => {};
  },
  collectionForTable: async (): Promise<string | null> => null,
});

/** The only local publication API exposed to owner handlers and browser launch. */
export function createLocalApps({
  store,
  adapters,
  onPublicationChanged,
  localBudget,
  external,
  onServer,
  datasetPath,
  workSummary,
}: {
  store: LocalAppStore;
  adapters: {
    dataset: DatasetAppKind;
    collection: ReturnType<typeof createLocalCollectionApps>;
    unconnected: LocalAppKindAdapter;
  };
  onPublicationChanged?: () => void;
  localBudget?: () => boolean;
  external?: LocalAppExternal;
  onServer?: () => Pick<
    ReturnType<typeof createServerDatasetApps>,
    "external" | "releaseVisitorPreview"
  > | null;
  datasetPath?: (datasetId: string, signal: AbortSignal) => Promise<string | null>;
  /** Main's only: a preview never reads or adds to the work summary. */
  workSummary?: WorkSummaryStore;
}) {
  const { dataset, collection } = adapters;
  const byKind: Record<LocalAppKind, LocalAppKindAdapter> = adapters;
  const of = (publicationId: string, expected?: number) => byKind[route(publicationId, expected)];
  // An id hashes its kind with its candidate, so its kind never changes. Only this routing is remembered; each
  // kind's own check reads the approval live and refuses a row of another kind.
  const kinds = new Map<string, LocalAppKind>();
  const route = (publicationId: string, expected?: number) => {
    let known = kinds.get(publicationId);
    if (!known) {
      known = store.row(publicationId, expected).kind;
      if (kinds.size >= 256) kinds.clear();
      kinds.set(publicationId, known);
    }
    return known;
  };
  const kind = (publicationId: string, expected?: number) => {
    const known = route(publicationId, expected);
    byKind[known].current(publicationId, expected);
    return known;
  };
  // Ending or replacing a Dataset app's authority ends its binding in the same commit.
  const displace = (displaced: LocalAppRow | undefined, commit: () => void) =>
    displaced?.kind === "dataset" ||
    (displaced?.kind === "unconnected" && displaced.candidate.external && onServer?.())
      ? dataset.withdrawBinding(displaced, commit)
      : commit();
  const backend: LocalAppLaunchBackend = {
    browserPublication(publicationId) {
      kind(publicationId);
      return store.browserPublication(publicationId);
    },
    assertBrowserPublication(publicationId, authorityRevision) {
      kind(publicationId, authorityRevision);
    },
    checkBrowserPublication: async (id, ...rest) => of(id).checkBrowserPublication(id, ...rest),
    // Each kind's request checks the approval first, in this same turn.
    request: async (id, ...rest) => of(id).request(id, ...rest),
    operation: (id, revision, name, alias) =>
      approvedOperation(store.row(id, revision).candidate, name, alias),
    collectionFiles: (id, revision, signal) => collection.files(id, revision, signal),
    external: async (publicationId, input, signal, visitor) => {
      kind(publicationId, input.authorityRevision);
      const operation = store
        .row(publicationId, input.authorityRevision)
        .candidate.external?.find((value) => value.name === input.operation);
      // A link's visitor reaches only the calls the app shares with viewers, as on the server.
      if (!operation || !external || (visitor && operation.access === "owner"))
        throw new AppBackendRuntimeError({
          code: "external_not_approved",
          message: `This app has no approved outside call named ${JSON.stringify(input.operation)}.`,
        });
      const server = onServer?.();
      if (server) {
        if (visitor)
          throw new AppBackendRuntimeError({
            code: "external_unavailable",
            message: "Outside calls are disabled in visitor preview on synced homes.",
          });
        const blocked = external.unavailable();
        if (blocked)
          throw new AppBackendRuntimeError({ code: "external_unavailable", message: blocked });
        return server.external(publicationId, input, signal);
      }
      return external.call(operation, input.input, signal, () =>
        kind(publicationId, input.authorityRevision),
      );
    },
    readBrowserFile: async (id, ...rest) => of(id).readBrowserFile(id, ...rest),
    datasetRevisions: (id, ...rest) => of(id).datasetRevisions(id, ...rest),
    subscribeDatasetChanges: (id, ...rest) => of(id).subscribeDatasetChanges(id, ...rest),
    workSummary(publicationId, authorityRevision) {
      kind(publicationId, authorityRevision);
      const row = store.row(publicationId, authorityRevision);
      if (!row.candidate.workSummary || !workSummary?.isOn(row.appRoot)) return null;
      // A read may wait for a count. What that count adds is newer than any id the app has seen.
      const last = workSummary.lastId(row.appRoot);
      return (after) => workSummary.read(row.appRoot, Math.min(after, last));
    },
    ...(localBudget ? { localBudget } : {}),
  };
  return {
    ...backend,
    releaseVisitorPreview(sessionId: string) {
      onServer?.()?.releaseVisitorPreview(sessionId);
    },
    async openCollection(
      ...[id, revision, input, signal, show]: Parameters<
        NonNullable<LocalAppLaunchBackend["openCollection"]>
      >
    ) {
      try {
        if (!datasetPath) return false;
        const adapter = of(id, revision);
        const datasetId = await adapter.collectionForTable(id, revision, input, signal);
        if (!datasetId) return false;
        const path = await datasetPath(datasetId, signal);
        // The rules or the approval may have changed while the path was looked up.
        const still = await adapter.collectionForTable(id, revision, input, signal);
        signal.throwIfAborted();
        return (
          !!path &&
          still === datasetId &&
          show({
            datasetPath: parseDatasetPath(path),
            datasetId,
            tableId: input.table,
            history: input.history,
          })
        );
      } catch {
        return false;
      }
    },
    async activate(
      prepared: LocalAppPrepared,
      signal: AbortSignal,
      by: AppApprover,
      expectedAuthorityRevision?: number,
      check?: () => void,
    ) {
      const candidate = parseAppPublicationCandidate(prepared.candidate, APP_PUBLICATION_LIMITS);
      // Before anything changes, here or on the server, which keeps what it approves. The commit checks again.
      store.checkApproval(candidate, by);
      const blocked = candidate.external
        ? external
          ? external.unavailable()
          : "Apps can call outside services only in your own workspaces."
        : null;
      if (blocked) throw new Error(blocked);
      if (
        candidate.external &&
        candidate.capabilities[0]?.kind === "collection-create" &&
        onServer?.()
      )
        throw new Error(
          "Apps that create Collection files can't call outside services in synced workspaces.",
        );
      // Replacing a Collection app first settles the responses it admitted.
      await collection.settleRoot(candidate.appRoot);
      check?.();
      const declared = candidate.capabilities[0];
      const result = await byKind[
        !declared ? "unconnected" : declared.kind === "collection-create" ? "collection" : "dataset"
      ].activate(prepared, signal, by, expectedAuthorityRevision, displace);
      onPublicationChanged?.();
      return result;
    },
    /** Main's approval of an app root, for comparing another candidate with it. */
    approval: store.approval,
    /** Throws when `by` may not give the app what it asks for. */
    checkApproval: store.checkApproval,
    has: (publicationId: string) => store.has(publicationId),
    /** What an approved app holds, by its approval. */
    heldApp: (publicationId: string) => store.heldRow(publicationId)?.candidate,
    history: (appRoot: string, versionId: string) =>
      versionId === "main" ? store.history(appRoot) : [],
    readHistory: (publicationId: string) => store.readHistory(publicationId),
    verificationPublication(publicationId: string) {
      kind(publicationId);
      return store.verificationPublication(publicationId);
    },
    heldDatasetApp: (publicationId: string) => {
      const value = store.heldRow(publicationId);
      return value?.kind === "dataset" ? value : null;
    },
    list: (appRoot: string, versionId: string) =>
      store
        .list(appRoot)
        .filter((value) => value.candidate.versionId === versionId)
        .map((value) => ({
          ...byKind[value.kind].describe(value),
          ...(value.candidate.external ? { external: value.candidate.external } : {}),
          ...(value.candidate.workSummary
            ? { workSummary: { on: value.active && !!workSummary?.isOn(value.appRoot) } }
            : {}),
          ...(value.candidate.agent ? { agent: true as const } : {}),
          ...(value.candidate.signIn ? { signIn: true as const } : {}),
          accessApproval: store.accessApproval(value.publicationId),
          versionId,
        })),
    /** Only the window turns the switch. */
    setWorkSummary(appRoot: string, on: boolean) {
      const active = store.list(appRoot).find((value) => value.active);
      if (!workSummary || !active?.candidate.workSummary)
        throw new Error("This app doesn't ask for the daily work summary. Review it again.");
      workSummary.setSwitch(appRoot, on, active.authorityRevision, Date.now());
      onPublicationChanged?.();
    },
    /** Confirmed only when no admitted response can still be saved. Repeat at the returned revision to confirm. */
    async withdraw(publicationId: string, expected: number) {
      const ended = store.withdraw(publicationId, expected, displace);
      onPublicationChanged?.();
      const unresolvedCreates =
        ended.kind === "collection" ? await collection.confirm(publicationId) : 0;
      return unresolvedCreates
        ? {
            kind: "withdrawalUnconfirmed" as const,
            publicationId,
            authorityRevision: ended.authorityRevision,
            unresolvedCreates,
          }
        : { kind: "withdrawn" as const, publicationId, authorityRevision: ended.authorityRevision };
    },
    reconcile: () => collection.reconcile(),
    close: () => collection.close(),
  };
}

type LocalApps = ReturnType<typeof createLocalApps>;

export function routeLocalApps(main: LocalApps, preview: LocalApps): LocalApps {
  const of = (publicationId: string) => (preview.has(publicationId) ? preview : main);
  return {
    browserPublication: (id) => of(id).browserPublication(id),
    assertBrowserPublication: (id, revision) => of(id).assertBrowserPublication(id, revision),
    checkBrowserPublication: async (id, revision, signal) =>
      of(id).checkBrowserPublication?.(id, revision, signal),
    request: (id, ...rest) => of(id).request(id, ...rest),
    operation: (id, ...rest) => of(id).operation!(id, ...rest),
    collectionFiles: (id, ...rest) => of(id).collectionFiles!(id, ...rest),
    openCollection: (id, ...rest) => of(id).openCollection(id, ...rest),
    external: (id, ...rest) => of(id).external!(id, ...rest),
    readBrowserFile: (id, ...rest) => of(id).readBrowserFile(id, ...rest),
    datasetRevisions: (id, revision, visitor) =>
      of(id).datasetRevisions?.(id, revision, visitor) ?? null,
    subscribeDatasetChanges: (id, revision, onWake, visitor) =>
      of(id).subscribeDatasetChanges?.(id, revision, onWake, visitor) ?? (() => {}),
    releaseVisitorPreview: (sessionId) => {
      main.releaseVisitorPreview(sessionId);
      preview.releaseVisitorPreview(sessionId);
    },
    workSummary: (id, revision) =>
      preview.has(id) ? null : (main.workSummary?.(id, revision) ?? null),
    setWorkSummary: (appRoot, on) => main.setWorkSummary(appRoot, on),
    ...(main.localBudget ? { localBudget: main.localBudget } : {}),
    approval: (appRoot) => main.approval(appRoot),
    checkApproval: (candidate, by) =>
      (candidate.versionId === "main" ? main : preview).checkApproval(candidate, by),
    activate: (prepared, signal, by, expectedAuthorityRevision, check) =>
      (prepared.candidate.versionId === "main" ? main : preview).activate(
        prepared,
        signal,
        by,
        expectedAuthorityRevision,
        check,
      ),
    has: (id) => main.has(id) || preview.has(id),
    heldApp: (id) => of(id).heldApp(id),
    history: (appRoot, versionId) => main.history(appRoot, versionId),
    readHistory: (id) => main.readHistory(id),
    verificationPublication: (id) => of(id).verificationPublication(id),
    heldDatasetApp: (id) => main.heldDatasetApp(id),
    list: (appRoot, versionId) => (versionId === "main" ? main : preview).list(appRoot, versionId),
    withdraw: (id, expected) => of(id).withdraw(id, expected),
    reconcile: () => main.reconcile(),
    close: async () => {
      await Promise.all([main.close(), preview.close()]);
    },
  };
}
