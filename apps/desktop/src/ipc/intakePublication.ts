import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { isSharedWithMePath } from "@dohc/workspace-core";
import { isShareablePath } from "@dohc/security-contract/share-selector";
import { OwnerAppPublicationResult } from "./ownerAppPublicationContract";
import {
  RelayShareLinkEndResponse,
  RelayShareLinkListResponse,
  type IntakeRequest,
  type IntakeResult,
} from "./bridgeContract";
import type { createOwnerAppPublicationHandler } from "./ownerAppPublicationIpc";
import type { RegistryEntry } from "../workspaces/registryStore";
import type { PhysicalWorkspace } from "../workspaces/workspaceAuthorityOwner";
import type { LocalDatasetHost } from "../workspaces/localDatasetHost";
import {
  advanceIntakeLocalBinding,
  intakeColumns,
  intakeInput,
  intakeOperationId,
  intakeRetryKey,
  type IntakeRecord,
} from "../workspaces/localIntakes";
import {
  buildIntakeMigrationSql,
  INTAKE_NOT_EMPTY_MARKER,
  prepareIntake,
} from "../workspaces/intakeProjection";
import { createRemoteDatasetData } from "../workspaces/remoteDataset";
import { credentialScopedOperation } from "../workspaces/credentialScopedOperation";
import type { CloudCredentials } from "../workspaces/cloudCredentialStore";
import { withWorkspaceSyncTransition } from "../workspaces/stopWorkspaceSync";

type Home = PhysicalWorkspace<RegistryEntry>;
type Operation = {
  workspace: Home;
  signal: AbortSignal;
  session: { generation: number };
  assertCurrent(): void;
};
type Prepared = Awaited<ReturnType<typeof prepareIntake>>;
type Dependencies = Pick<
  Parameters<typeof createOwnerAppPublicationHandler<unknown, Home, Operation>>[0],
  | "flushCapture"
  | "withAdapter"
  | "compile"
  | "currentCredentialGeneration"
  | "relayJson"
  | "upload"
> & {
  credentials(): Promise<CloudCredentials | null>;
  findWorkspace(id: string): RegistryEntry | null;
  hostForWorkspace(home: Home, signal: AbortSignal): Promise<LocalDatasetHost>;
  storeExists(rootPath: string): Promise<boolean>;
};
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const summary = ({ appRoot, listName, fields, files, action }: IntakeRecord) => ({
  appRoot,
  listName,
  fields,
  files,
  action,
});
export const intakeMatchesCredentials = (
  record: IntakeRecord,
  credentials: CloudCredentials | null,
) =>
  credentials !== null &&
  credentials.userId === record.userId &&
  credentials.serverUrl === record.serverUrl &&
  credentials.relayUrl === record.relayUrl;
const intakeFieldValue = z.union([
  z.string(),
  z.number().finite(),
  z.boolean(),
  z.array(z.string()),
  z.null(),
]);
const pendingRow = z.object({
  id: z.string().min(1).max(256),
  version: z.number().int().positive(),
  values: z.record(z.string(), intakeFieldValue),
});
const publishedAppRow = z.object({
  publicationId: z.string().regex(/^[a-f0-9]{64}$/),
  authorityRevision: z.number().int().positive(),
  active: z.boolean(),
  operatorTakedown: z.never().optional(),
  owner: z.object({
    workspaceId: z.string(),
    shareId: z.string(),
    grantId: z.string(),
    generation: z.literal(1),
  }),
  candidate: z.unknown(),
});

// An abort from the caller reaches the work, and the work can also stop itself.
function childController(parent: AbortSignal) {
  const controller = new AbortController();
  const abort = () => controller.abort(parent.reason);
  if (parent.aborted) abort();
  else parent.addEventListener("abort", abort, { once: true });
  return { controller, dispose: () => parent.removeEventListener("abort", abort) };
}

/**
 * Runs related relay requests side by side. The first failure cancels the others,
 * and every request settles before that failure is reported.
 */
export async function settleTogether<const T extends readonly unknown[]>(
  parentSignal: AbortSignal,
  tasks: { [K in keyof T]: (signal: AbortSignal) => Promise<T[K]> },
): Promise<T> {
  const { controller, dispose } = childController(parentSignal);
  let failure: { error: unknown } | undefined;
  try {
    const results = await Promise.allSettled(
      tasks.map(async (task: (signal: AbortSignal) => Promise<unknown>) => {
        try {
          return await task(controller.signal);
        } catch (error) {
          failure ??= { error };
          controller.abort(error);
          throw error;
        }
      }),
    );
    if (failure) throw failure.error;
    return results.map((result) => (result as PromiseFulfilledResult<unknown>).value) as never;
  } finally {
    dispose();
  }
}

export const UPLOAD_CONCURRENCY = 4;

/**
 * Uploads at most UPLOAD_CONCURRENCY files at once. The first failure cancels the
 * remaining uploads, and every started upload settles before that failure is reported.
 */
export async function uploadFiles<File>(
  files: readonly File[],
  runUpload: (file: File, signal: AbortSignal) => Promise<unknown>,
  parentSignal: AbortSignal,
): Promise<void> {
  const { controller, dispose } = childController(parentSignal);
  let failure: { error: unknown } | undefined;
  let next = 0;
  const worker = async () => {
    while (!failure && next < files.length) {
      const file = files[next++]!;
      try {
        controller.signal.throwIfAborted();
        await runUpload(file, controller.signal);
      } catch (error) {
        failure ??= { error };
        controller.abort(error);
      }
    }
  };
  try {
    await Promise.allSettled(
      Array.from({ length: Math.min(UPLOAD_CONCURRENCY, files.length) }, worker),
    );
  } finally {
    dispose();
  }
  if (failure) throw failure.error;
}

// One empty relay scope per publication. Never derive its address from the home or the local list.
function onRelay(
  workspaceId: string,
  deps: Pick<Dependencies, "currentCredentialGeneration" | "relayJson" | "findWorkspace"> & {
    upload?: Dependencies["upload"];
  },
  host: LocalDatasetHost,
  record: IntakeRecord,
  credentials: CloudCredentials,
  signal: AbortSignal,
  session: ReturnType<typeof credentialScopedOperation>,
  credentialGeneration: number,
) {
  if (!intakeMatchesCredentials(record, credentials))
    throw new Error("Sign in to the account that published this app.");
  const { deploymentId, remote } = record;
  const base = "/sync/" + deploymentId;
  const request = (path: string, body?: unknown, requestSignal = signal) =>
    session.run(() =>
      deps.relayJson(credentials, path, {
        signal: requestSignal,
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      }),
    );
  const data = createRemoteDatasetData({
    workspaceId: deploymentId,
    credentials,
    credentialGeneration,
    currentCredentialGeneration: deps.currentCredentialGeneration,
    assertCurrent: session.assertCurrent,
    relayJson: deps.relayJson,
    signal,
  });
  const listLinks = async (requestSignal = signal) =>
    RelayShareLinkListResponse.parse(
      await request(base + "/shares/links", undefined, requestSignal),
    );
  const links = async (requestSignal = signal) => {
    const page = await listLinks(requestSignal);
    const link = page.links.find(
      (row) => row.grantId === record.grant?.grantId && row.shareId === record.grant?.shareId,
    );
    if (!link) throw new Error("The server could not confirm this app link.");
    return link;
  };
  const listAppPublications = async (requestSignal = signal) => {
    const publications: Array<
      Extract<z.infer<typeof OwnerAppPublicationResult>, { kind: "listed" }>["publications"][number]
    > = [];
    let cursor: string | undefined;
    const seen = new Set<string>();
    for (let pageNumber = 0; pageNumber < 40; pageNumber++) {
      requestSignal.throwIfAborted();
      const query = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
      const page = OwnerAppPublicationResult.parse({
        ...z
          .looseObject({})
          .parse(
            await request(`${base}/app-publications?appRoot=app${query}`, undefined, requestSignal),
          ),
        kind: "listed",
      });
      if (page.kind !== "listed") return [];
      publications.push(...page.publications);
      cursor = page.nextCursor ?? undefined;
      if (!cursor) break;
      if (seen.has(cursor)) throw new Error("The publication list changed. Try again.");
      seen.add(cursor);
    }
    return publications;
  };
  const uploadPrepared = (prepared: Prepared, uploadSignal: AbortSignal) =>
    uploadFiles(
      prepared.files,
      (file, fileSignal) =>
        session.run(() =>
          deps.upload!(credentials, deploymentId, file.sha256, file.bytes, fileSignal),
        ),
      uploadSignal,
    );
  const deliverRow = async (row: z.infer<typeof pendingRow>): Promise<boolean> => {
    const { datasetId } = record.local;
    if (host.transferInFlight(datasetId)) return false;
    const transfer = host.transferStatus(datasetId);
    if (transfer?.state === "ready") return false;
    if (transfer?.state === "imported") {
      const currentWorkspace = deps.findWorkspace(workspaceId);
      if (!currentWorkspace?.remote) {
        if (currentWorkspace?.pausedRemote)
          throw new Error("Resume syncing this workspace to deliver submissions.");
        return false;
      }
      if (
        credentials.serverUrl !== currentWorkspace.remote.serverUrl ||
        credentials.userId !== currentWorkspace.remote.ownerUserId
      )
        throw new Error("Sign in to the account syncing this workspace to deliver submissions.");
      const remoteTarget = createRemoteDatasetData({
        workspaceId,
        credentials,
        credentialGeneration,
        currentCredentialGeneration: deps.currentCredentialGeneration,
        assertCurrent: session.assertCurrent,
        relayJson: deps.relayJson,
        signal,
      });
      const targetArtifacts = await remoteTarget.approvedArtifacts(datasetId);
      intakeColumns(
        targetArtifacts.revision,
        {
          ...record.local,
          revision: targetArtifacts.revision.revision,
          revisionSha256: targetArtifacts.revision.revisionSha256,
        },
        record.fields,
      );
      const deliveryRecord = advanceIntakeLocalBinding(record, targetArtifacts.revision);
      await remoteTarget.invoke({
        datasetId,
        revision: targetArtifacts.revision.revision,
        revisionSha256: targetArtifacts.revision.revisionSha256,
        operationId: intakeOperationId(record),
        input: intakeInput(deliveryRecord, row.values),
        idempotencyKey: intakeRetryKey(record.deploymentId, row.id),
        signal,
      });
      return true;
    }
    await host.intakes.deliver({
      deploymentId,
      rowId: row.id,
      values: row.values,
      signal,
      assertCurrent: session.assertCurrent,
    });
    return true;
  };
  const receive = async (overrideScope?: {
    revision: number;
    revisionSha256: string;
  }): Promise<number> => {
    const scope = {
      datasetId: deploymentId,
      revision: overrideScope?.revision ?? remote.revision,
      revisionSha256: overrideScope?.revisionSha256 ?? remote.revisionSha256,
    };
    let drained = 0;
    // A single row fits even for the largest accepted form. Bound each turn so End link can take priority.
    for (let n = 0; n < 8; n++) {
      const page = await data.invoke({
        ...scope,
        operationId: remote.readId,
        input: { limit: 1 },
        idempotencyKey: randomUUID(),
      });
      const row = z.object({ rows: z.array(pendingRow).max(1) }).parse(page.result).rows[0];
      if (!row) {
        if (record.phase === "draining") host.intakes.remove(deploymentId);
        return drained;
      }
      if (!(await deliverRow(row))) return drained;
      await data.invoke({
        ...scope,
        operationId: remote.deleteId,
        input: { id: row.id, expectedVersion: row.version },
        idempotencyKey: hash([deploymentId, row.id, "ack"]),
      });
      drained += 1;
    }
    return drained;
  };
  const drainAll = async (overrideScope?: { revision: number; revisionSha256: string }) => {
    for (let turn = 0; turn < 64; turn++) {
      const count = await receive(overrideScope);
      if (count < 8) return;
    }
    throw new Error("Submissions are still arriving. Try again in a moment.");
  };
  return {
    receive,
    drainAll,
    async publish(prepared: Prepared) {
      const intake = { datasetId: deploymentId, revisionSha256: remote.revisionSha256 };
      // Older relays require workspaceId and reject this request before creating a home.
      const receipt = z
        .object({
          ok: z.literal(true),
          workspaceId: z.literal(deploymentId),
          intake: z.object({
            datasetId: z.literal(deploymentId),
            revisionSha256: z.literal(remote.revisionSha256),
          }),
        })
        .safeParse(await request("/sync/workspaces", { deploymentId, intake }));
      if (!receipt.success)
        throw new Error("This server does not support publishing a form from a local workspace.");
      await data.activate(prepared.projection);
      record.registered = true;
      host.intakes.save(record);
      const grant = z
        .object({
          ok: z.literal(true),
          workspaceId: z.literal(deploymentId),
          shareId: z.string().min(1),
          grantId: z.string().min(1),
          access: z.literal("view"),
          selector: z.object({ paths: z.tuple([z.literal("app")]), versionId: z.null() }),
        })
        .parse(
          await request(base + "/shares/links", {
            paths: ["app"],
            access: "view",
            operationId: deploymentId,
          }),
        );
      if (
        record.grant &&
        (grant.shareId !== record.grant.shareId || grant.grantId !== record.grant.grantId)
      )
        throw new Error("The server returned a different app link.");
      record.grant = { shareId: grant.shareId, grantId: grant.grantId };
      host.intakes.save(record);
      await uploadPrepared(prepared, signal);
      const row = publishedAppRow.parse(
        await request(base + "/app-publications", {
          ...record.grant,
          expectedGrantGeneration: 1,
          expectedCurrentPublicationId: null,
          candidate: prepared.candidate,
        }),
      );
      if (
        !row.active ||
        row.owner.workspaceId !== deploymentId ||
        row.owner.shareId !== grant.shareId ||
        row.owner.grantId !== grant.grantId ||
        !isDeepStrictEqual(row.candidate, prepared.candidate)
      )
        throw new Error("The server returned a different app. Review it again.");
      record.publicationId = row.publicationId;
      record.linkPublicationId = record.linkPublicationId ?? row.publicationId;
      host.intakes.save(record);
      z.object({
        publicationId: z.literal(row.publicationId),
        authorityRevision: z.literal(row.authorityRevision),
        datasetIds: z.tuple([z.literal(deploymentId)]),
      }).parse(
        await request(base + "/app-publications/" + row.publicationId + "/backend/activate", {
          authorityRevision: row.authorityRevision,
        }),
      );
      host.intakes.save({ ...record, phase: "live" });
    },
    async update(nextRecord: IntakeRecord, prepared: Prepared) {
      if (!record.grant)
        throw new Error("This link is missing its server grant. End it and publish again.");
      if (record.local.datasetId !== nextRecord.local.datasetId)
        throw new Error(
          "A published link keeps its list. End the link and publish again to switch lists.",
        );
      const latestRecord = () =>
        host.intakes.list().find((entry) => entry.deploymentId === deploymentId) ?? record;
      const mergedDelivery = (baseRecord: IntakeRecord): IntakeRecord => {
        const merged: IntakeRecord = {
          ...baseRecord,
          remote: nextRecord.remote,
          fields: nextRecord.fields,
          local: nextRecord.local,
          listName: nextRecord.listName,
          action: nextRecord.action,
          files: nextRecord.files,
        };
        return baseRecord.local.revision > nextRecord.local.revision
          ? advanceIntakeLocalBinding(
              merged,
              host.approvedArtifacts(nextRecord.local.datasetId).revision,
            )
          : merged;
      };
      const currentArtifacts = await data.approvedArtifacts(deploymentId);
      if (
        currentArtifacts.revision.revisionSha256 !== prepared.projection.revision.revisionSha256
      ) {
        if (prepared.projection.revision.revision !== currentArtifacts.revision.revision + 1) {
          const latest = latestRecord();
          host.intakes.save({
            ...latest,
            remote: {
              ...latest.remote,
              revision: currentArtifacts.revision.revision,
              revisionSha256: currentArtifacts.revision.revisionSha256,
            },
          });
          throw new Error(
            "A previous update changed this form's fields. Review it again before updating.",
          );
        }
        for (let attempt = 0; attempt < 2; attempt++) {
          await drainAll({
            revision: currentArtifacts.revision.revision,
            revisionSha256: currentArtifacts.revision.revisionSha256,
          });
          const fresh = await data.approvedArtifacts(deploymentId);
          if (fresh.revision.revisionSha256 === prepared.projection.revision.revisionSha256) break;
          const currentTable = fresh.revision.definition.tables[0]?.sqlName ?? "entries";
          const migrationSql = buildIntakeMigrationSql(prepared.projection.schemaSql, currentTable);
          let candidateId: string | undefined;
          try {
            if (
              !data.prepareMigrationCandidate ||
              !data.approveMigrationCandidate ||
              !data.discardMigrationCandidate
            )
              throw new Error("This server does not support updating published form fields.");
            const candidate = await data.prepareMigrationCandidate({
              workspaceId: deploymentId,
              revision: prepared.projection.revision,
              schemaSql: prepared.projection.schemaSql,
              operationSource: prepared.projection.operationSource,
              expected: fresh.cursor,
              migrationSql,
              signal,
            });
            candidateId = candidate.candidateId;
            await data.approveMigrationCandidate({
              workspaceId: deploymentId,
              datasetId: deploymentId,
              candidateId: candidate.candidateId,
              checkpointSha256: candidate.checkpointSha256,
              signal,
            });
            // Persist the advanced relay revision and delivery fields immediately while keeping
            // the prior activated digest/publicationId so End link drains new-field submissions
            // even if activation's HTTP response is lost, and Update stays offered until confirmed.
            host.intakes.save(mergedDelivery(latestRecord()));
            break;
          } catch (error) {
            if (candidateId && data.discardMigrationCandidate) {
              await data
                .discardMigrationCandidate({
                  workspaceId: deploymentId,
                  datasetId: deploymentId,
                  candidateId,
                  signal,
                })
                .catch(() => {});
            }
            const message = error instanceof Error ? error.message : String(error);
            if (
              attempt === 0 &&
              (message.includes(INTAKE_NOT_EMPTY_MARKER) || /conflict|changed/i.test(message))
            ) {
              continue;
            }
            throw error;
          }
        }
      }
      const [, publications] = await settleTogether(signal, [
        (taskSignal) => uploadPrepared(prepared, taskSignal),
        (taskSignal) => listAppPublications(taskSignal),
      ]);
      const currentLive = publications
        .filter((p) => p.active && !p.manifestUnavailable && p.appRoot === "app")
        .sort((a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0))[0]?.publicationId;
      const expectedCurrentPublicationId = currentLive ?? record.publicationId ?? null;
      const published = publishedAppRow.parse(
        await request(base + "/app-publications", {
          ...record.grant,
          expectedGrantGeneration: 1,
          expectedCurrentPublicationId,
          candidate: prepared.candidate,
        }),
      );
      if (
        published.owner.workspaceId !== deploymentId ||
        published.owner.shareId !== record.grant.shareId ||
        published.owner.grantId !== record.grant.grantId ||
        !isDeepStrictEqual(published.candidate, prepared.candidate)
      )
        throw new Error("The server returned a different app. Review it again.");
      let activePubId = published.publicationId;
      let activeAuthorityRevision = published.authorityRevision;
      if (!published.active) {
        const reactivated = z
          .object({
            publicationId: z.literal(published.publicationId),
            authorityRevision: z.number().int().positive(),
            active: z.literal(true),
          })
          .parse(
            await request(base + "/app-publications/" + published.publicationId + "/reactivate", {
              expectedAuthorityRevision: published.authorityRevision,
            }),
          );
        activePubId = reactivated.publicationId;
        activeAuthorityRevision = reactivated.authorityRevision;
      }
      host.intakes.save(mergedDelivery(latestRecord()));
      z.object({
        publicationId: z.literal(activePubId),
        authorityRevision: z.literal(activeAuthorityRevision),
        datasetIds: z.tuple([z.literal(deploymentId)]),
      }).parse(
        await request(base + "/app-publications/" + activePubId + "/backend/activate", {
          authorityRevision: activeAuthorityRevision,
        }),
      );
      const saved: IntakeRecord = {
        ...mergedDelivery(latestRecord()),
        digest: nextRecord.digest,
        registered: true,
        grant: record.grant,
        publicationId: activePubId,
        linkPublicationId: record.linkPublicationId ?? record.publicationId ?? activePubId,
        phase: "live",
      };
      host.intakes.save(saved);
    },
    async link() {
      const [link, publications] = await settleTogether(signal, [
        (taskSignal) => links(taskSignal),
        (taskSignal) => listAppPublications(taskSignal),
      ]);
      if (
        !link.url ||
        link.status !== "active" ||
        link.damaged ||
        link.access !== "view" ||
        link.generation !== 1 ||
        link.selector.versionId !== null ||
        JSON.stringify(link.selector.paths) !== '["app"]' ||
        !record.publicationId ||
        !publications.some(
          (p) =>
            p.publicationId === record.publicationId &&
            p.shareId === link.shareId &&
            p.grantId === link.grantId &&
            p.active &&
            p.linkCurrent &&
            !p.manifestUnavailable &&
            !p.operatorTakedown &&
            p.appRoot === "app",
        )
      )
        throw new Error("The server could not confirm a live app link.");
      return { url: link.url, publicationId: record.linkPublicationId ?? record.publicationId };
    },
    async end() {
      // A failed response can still have created a grant in this deployment. No other app shares its scope.
      if (record.registered && !record.grant) {
        const { links, nextCursor } = await listLinks();
        if (links.length > 1 || nextCursor)
          throw new Error("The server returned unexpected links for this form.");
        const link = links[0];
        if (link) record.grant = { shareId: link.shareId, grantId: link.grantId };
      }
      if (record.grant) {
        const link = await links();
        if (link.status === "active") {
          RelayShareLinkEndResponse.parse(
            await request("/sync/shares/" + encodeURIComponent(link.shareId) + "/revoke", {
              workspaceId: deploymentId,
              grantId: link.grantId,
              expectedDependentGrantIds: link.dependents.map((d) => d.grantId),
            }),
          );
          if ((await links()).status !== "revoked")
            throw new Error("The server has not confirmed the end of this link.");
        }
      }
      if (record.publicationId) host.intakes.save({ ...record, phase: "draining" });
      else host.intakes.remove(deploymentId);
    },
  };
}

/**
 * Drains pending submissions for every pre-sync local intake into the local
 * Collections before a workspace starts syncing, refusing only if an active
 * intake belongs to a different signed-in account.
 */
export async function drainLocalIntakesBeforeSync(input: {
  workspace: RegistryEntry;
  credentials: CloudCredentials | null;
  credentialGeneration: number;
  signal: AbortSignal;
  deps: Pick<Dependencies, "currentCredentialGeneration" | "relayJson" | "findWorkspace"> & {
    hostForWorkspace(workspace: RegistryEntry, signal: AbortSignal): Promise<LocalDatasetHost>;
  };
}): Promise<void> {
  const { workspace, credentials, credentialGeneration, signal, deps } = input;
  const host = await deps.hostForWorkspace(workspace, signal);
  const items = host.intakes
    .list()
    .filter((record) => !host.transferStatus(record.local.datasetId));
  if (!items.length) return;
  for (const record of items) {
    if (!intakeMatchesCredentials(record, credentials)) {
      throw new Error(
        `Sign in to the account that published ${record.appRoot}, or end its link in Published apps before syncing this workspace.`,
      );
    }
  }
  if (!credentials?.relayUrl)
    throw new Error("Sign in to a server that supports app publishing before syncing.");
  const session = credentialScopedOperation({
    capturedGeneration: credentialGeneration,
    currentGeneration: deps.currentCredentialGeneration,
    assertCurrent: () => {
      signal.throwIfAborted();
      const current = deps.findWorkspace(workspace.workspaceId);
      if (!current || current.rootPath !== workspace.rootPath)
        throw new Error("Workspace changed while receiving form submissions.");
    },
  });
  for (const record of items) {
    if (!record.publicationId) continue;
    await onRelay(
      workspace.workspaceId,
      deps,
      host,
      record,
      credentials,
      signal,
      session,
      credentialGeneration,
    ).drainAll();
  }
}

// A review belongs to one window session. Its digest covers the exact bundle, delivery binding and destination.
export function createIntakePublication(deps: Dependencies) {
  const reviews = new Map<
    number,
    {
      home: symbol;
      generation: number;
      session: number;
      digest: string;
      appRoot: string;
      deploymentId: string;
      expires: number;
    }
  >();
  const receiving = new Set<string>();
  const problems = new Map<string, string>();
  return async (
    input: IntakeRequest,
    operation: Operation,
    caller: number,
  ): Promise<IntakeResult> => {
    const { workspace, signal } = operation;
    const { workspaceId } = workspace;
    const requiresUnsynced = input.action === "review" || input.action === "publish";
    function assertHome() {
      signal.throwIfAborted();
      operation.assertCurrent();
      const current = deps.findWorkspace(workspaceId);
      if (
        input.workspaceId !== workspaceId ||
        !current ||
        current.kind !== "personal" ||
        current.mode !== "local-first" ||
        current.shareView !== undefined ||
        current.joinBootstrapPending ||
        (requiresUnsynced && (current.remote || current.pausedRemote))
      )
        throw new Error("Open the original local workspace to manage this form.");
    }
    assertHome();
    if (
      (input.action === "receive" || input.action === "list") &&
      !(await deps.storeExists(workspace.rootPath))
    ) {
      const credentials = await deps.credentials();
      return {
        items: [],
        account: credentials
          ? { serverUrl: credentials.serverUrl, email: credentials.email }
          : null,
      };
    }
    const host = await deps.hostForWorkspace(workspace, signal);
    const credentials = await deps.credentials();
    const generation = deps.currentCredentialGeneration();
    const session = credentialScopedOperation({
      capturedGeneration: generation,
      currentGeneration: deps.currentCredentialGeneration,
      assertCurrent: assertHome,
    });
    session.assertCurrent();
    const account = credentials
      ? { serverUrl: credentials.serverUrl, email: credentials.email }
      : null;
    const result = (): IntakeResult => {
      session.assertCurrent();
      return {
        account,
        items: host.intakes.list().map((r) => ({
          ...summary(r),
          deploymentId: r.deploymentId,
          digest: r.digest,
          serverUrl: r.serverUrl,
          accountMatches: intakeMatchesCredentials(r, credentials),
          phase: r.phase,
          problem: intakeMatchesCredentials(r, credentials)
            ? problems.get(r.deploymentId)
            : "Sign in to the account that published this app to receive submissions or end its link.",
        })),
      };
    };
    if (input.action === "list" || (!credentials && input.action === "receive")) return result();
    if (!credentials?.relayUrl)
      throw new Error("Sign in to a server that supports app publishing.");
    const relayUrl = credentials.relayUrl;
    const relay = (r: IntakeRecord) =>
      onRelay(workspaceId, deps, host, r, credentials, signal, session, generation);
    return withWorkspaceSyncTransition(workspaceId, async () => {
      session.assertCurrent();
      if (input.action === "receive") {
        for (const record of host.intakes.list()) {
          const id = record.deploymentId;
          if (
            !record.publicationId ||
            !intakeMatchesCredentials(record, credentials) ||
            receiving.has(id)
          )
            continue;
          receiving.add(id);
          try {
            await relay(record).receive();
            problems.delete(id);
          } catch (error) {
            session.assertCurrent();
            problems.set(
              id,
              error instanceof Error
                ? error.message
                : "Couldn’t receive submissions. Check your connection.",
            );
          } finally {
            receiving.delete(id);
          }
        }
        return result();
      }
      const items = host.intakes.list();
      if (input.action === "link" || input.action === "end") {
        const record = items.find((r) => r.deploymentId === input.deploymentId);
        if (!record) throw new Error("This form link has ended.");
        if (input.action === "link") {
          if (record.phase !== "live") throw new Error("This app is not published.");
          const link = await relay(record).link();
          return { ...result(), link };
        }
        if (record.phase !== "draining") await relay(record).end();
        problems.delete(record.deploymentId);
        return result();
      }

      const pending = reviews.get(caller);
      reviews.delete(caller);
      if (
        input.action === "publish" &&
        (!pending ||
          pending.digest !== input.digest ||
          pending.home !== workspace.attachmentId ||
          pending.session !== operation.session.generation ||
          pending.generation !== generation ||
          pending.expires < Date.now())
      )
        throw new Error("Review this app again before publishing.");
      const appRoot = input.action === "review" ? input.appRoot : pending!.appRoot;
      if (!isShareablePath(appRoot) || isSharedWithMePath(appRoot))
        throw new Error("Choose a form in your own Library.");
      const previous = items.find((item) => item.appRoot === appRoot);
      if (
        previous &&
        (!intakeMatchesCredentials(previous, credentials) || previous.phase === "draining")
      )
        throw new Error("Manage the existing link in Published apps.");
      const updatingLive = previous?.phase === "live";
      const deploymentId =
        previous?.deploymentId ??
        (input.action === "publish" ? pending!.deploymentId : randomUUID());
      if (deps.findWorkspace(deploymentId))
        throw new Error("Review this app again before publishing.");
      const { deferredWrites } = await session.run(() => deps.flushCapture(workspace));
      const prepared = await session.run(() =>
        deps.withAdapter(workspace, (adapter) =>
          prepareIntake(
            {
              workspaceId,
              appRoot,
              deploymentId,
              ...(updatingLive
                ? {
                    previousRemote: {
                      revision: previous.remote.revision,
                      revisionSha256: previous.remote.revisionSha256,
                    },
                  }
                : {}),
            },
            {
              adapter,
              signal,
              host,
              deferredWrites,
              compile: deps.compile,
              assertCurrent: session.assertCurrent,
            },
          ),
        ),
      );
      if (!prepared) throw new Error("Reopen this workspace to review the form.");
      const { projection, local, listName, fields, action, candidate, readId, deleteId } = prepared;
      if (host.transferStatus(local.datasetId) || host.transferInFlight(local.datasetId))
        throw new Error("Choose a list kept on this computer.");
      if (updatingLive && previous.local.datasetId !== local.datasetId)
        throw new Error(
          "A published link keeps its list. End the link and publish again to switch lists.",
        );
      const record: IntakeRecord = {
        deploymentId,
        appRoot,
        serverUrl: credentials.serverUrl,
        relayUrl,
        userId: credentials.userId,
        files: candidate.inputs.map((f) => f.path),
        listName,
        fields,
        action,
        local,
        remote: {
          revision: projection.revision.revision,
          revisionSha256: projection.revision.revisionSha256,
          readId,
          deleteId,
        },
        phase: "starting",
        digest: "",
      };
      record.digest = hash([record, candidate]);
      if (updatingLive) record.phase = "live";
      if (previous && !updatingLive && previous.digest !== record.digest)
        throw new Error(
          "This draft changed. End the previous link before publishing the new draft.",
        );
      if (input.action === "review") {
        reviews.set(caller, {
          home: workspace.attachmentId,
          generation,
          session: operation.session.generation,
          digest: record.digest,
          appRoot,
          deploymentId,
          expires: Date.now() + 600_000,
        });
        return { ...result(), review: { ...summary(record), digest: record.digest } };
      }
      if (record.digest !== input.digest)
        throw new Error("The form or list changed. Review it again.");
      if (updatingLive) {
        await relay(previous).update(record, prepared);
        problems.delete(deploymentId);
        return result();
      }
      if (!previous) host.intakes.save(record);
      await relay(previous ?? record).publish(prepared);
      problems.delete(deploymentId);
      return result();
    });
  };
}
