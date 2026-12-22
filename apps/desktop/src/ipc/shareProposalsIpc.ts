import { randomUUID } from "node:crypto";
import type { shareProposalOperations } from "./shareOperations";
import type { OperationHandlers } from "./operationTable";
import {
  ListShareProposalsResult,
  ReadShareProposalChangesResult,
  ReadShareProposalFileContentResult,
  SettleShareProposalResult,
  resolveSubmitShareChangesResult,
  PushShareDirectWritesResult,
  MAX_DIRECT_WRITE_ROWS,
  type DirectWriteRow,
  ListMyShareChangesResult,
  WithdrawShareChangesResult,
} from "./bridgeContract";
import {
  assertShareProposalGranter,
  requireShareViewMembership,
  requireShareViewProposalScope,
  sameShareViewProposalScope,
  shareProposalOpPath,
  type ShareViewProposalScope,
} from "../workspaces/shareProposals";
import { parseDatasetDefinition } from "@dohc/security-contract/dataset";
import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";
import { requireCredentials } from "../workspaces/credentialScopedOperation";
import { workspaceRemoteMatchesCredentials } from "../workspaces/chatRelayIdentity";
import { relayUrlsMatch } from "../workspaces/syncCode";
import { assertShareChangesJournalable } from "../workspaces/shareViewRecords";
import { relayFetchWithTimeout, RELAY_FETCH_TIMEOUT_MS } from "../workspaces/sharedChannels";
import { relayRequest } from "../workspaces/relayRequest";
import { parseAppPublicationDeclaration } from "../workspaces/ownerAppPublication";
import { WORKSPACE_TEXT_EDITOR_MAX_BYTES } from "../workspaces/workspaceTextLimits";
import {
  RelayConflictError,
  SharedFileReadOnlyError,
  ShareUnavailableError,
  type ShareProposal,
  type ShareProposalOp,
  type SyncRelayConnection,
} from "@dohc/workspace-contracts/relay";
import type { CloudCredentials } from "../workspaces/cloudCredentialStore";
import type { RegistryEntry } from "../workspaces/registryStore";
import type { ShareViewSelector } from "../workspaces/shareViewInfo";
import type {
  WorkspaceTextReadResult,
  withStaleSensitiveWorkspaceOperation,
} from "../workspaces/workspaceAssets";
import type { ShareViewFiles } from "../workspaces/shareViewFiles";
import { createShareDirectWriteQueue } from "../workspaces/shareDirectWriteQueue";
import { readError } from "./errorWords";
import { JOINED_BY_ANOTHER_ACCOUNT } from "./joinedAccountWords";
import type { createReceivedShareEngineAccess } from "../workspaces/receivedShareEngineAccess";
import type {
  listMyShareProposals,
  listShareProposals,
  readShareProposal,
  readShareProposalOp,
  sendShareProposal,
  settleShareProposal,
  withdrawShareProposal,
} from "../workspaces/shareProposalRelay";

const DIRECT_PUSH_PASSES = 4;
// How many new apps a review reads. Any past these are shown without what they ask for.
const PROPOSED_APPS_READ = 8;

// Engine refusals that trying again will not change: the grant, the request,
// or the relay's decision.
const LASTING_DIRECT_PUSH_CODES = new Set([
  "FORBIDDEN",
  "SHARE_READ_ONLY",
  "SHARE_OPERATION_REJECTED",
  "PAYLOAD_TOO_LARGE",
  "QUOTA_EXCEEDED",
  "INVALID_PARAMS",
  "RELAY_METHOD_NOT_ALLOWED",
  "RELAY_HTTPS_REQUIRED",
]);

function lastingDirectPushError(error: unknown): boolean {
  // The relay client turns these codes into classes that carry no code.
  if (error instanceof SharedFileReadOnlyError || error instanceof RelayConflictError) return true;
  const code =
    typeof error === "object" && error !== null && "wireCode" in error ? error.wireCode : undefined;
  return typeof code === "string" && LASTING_DIRECT_PUSH_CODES.has(code);
}

// What a share view's work needs, from a window's operation or main's own.
interface WorkspaceOperation {
  readonly workspace: RegistryEntry & { readonly attachmentId: symbol };
  assertCurrent(): void;
}

export function createShareProposalsIpc<Operation extends WorkspaceOperation>(dependencies: {
  /** Main's own operation on a workspace, whichever workspace its windows show. */
  withWorkspaceAuthority<Result>(
    workspaceId: string,
    work: (operation: WorkspaceOperation) => Promise<Result>,
  ): Promise<Result>;
  /**
   * Delivers every direct push's feedback, retaining answers until shown.
   */
  reportDirectWrites(workspaceId: string, result: PushShareDirectWritesResult): void;
  warmCredentialCache(): Promise<void>;
  currentCredentials(): CloudCredentials | null;
  currentCredentialGeneration(): number;
  normalizeServerUrl(url: string): string;
  isRecordValue(value: unknown): value is Record<string, unknown>;
  readOwnedWorkspaceTextFor(
    workspace: Operation["workspace"],
    path: string,
  ): Promise<WorkspaceTextReadResult>;
  activity: { queueCloudSync(workspaceId: string): void };
  listShareProposals: typeof listShareProposals;
  readShareProposal: typeof readShareProposal;
  readShareProposalOp: typeof readShareProposalOp;
  settleShareProposal: typeof settleShareProposal;
  listMyShareProposals: typeof listMyShareProposals;
  withdrawShareProposal: typeof withdrawShareProposal;
  sendShareProposal: typeof sendShareProposal;
  /** A Collection's name in the owner's own workspace, or null when none with this id is in use there. */
  collectionName(operation: Operation, datasetId: string): Promise<string | null>;
  withStaleSensitiveWorkspaceOperation: typeof withStaleSensitiveWorkspaceOperation;
  shareViewFiles: Pick<ShareViewFiles, "reconcile">;
  receivedShareEngine: Pick<ReturnType<typeof createReceivedShareEngineAccess>, "relayFor">;
  automationDefinitionsChanged?(workspaceId: string): void;
  /**
   * A joined workspace while another account than the one that joined is
   * signed in: the write gate's "other" writer. Asked after the credentials warm.
   */
  joinedByAnotherAccount(workspaceId: string): boolean;
  memberRoleOf(workspaceId: string): "admin" | "member" | undefined;
}) {
  type Handlers = OperationHandlers<typeof shareProposalOperations, unknown, Operation>;
  const {
    warmCredentialCache,
    currentCredentials,
    currentCredentialGeneration,
    normalizeServerUrl,
    isRecordValue,
    readOwnedWorkspaceTextFor,
    activity,
    listShareProposals,
    readShareProposal,
    readShareProposalOp,
    settleShareProposal,
    listMyShareProposals,
    withdrawShareProposal,
    withStaleSensitiveWorkspaceOperation,
    shareViewFiles,
    receivedShareEngine,
  } = dependencies;
  // ---- Share changes ----
  //
  // Two lanes, and a workspace is only ever in one of them. The GRANTER lane
  // reads and settles the changes a recipient sent for a workspace this
  // machine owns; the RECIPIENT lane sends, lists, and takes back this
  // machine's own changes from inside an edit-level share view. Each refuses
  // the other's workspace before it reaches the relay, so a renderer that
  // names the wrong workspace gets a refusal here rather than a generic 404
  // from a route it should never have addressed.
  //
  // Neither lane trusts a client-supplied share id. The renderer names a
  // workspace; the registry answers which share that workspace is, and at
  // what level.

  interface ShareProposalGranterScope {
    readonly workspaceId: string;
    readonly attachmentId: symbol;
    readonly rootPath: string;
    relay: SyncRelayConnection;
    credentialGeneration: number;
  }

  function sameShareProposalGranterScope(
    left: ShareProposalGranterScope,
    right: ShareProposalGranterScope,
  ): boolean {
    return (
      left.workspaceId === right.workspaceId &&
      left.attachmentId === right.attachmentId &&
      left.rootPath === right.rootPath &&
      left.relay.baseUrl === right.relay.baseUrl &&
      left.relay.token === right.relay.token &&
      left.credentialGeneration === right.credentialGeneration
    );
  }

  async function withShareProposalGranterOperation<Result>(
    operation: Operation,
    work: (scope: {
      resolve(): ShareProposalGranterScope;
      assert(scope: ShareProposalGranterScope): void;
      readText(path: string): ReturnType<typeof readOwnedWorkspaceTextFor>;
      queueCloudSync(): void;
    }) => Promise<Result>,
  ): Promise<Result> {
    await warmCredentialCache();
    operation.assertCurrent();
    const resolve = (): ShareProposalGranterScope => {
      operation.assertCurrent();
      const workspace = operation.workspace;
      assertShareProposalGranter(workspace.shareView);
      const remote = workspace.remote;
      if (!remote) throw new Error("Sync this workspace before sharing.");
      const credentials = requireCredentials(currentCredentials());
      if (!workspaceRemoteMatchesCredentials(remote, credentials)) {
        if (normalizeServerUrl(credentials.serverUrl) !== normalizeServerUrl(remote.serverUrl)) {
          throw new Error("Sign in to the server this workspace uses.");
        }
        throw new Error("Sign in to the account that synced this workspace.");
      }
      if (!credentials.relayUrl) {
        throw new Error(
          "Reconnect your server to refresh its connection settings, then try again.",
        );
      }
      return {
        workspaceId: workspace.workspaceId,
        attachmentId: workspace.attachmentId,
        rootPath: workspace.rootPath,
        relay: {
          baseUrl: normalizeServerUrl(credentials.relayUrl),
          token: credentials.token,
          fetch: relayFetchWithTimeout(RELAY_FETCH_TIMEOUT_MS),
        },
        credentialGeneration: currentCredentialGeneration(),
      };
    };
    return await work({
      resolve,
      assert(scope) {
        if (!sameShareProposalGranterScope(scope, resolve())) {
          throw new Error("Share changes stopped because this workspace's cloud binding changed.");
        }
      },
      readText: (path) => readOwnedWorkspaceTextFor(operation.workspace, path),
      queueCloudSync: () => {
        operation.assertCurrent();
        activity.queueCloudSync(operation.workspace.workspaceId);
      },
    });
  }

  // The RECIPIENT lane's scope. The pinned grant and the share id come from
  // `shareProposals.ts`, and the caller states which rule applies: sending
  // needs the edit level, while listing and withdrawing what was already sent
  // need only membership — a reverse path a downgrade removes is not one.
  //
  // What is left here is the session, which must be signed in and on the
  // share's ORIGIN relay. The refresh skips a session on another relay because
  // it runs on a cadence; this refuses, because a person pressed a button and
  // is owed an answer.
  interface ShareProposalRecipientScope {
    workspaceId: string;
    attachmentId: symbol;
    rootPath: string;
    shareId: string;
    grant: ShareViewSelector;
    reach: ShareViewProposalScope["reach"];
    relay: SyncRelayConnection;
    credentialGeneration: number;
  }

  function withShareProposalRecipientOperation<Result>(
    operation: Operation,
    resolveScope: (shareView: unknown) => ShareViewProposalScope,
    work: (scope: {
      resolve(): ShareProposalRecipientScope;
      assert(scope: ShareProposalRecipientScope): void;
    }) => Promise<Result>,
  ): Promise<Result> {
    return withRecipientScope((inner) => inner(operation), resolveScope, work);
  }

  function withRecipientScope<Result>(
    run: (work: (operation: WorkspaceOperation) => Promise<Result>) => Promise<Result>,
    resolveScope: (shareView: unknown) => ShareViewProposalScope,
    work: (scope: {
      resolve(): ShareProposalRecipientScope;
      assert(scope: ShareProposalRecipientScope): void;
    }) => Promise<Result>,
  ): Promise<Result> {
    const sameScope = (
      left: ShareProposalRecipientScope,
      right: ShareProposalRecipientScope,
    ): boolean =>
      left.workspaceId === right.workspaceId &&
      left.attachmentId === right.attachmentId &&
      left.rootPath === right.rootPath &&
      left.shareId === right.shareId &&
      sameShareViewProposalScope(left, right) &&
      left.relay.baseUrl === right.relay.baseUrl &&
      left.relay.token === right.relay.token &&
      left.credentialGeneration === right.credentialGeneration;
    return run(async (operation) => {
      await warmCredentialCache();
      operation.assertCurrent();
      const resolve = (): ShareProposalRecipientScope => {
        operation.assertCurrent();
        const workspace = operation.workspace;
        const proposalScope = resolveScope(workspace.shareView);
        const credentials = currentCredentials();
        if (!credentials?.relayUrl) {
          throw new Error("Sign in to your server first.");
        }
        const shareRelayUrl = isRecordValue(workspace.shareView)
          ? workspace.shareView.relayUrl
          : undefined;
        if (
          typeof shareRelayUrl === "string" &&
          !relayUrlsMatch(credentials.relayUrl, shareRelayUrl)
        ) {
          throw new Error("Sign in to the server this share came from.");
        }
        return {
          workspaceId: workspace.workspaceId,
          attachmentId: workspace.attachmentId,
          rootPath: workspace.rootPath,
          ...proposalScope,
          relay: {
            baseUrl: normalizeServerUrl(credentials.relayUrl),
            token: credentials.token,
            fetch: relayFetchWithTimeout(RELAY_FETCH_TIMEOUT_MS),
          },
          credentialGeneration: currentCredentialGeneration(),
        };
      };
      return await work({
        resolve,
        assert(scope) {
          if (!sameScope(scope, resolve())) {
            throw new Error("Share changes stopped because this shared view changed.");
          }
        },
      });
    });
  }

  // The after content of one proposed change. Owner-scoped: the blob was
  // uploaded into this workspace's storage, so the granter reads it back
  // through the blob route its own sync already uses.
  //
  // Tolerant, exactly as the current side is. A change this surface cannot
  // PREVIEW is still a change the granter has to answer, and failing the read
  // would take the Decline button with it — leaving the granter unable to say
  // no to something they cannot see.
  async function shareProposalIncomingText(
    relay: SyncRelayConnection,
    workspaceId: string,
    op: ShareProposalOp,
  ): Promise<string | null> {
    // A delete has no after side, and binary content is not something a text
    // diff can show. Both are "no incoming text", which the review states.
    if (op.operation === "delete" || !op.afterBlobSha256) return null;
    if (op.afterContentKind !== "text") return null;
    try {
      const response = await relayRequest({
        relay,
        path: `/sync/${encodeURIComponent(workspaceId)}/blobs/${encodeURIComponent(op.afterBlobSha256)}`,
        label: "Proposed change read",
      });
      const bytes = await response.arrayBuffer();
      // The bound the CONTRACT enforces on this very field, not a larger one
      // from somewhere else. `incomingText` is validated by
      // `WORKSPACE_EDITOR_TEXT`, so text over that bound would make the whole
      // response fail to parse — and one unreadable file would take every
      // other file in the review down with it. This is also the bound the
      // current side already answers with (`readWorkspaceText` truncates at
      // it and reads as no preview), so the two sides agree.
      if (bytes.byteLength > WORKSPACE_TEXT_EDITOR_MAX_BYTES) return null;
      return new TextDecoder().decode(bytes);
    } catch {
      return null;
    }
  }

  // The new apps in a proposal and the lists each asks for, so the granter
  // knows before accepting. The sender wrote app.publish.json, so a list is
  // looked up in the granter's own workspace and never named by what they
  // sent. Review reads it again before the app can open.
  async function proposedApps(
    relay: SyncRelayConnection,
    workspaceId: string,
    proposal: ShareProposal,
    named: {
      byId(datasetId: string): Promise<string | null>;
      readText(path: string): ReturnType<typeof readOwnedWorkspaceTextFor>;
    },
  ) {
    const ownText = (path: string) =>
      named.readText(path).then(
        (read) => (read.truncated ? null : read.text),
        () => null,
      );
    const byPath = async (datasetPath: string) => {
      const text = await ownText(datasetPath);
      if (text === null) return null;
      const { datasetId } = parseDatasetDefinition(JSON.parse(text), {
        descriptorPath: datasetPath,
      });
      return named.byId(datasetId);
    };
    // A file moved onto app.publish.json makes a new app too.
    const added = proposal.ops.flatMap((op) =>
      op.basedOnPath !== op.afterPath && op.operation === "write" && op.afterPath !== null
        ? [{ op, path: op.afterPath }]
        : [],
    );
    const manifests = added.filter(({ path }) =>
      pathCollisionKey(path).endsWith("/app.publish.json"),
    );
    return Promise.all(
      manifests.map(async ({ op, path }, index) => {
        const folder = path.slice(0, path.lastIndexOf("/"));
        try {
          if (index >= PROPOSED_APPS_READ) return { folder, lists: null };
          const text = await shareProposalIncomingText(relay, workspaceId, op);
          const declared = parseAppPublicationDeclaration(
            new TextEncoder().encode(text ?? ""),
            folder,
            { folder: added.map((file) => file.path) },
          );
          const references = [
            ...(declared.dataset ? [declared.dataset] : []),
            ...(declared.datasets ?? []).map((entry) => entry.reference),
          ];
          const collection = declared.collection?.collectionPath;
          const lists = await Promise.all([
            ...references.map((reference) =>
              reference.datasetPath === undefined
                ? named.byId(reference.datasetId)
                : byPath(reference.datasetPath),
            ),
            // Its path names it only once a Collection is found there.
            ...(collection === undefined
              ? []
              : [
                  ownText(`${collection}/collection.yaml`).then((found) =>
                    found === null ? null : collection,
                  ),
                ]),
          ]);
          const more =
            declared.external?.length || declared.agent || declared.signIn || declared.workSummary;
          return { folder, lists, ...(more ? { more: true as const } : {}) };
        } catch {
          return { folder, lists: null };
        }
      }),
    );
  }

  // The opened proposal's file rows, from ops that name a path. An op naming
  // none describes no file this surface can show, and is left out rather than
  // rendered as a blank row. Only the review builds these; the polled listing
  // carries counts.
  function shareProposalFileRows(
    proposal: ShareProposal,
  ): Array<{ op: ShareProposalOp; path: string }> {
    return proposal.ops.flatMap((op) => {
      const path = shareProposalOpPath(op);
      return path ? [{ op, path }] : [];
    });
  }

  const listShareProposalsHandler: Handlers["listShareProposals"] = async (
    _input,
    { operation },
  ) => {
    operation.assertCurrent();
    assertShareProposalGranter(operation.workspace.shareView);
    if (!operation.workspace.remote) return ListShareProposalsResult.parse({ proposals: [] });
    return withShareProposalGranterOperation(operation, async (operation) => {
      const scope = operation.resolve();
      const proposals = await listShareProposals({
        relay: scope.relay,
        workspaceId: scope.workspaceId,
      });
      operation.assert(scope);
      return ListShareProposalsResult.parse({
        proposals: proposals.map((proposal) => ({
          proposalId: proposal.proposalId,
          shareId: proposal.shareId,
          proposedByEmail: proposal.proposedByEmail,
          createdAtMs: proposal.createdAtMs,
          ops: proposal.ops,
        })),
      });
    });
  };

  const readShareProposalChangesHandler: Handlers["readShareProposalChanges"] = async (
    input,
    { operation: owner },
  ) => {
    return withShareProposalGranterOperation(owner, async (operation) => {
      const scope = operation.resolve();
      const proposal = await readShareProposal({
        relay: scope.relay,
        workspaceId: scope.workspaceId,
        proposalId: input.proposalId,
      });
      operation.assert(scope);
      const apps = await proposedApps(scope.relay, scope.workspaceId, proposal, {
        byId: (datasetId) => dependencies.collectionName(owner, datasetId),
        readText: operation.readText,
      });
      operation.assert(scope);
      return ReadShareProposalChangesResult.parse({
        proposedByEmail: proposal.proposedByEmail,
        ...(apps.length ? { apps } : {}),
        files: shareProposalFileRows(proposal).map(({ op, path }) => ({
          opIndex: op.opIndex,
          path,
          operation: op.operation,
          drifted: op.drifted,
          afterByteLength: op.afterByteLength,
          ...(op.basedOnPath === null ? { isNew: true } : {}),
        })),
      });
    });
  };

  const readShareProposalFileContentHandler: Handlers["readShareProposalFileContent"] = async (
    input,
    { operation },
  ) => {
    return withShareProposalGranterOperation(operation, async (operation) => {
      const scope = operation.resolve();
      const op = await readShareProposalOp({
        relay: scope.relay,
        workspaceId: scope.workspaceId,
        proposalId: input.proposalId,
        opIndex: input.opIndex,
      });
      operation.assert(scope);
      const currentText =
        op.currentPath === null
          ? null
          : await operation.readText(op.currentPath).then(
              (read) => (read.truncated ? null : read.text),
              () => null,
            );
      operation.assert(scope);
      const incomingText = await shareProposalIncomingText(scope.relay, scope.workspaceId, op);
      operation.assert(scope);
      return ReadShareProposalFileContentResult.parse({
        currentText,
        incomingText,
      });
    });
  };

  const settleShareProposalHandler: Handlers["settleShareProposal"] = async (
    input,
    { operation },
  ) => {
    return withShareProposalGranterOperation(operation, async (operation) => {
      if (input.opIndices !== undefined) {
        if (input.decision !== "accept") {
          throw new Error("Individual file selection is only available when accepting changes.");
        }
        if (new Set(input.opIndices).size !== input.opIndices.length) {
          throw new Error("Selected files must be distinct.");
        }
      }
      const scope = operation.resolve();
      const settled = await settleShareProposal({
        relay: scope.relay,
        workspaceId: scope.workspaceId,
        proposalId: input.proposalId,
        decision: input.decision,
        ...(input.opIndices !== undefined ? { opIndices: input.opIndices } : {}),
      });
      operation.assert(scope);
      const partialAccepted =
        input.decision === "accept" && input.opIndices !== undefined && settled.state === "open";
      if (!partialAccepted && settled.state !== "accepted" && settled.state !== "declined") {
        throw new Error("Those changes are no longer open. Refresh, then try again.");
      }
      if (settled.state === "accepted" || partialAccepted) operation.queueCloudSync();
      return SettleShareProposalResult.parse({
        state: settled.state,
        ...(settled.remainingOps !== undefined ? { remainingOps: settled.remainingOps } : {}),
      });
    });
  };

  // The relay refuses an account its grant doesn't name; this gives the band's words first.
  const refuseAnotherAccount = (workspaceId: string) => {
    if (dependencies.joinedByAnotherAccount(workspaceId))
      throw new Error(JOINED_BY_ANOTHER_ACCOUNT);
  };
  const submitShareChangesHandler: Handlers["submitShareChanges"] = async (
    _input,
    { operation },
  ) => {
    // Sending needs the edit level.
    return withShareProposalRecipientOperation(
      operation,
      requireShareViewProposalScope,
      async (operation) => {
        const beforeReconcile = operation.resolve();
        refuseAnotherAccount(beforeReconcile.workspaceId);
        const reconciled = await withStaleSensitiveWorkspaceOperation(
          beforeReconcile.rootPath,
          (lease) =>
            shareViewFiles.reconcile(
              lease,
              {
                kind: "standalone",
                workspaceId: beforeReconcile.workspaceId,
              },
              "settle",
            ),
        );
        operation.assert(beforeReconcile);
        const scope = operation.resolve();
        if (reconciled.kind !== "settle") {
          throw new Error("Shared file settlement returned an invalid result.");
        }
        assertShareChangesJournalable(reconciled.unjournalablePaths);
        // The engine owns the submit: it reads this replica's own journal, so it
        // has to be the process holding the store.
        const result = await resolveSubmitShareChangesResult(
          reconciled.capturedPaths + reconciled.repairedPaths,
          () =>
            receivedShareEngine
              .relayFor({
                engineWorkspaceId: scope.workspaceId,
                rootPath: scope.rootPath,
                attachmentId: scope.attachmentId,
                relay: scope.relay,
              })
              .submitShareProposal({
                shareId: scope.shareId,
                grantedSelector: scope.grant,
                reach: scope.reach,
                // Each submit mints a fresh key. It makes the relay's idempotency
                // hold for a retry inside one submit (blobs, then the POST), not for
                // a second press: a second press sends whatever is pending then,
                // which is a second set of changes and a second proposal.
                submitId: randomUUID(),
              }),
        );
        operation.assert(scope);
        return result;
      },
    );
  };

  // Writes the share view's changes to a Collection's own files straight into
  // the owner's workspace (ADR 0013), as main's own operation, so a push goes
  // after the window leaves the view. Saves are already in the share view's
  // journal, so nothing is captured first. After the owner ends the share or
  // stops the person, the relay answers that the share is unavailable.
  //
  // While another account is signed in to a joined workspace, nothing goes:
  // that session cannot send the joined account's changes, and the band
  // already says why nothing syncs. The changes wait in the journal, and the
  // window pushes them once the joined account is back.
  function pushDirectWrites(workspaceId: string): Promise<PushShareDirectWritesResult> {
    return withRecipientScope(
      (inner) =>
        dependencies.withWorkspaceAuthority(workspaceId, async (operation) => {
          await warmCredentialCache();
          operation.assertCurrent();
          return dependencies.joinedByAnotherAccount(workspaceId)
            ? PushShareDirectWritesResult.parse({ status: "pushed", writes: [] })
            : inner(operation);
        }),
      requireShareViewProposalScope,
      async (operation) => {
        const scope = operation.resolve();
        const relay = receivedShareEngine.relayFor({
          engineWorkspaceId: scope.workspaceId,
          rootPath: scope.rootPath,
          attachmentId: scope.attachmentId,
          relay: scope.relay,
        });
        const writes: DirectWriteRow[] = [];
        try {
          // A push reads a bounded window; a few passes drain a backlog. An
          // answer carries a bounded number of rows, so rows past it go to
          // the windows as answers of their own.
          for (let pass = 0; pass < DIRECT_PUSH_PASSES; pass += 1) {
            const result = await relay.pushDirectWrites({
              shareId: scope.shareId,
              grantedSelector: scope.grant,
              reach: scope.reach,
              admin: dependencies.memberRoleOf(workspaceId) === "admin",
            });
            operation.assert(scope);
            for (const write of result.writes) {
              if (writes.length === MAX_DIRECT_WRITE_ROWS) {
                directWrites.report(
                  workspaceId,
                  PushShareDirectWritesResult.parse({ status: "pushed", writes }),
                );
                writes.length = 0;
              }
              writes.push(
                write.result === "stale"
                  ? {
                      result: "stale",
                      paths: write.paths,
                      stalePath: write.stalePath,
                      recoveredDraftPath: write.recoveredDraftPath,
                    }
                  : write,
              );
            }
            if (!result.morePending) break;
          }
        } catch (error) {
          if (error instanceof ShareUnavailableError && writes.length === 0) {
            return PushShareDirectWritesResult.parse({ status: "unavailable" });
          }
          // A push that stops keeps its plan, so the Notice can say what waits.
          const waiting = await relay
            .directWritesWaiting({ shareId: scope.shareId })
            .catch(() => null);
          return PushShareDirectWritesResult.parse({
            status: "failed",
            writes,
            // The cause in a person's words, or none: an engine refusal's
            // own message, such as "workspace operation failed", is not.
            errorMessage: readError(error).words ?? "",
            lasting: error instanceof ShareUnavailableError || lastingDirectPushError(error),
            pagesWaiting:
              waiting && waiting.pages > 0 && waiting.collectionWrites === 0 && !waiting.morePending
                ? waiting.pages
                : null,
          });
        }
        return PushShareDirectWritesResult.parse({ status: "pushed", writes });
      },
    );
  }

  const directWrites = createShareDirectWriteQueue({
    push: pushDirectWrites,
    report: dependencies.reportDirectWrites,
    settled: dependencies.automationDefinitionsChanged,
  });

  // A view pushes when it opens, so changes a closed view left go then. The
  // push runs in main's queue for the view.
  const pushShareDirectWritesHandler: Handlers["pushShareDirectWrites"] = async (
    _input,
    { operation },
  ) => {
    requireShareViewProposalScope(operation.workspace.shareView);
    const workspaceId = operation.workspace.workspaceId;
    await directWrites.pushNow(workspaceId);
    operation.assertCurrent();
  };

  const listMyShareChangesHandler: Handlers["listMyShareChanges"] = async (
    _input,
    { operation },
  ) => {
    // SEEING what was already sent needs membership only: a downgrade must
    // not hide the changes it can no longer add to.
    return withShareProposalRecipientOperation(
      operation,
      requireShareViewMembership,
      async (operation) => {
        const scope = operation.resolve();
        refuseAnotherAccount(scope.workspaceId);
        const proposals = await listMyShareProposals({
          relay: scope.relay,
          shareId: scope.shareId,
        });
        operation.assert(scope);
        return ListMyShareChangesResult.parse({
          proposals: proposals.map((proposal) => ({
            proposalId: proposal.proposalId,
            state: proposal.state,
            createdAtMs: proposal.createdAtMs,
            files: proposal.ops,
            accepted: proposal.acceptedOps,
          })),
        });
      },
    );
  };

  const withdrawShareChangesHandler: Handlers["withdrawShareChanges"] = async (
    input,
    { operation },
  ) => {
    // Taking back needs membership only, for the same reason.
    return withShareProposalRecipientOperation(
      operation,
      requireShareViewMembership,
      async (operation) => {
        const scope = operation.resolve();
        refuseAnotherAccount(scope.workspaceId);
        const settled = await withdrawShareProposal({
          relay: scope.relay,
          shareId: scope.shareId,
          proposalId: input.proposalId,
        });
        operation.assert(scope);
        if (settled.state !== "withdrawn") {
          // The granter settled it first. Saying "withdrawn" here would tell the
          // recipient their changes are back when the granter already has them.
          throw new Error("Those changes were already answered. Refresh to see the result.");
        }
        return WithdrawShareChangesResult.parse({ state: settled.state });
      },
    );
  };

  // A Personal app offered to the canvas's owner. Its files never enter this
  // copy, so they go to the relay as they are, on the same grant and sign-in
  // that Send changes uses.
  const proposeFiles = (
    operation: WorkspaceOperation,
    input: Pick<Parameters<typeof sendShareProposal>[0], "submitId" | "files">,
  ): ReturnType<typeof sendShareProposal> =>
    withRecipientScope(
      (inner) => inner(operation),
      requireShareViewProposalScope,
      async (operation) => {
        const scope = operation.resolve();
        refuseAnotherAccount(scope.workspaceId);
        const sent = await dependencies.sendShareProposal({
          relay: scope.relay,
          shareId: scope.shareId,
          ...input,
          nowMs: Date.now(),
          assertCurrent: () => operation.assert(scope),
        });
        operation.assert(scope);
        return sent;
      },
    );

  return {
    proposeFiles,
    handlers: {
      listShareProposals: listShareProposalsHandler,
      readShareProposalChanges: readShareProposalChangesHandler,
      readShareProposalFileContent: readShareProposalFileContentHandler,
      settleShareProposal: settleShareProposalHandler,
      submitShareChanges: submitShareChangesHandler,
      pushShareDirectWrites: pushShareDirectWritesHandler,
      listMyShareChanges: listMyShareChangesHandler,
      withdrawShareChanges: withdrawShareChangesHandler,
    },
    shareViewEdited: directWrites.edited,
    pushNow: directWrites.pushNow,
    recordCreated: (workspaceId: string) => {
      void directWrites.pushNow(workspaceId);
    },
  };
}
