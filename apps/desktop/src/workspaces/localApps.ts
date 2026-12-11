import type { ApprovalAgent } from "@dohc/security-contract/approval-provenance";
import { AppBackendRuntimeError } from "@dohc/app-backend-runtime";
import { parseAppPublicationCandidate } from "@dohc/security-contract/app-publication";
import { parseDatasetPath } from "@dohc/security-contract/dataset";
import type { LocalAppExternal } from "./localAppExternal";
import type { LocalAppLaunchBackend } from "./localAppLaunch";
import type { LocalAppKind, LocalAppPrepared, LocalAppRow, LocalAppStore } from "./localAppStore";
import type { createLocalCollectionApps } from "./localCollectionApps";
import type { createLocalDatasetApps } from "./localDatasetApps";
import type { createServerDatasetApps } from "./serverDatasetApps";
import type { createLocalUnconnectedApps } from "./localUnconnectedApps";
import { APP_PUBLICATION_LIMITS } from "./ownerAppPublication";
import type { WorkSummaryStore } from "./workSummaryStore";

/** The only local publication API exposed to owner handlers and browser launch. */
export function createLocalApps(
  store: LocalAppStore,
  dataset: ReturnType<typeof createLocalDatasetApps>,
  collection: ReturnType<typeof createLocalCollectionApps>,
  unconnected: ReturnType<typeof createLocalUnconnectedApps>,
  onPublicationChanged?: () => void,
  localBudget?: () => boolean,
  external?: LocalAppExternal,
  onServer?: () => Pick<ReturnType<typeof createServerDatasetApps>, "external"> | null,
  datasetPath?: (datasetId: string, signal: AbortSignal) => Promise<string | null>,
  /** Main's only: a preview never reads or adds to the work summary. */
  workSummary?: WorkSummaryStore,
) {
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
    (known === "dataset" ? dataset : known === "collection" ? collection : unconnected).current(
      publicationId,
      expected,
    );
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
    async checkBrowserPublication(publicationId, authorityRevision, signal) {
      if (kind(publicationId, authorityRevision) === "collection")
        await collection.checkBrowserPublication(publicationId, authorityRevision, signal);
    },
    // Each kind's request checks the approval first, in this same turn.
    request: async (publicationId, action, input, signal, activated, visitor) => {
      const reached = route(publicationId);
      if (reached === "unconnected")
        throw new Error("This app is not approved for workspace data.");
      if (visitor && reached !== "dataset")
        throw new Error("Only an app that uses a Collection's actions runs as a visitor.");
      return reached === "dataset"
        ? dataset.request(publicationId, action, input, signal, activated, visitor)
        : collection.request(publicationId, action, input, signal, activated);
    },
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
        const blocked = external.unavailable();
        if (blocked)
          throw new AppBackendRuntimeError({ code: "external_unavailable", message: blocked });
        return server.external(publicationId, input, signal);
      }
      return external.call(operation, input.input, signal, () =>
        kind(publicationId, input.authorityRevision),
      );
    },
    readBrowserFile: async (publicationId, input, signal, visitor) => {
      if (route(publicationId) !== "dataset")
        throw new Error("This app cannot read Collection files.");
      return dataset.readBrowserFile(publicationId, input, signal, visitor);
    },
    datasetRevisions(publicationId, authorityRevision) {
      if (route(publicationId) === "dataset")
        return dataset.datasetRevisions(publicationId, authorityRevision);
      kind(publicationId, authorityRevision);
      return null;
    },
    subscribeDatasetChanges(publicationId, authorityRevision, onWake) {
      if (route(publicationId) === "dataset")
        return dataset.subscribeDatasetChanges(publicationId, authorityRevision, onWake);
      kind(publicationId, authorityRevision);
      return () => {};
    },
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
    async openCollection(
      ...[id, revision, input, signal, show]: Parameters<
        NonNullable<LocalAppLaunchBackend["openCollection"]>
      >
    ) {
      try {
        if (!datasetPath || store.row(id, revision).kind !== "dataset") return false;
        const datasetId = await dataset.collectionForTable(id, revision, input, signal);
        if (!datasetId) return false;
        const path = await datasetPath(datasetId, signal);
        // The rules or the approval may have changed while the path was looked up.
        const still = await dataset.collectionForTable(id, revision, input, signal);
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
      agent?: ApprovalAgent | null,
      expectedAuthorityRevision?: number,
    ) {
      const candidate = parseAppPublicationCandidate(prepared.candidate, APP_PUBLICATION_LIMITS);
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
      const declared = candidate.capabilities[0];
      const result = !declared
        ? unconnected.activate(prepared, signal, agent, displace, expectedAuthorityRevision)
        : declared.kind !== "collection-create"
          ? await dataset.activate(prepared, signal, agent, expectedAuthorityRevision)
          : await collection.activate(prepared, signal, agent, displace, expectedAuthorityRevision);
      onPublicationChanged?.();
      return result;
    },
    has: (publicationId: string) => store.has(publicationId),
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
          ...(value.kind === "dataset"
            ? dataset.describe(value)
            : value.kind === "collection"
              ? collection.describe(value)
              : unconnected.describe(value)),
          ...(value.candidate.external ? { external: value.candidate.external } : {}),
          ...(value.candidate.workSummary
            ? { workSummary: { on: value.active && !!workSummary?.isOn(value.appRoot) } }
            : {}),
          ...(value.candidate.agent ? { agent: true as const } : {}),
          ...(value.candidate.signIn ? { signIn: true as const } : {}),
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
    openCollection: (id, ...rest) => of(id).openCollection(id, ...rest),
    external: (id, input, signal) => of(id).external!(id, input, signal),
    readBrowserFile: (id, input, signal) => of(id).readBrowserFile(id, input, signal),
    datasetRevisions: (id, revision) => of(id).datasetRevisions?.(id, revision) ?? null,
    subscribeDatasetChanges: (id, revision, onWake) =>
      of(id).subscribeDatasetChanges?.(id, revision, onWake) ?? (() => {}),
    workSummary: (id, revision) =>
      preview.has(id) ? null : (main.workSummary?.(id, revision) ?? null),
    setWorkSummary: (appRoot, on) => main.setWorkSummary(appRoot, on),
    ...(main.localBudget ? { localBudget: main.localBudget } : {}),
    activate: (prepared, signal, agent, expectedAuthorityRevision) =>
      (prepared.candidate.versionId === "main" ? main : preview).activate(
        prepared,
        signal,
        agent,
        expectedAuthorityRevision,
      ),
    has: (id) => main.has(id) || preview.has(id),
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
