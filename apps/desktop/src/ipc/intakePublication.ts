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
import type { IntakeRecord } from "../workspaces/localIntakes";
import { prepareIntake } from "../workspaces/intakeProjection";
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
const matches = (record: IntakeRecord, credentials: CloudCredentials | null) =>
  credentials !== null &&
  credentials.userId === record.userId &&
  credentials.serverUrl === record.serverUrl &&
  credentials.relayUrl === record.relayUrl;
const pendingRow = z.object({
  id: z.string().min(1).max(256),
  version: z.number().int().positive(),
  values: z.record(z.string(), z.string().nullable()),
});

// One empty relay scope per publication. Never derive its address from the home or the local list.
function onRelay(
  deps: Dependencies,
  host: LocalDatasetHost,
  record: IntakeRecord,
  credentials: CloudCredentials,
  signal: AbortSignal,
  session: ReturnType<typeof credentialScopedOperation>,
  credentialGeneration: number,
) {
  if (!matches(record, credentials))
    throw new Error("Sign in to the account that published this app.");
  const { deploymentId, remote } = record;
  const base = "/sync/" + deploymentId;
  const request = (path: string, body?: unknown) =>
    session.run(() =>
      deps.relayJson(credentials, path, {
        signal,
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
  const listLinks = async () =>
    RelayShareLinkListResponse.parse(await request(base + "/shares/links"));
  const links = async () => {
    const page = await listLinks();
    const link = page.links.find(
      (row) => row.grantId === record.grant?.grantId && row.shareId === record.grant?.shareId,
    );
    if (!link) throw new Error("The server could not confirm this app link.");
    return link;
  };
  return {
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
      for (const file of prepared.files)
        await session.run(() =>
          deps.upload(credentials, deploymentId, file.sha256, file.bytes, signal),
        );
      const row = z
        .object({
          publicationId: z.string().regex(/^[a-f0-9]{64}$/),
          authorityRevision: z.number().int().positive(),
          active: z.literal(true),
          operatorTakedown: z.never().optional(),
          owner: z.object({
            workspaceId: z.literal(deploymentId),
            shareId: z.literal(grant.shareId),
            grantId: z.literal(grant.grantId),
            generation: z.literal(1),
          }),
          candidate: z.unknown(),
        })
        .parse(
          await request(base + "/app-publications", {
            ...record.grant,
            expectedGrantGeneration: 1,
            expectedCurrentPublicationId: null,
            candidate: prepared.candidate,
          }),
        );
      if (!isDeepStrictEqual(row.candidate, prepared.candidate))
        throw new Error("The server returned a different app. Review it again.");
      record.publicationId = row.publicationId;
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
    async link() {
      const link = await links();
      const page = OwnerAppPublicationResult.parse({
        ...z.looseObject({}).parse(await request(base + "/app-publications?appRoot=app")),
        kind: "listed",
      });
      if (
        !link.url ||
        link.status !== "active" ||
        link.damaged ||
        link.access !== "view" ||
        link.generation !== 1 ||
        link.selector.versionId !== null ||
        JSON.stringify(link.selector.paths) !== '["app"]' ||
        !record.publicationId ||
        page.kind !== "listed" ||
        !page.publications.some(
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
      return { url: link.url, publicationId: record.publicationId };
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
    async receive() {
      const scope = {
        datasetId: deploymentId,
        revision: remote.revision,
        revisionSha256: remote.revisionSha256,
      };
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
          return;
        }
        await host.intakes.deliver({
          deploymentId,
          rowId: row.id,
          values: row.values,
          signal,
          assertCurrent: session.assertCurrent,
        });
        await data.invoke({
          ...scope,
          operationId: remote.deleteId,
          input: { id: row.id, expectedVersion: row.version },
          idempotencyKey: hash([deploymentId, row.id, "ack"]),
        });
      }
    },
  };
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
        current.remote ||
        current.pausedRemote ||
        current.joinBootstrapPending
      )
        throw new Error("Open the original local workspace to manage this form.");
    }
    assertHome();
    if (input.action === "receive" && !(await deps.storeExists(workspace.rootPath)))
      return { items: [], account: null };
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
          serverUrl: r.serverUrl,
          accountMatches: matches(r, credentials),
          phase: r.phase,
          problem: matches(r, credentials)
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
      onRelay(deps, host, r, credentials, signal, session, generation);
    if (input.action === "receive") {
      for (const record of host.intakes.list()) {
        const id = record.deploymentId;
        if (!record.publicationId || !matches(record, credentials) || receiving.has(id)) continue;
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
    return withWorkspaceSyncTransition(workspaceId, async () => {
      session.assertCurrent();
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
      if (previous && (previous.phase !== "starting" || !matches(previous, credentials)))
        throw new Error("Manage the existing link in Published apps.");
      const deploymentId =
        previous?.deploymentId ??
        (input.action === "publish" ? pending!.deploymentId : randomUUID());
      if (deps.findWorkspace(deploymentId))
        throw new Error("Review this app again before publishing.");
      const { deferredWrites } = await session.run(() => deps.flushCapture(workspace));
      const prepared = await session.run(() =>
        deps.withAdapter(workspace, (adapter) =>
          prepareIntake(
            { workspaceId, appRoot, deploymentId },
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
      if (previous && previous.digest !== record.digest)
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
      if (!previous) host.intakes.save(record);
      await relay(previous ?? record).publish(prepared);
      return result();
    });
  };
}
