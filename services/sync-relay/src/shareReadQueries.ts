import {
  createReceivedIdentity,
  tokenizeReceivedPayload,
  type ReceivedRecipient,
} from "./receivedIdentity";
import { sharedCollectionOf, visibleSharePath } from "@dohc/security-contract/share-selector";
import { createAccountlessPathProjection } from "./accountlessPathProjection";
import { createHash, createHmac } from "node:crypto";
import { asRecord } from "@dohc/workspace-core";
import { readAuthorized } from "./shareAuthorization";
import {
  CANVAS_MOVE_ORIGIN_PREFIX,
  COLLECTION_CREATE_ORIGIN_PREFIX,
  COLLECTION_FILE_ORIGIN_PREFIX,
} from "./relayLogInputs";

// These origins end in another person's grant or app, which a recipient gets only as a hash.
const PRIVATE_ORIGIN_PREFIXES = [
  CANVAS_MOVE_ORIGIN_PREFIX,
  COLLECTION_CREATE_ORIGIN_PREFIX,
  COLLECTION_FILE_ORIGIN_PREFIX,
];
import {
  boundaryMove,
  filterOpForShare,
  groupChannelIsOrdinary,
  hasValidShareMomentShape,
  fileSideOf,
  isGroupSelector,
  leavesOutCanvasLists,
  outsideSharePaths,
  parseShareOpPayloadWithReferencedPaths,
  pathLevel,
  pathVisibleThroughShare,
  targetVersionId,
  type AnyShareSelector,
  type ChatShareChannelKind,
  type ChatShareThreadResolver,
  type ShareOpDecision,
  type ShareSelector,
  type ThreadFileBinding,
} from "./shareFilter";
import {
  SHARED_BLOB_CANDIDATE_LIMIT,
  type SyncRelayLogRow,
  type SyncRelayStorage,
} from "./storage";
import { type BlobSource, matchesSource, projectLayouts, readSharedLayout } from "./sharedLayout";
import { LINK_REVISION_SCAN_LIMIT } from "./storage/limits";
import { MAX_LOG_PAGE_SIZE } from "./wireLimits";
import { sharedMomentAuthors } from "./sharedMomentAuthors";

// One share log response may scan this many raw log rows for admitted ops.
export const MAX_RAW_ROWS_PER_SHARE_PAGE = 10_000;
// Freshness reads inspect at most 20 pages, or 10,000 rows at the default page size.
export const LINK_FRESHNESS_PAGE_BUDGET = 20;
// Each entry is about 200 bytes: a hash, a log position and an answer.
export const MAX_REMEMBERED_FRESHNESS = 4_096;
const ACCOUNTLESS_FILE_REPLAY_OP_KINDS = new Set([
  "workspace.init",
  "moment.append",
  "version.create",
]);
const FILE_FRESHNESS_OP_KINDS = new Set(["moment.append", "version.create"]);

type LinkFreshness =
  | { lastSettledAtMs: number; lastSettledKnown: true }
  | { lastSettledAtMs: null; lastSettledKnown: boolean };

export function createShareReadQueries(
  storage: Pick<
    SyncRelayStorage,
    | "canvasListFolders"
    | "findChannelCreateKind"
    | "findThreadCreateChannelWireId"
    | "findThreadCreateFileBinding"
    | "objectCurrentPath"
    | "objectIdAtPath"
    | "threadsBeforeFile"
    | "messageDeleted"
    | "largeFiles"
    | "fetchLogPage"
    | "hasRefusedSettlement"
    | "fetchLogPageDescending"
    | "listObjectMomentLogRowsByBlob"
    | "listVersionCreateLogRowsByBlob"
    | "getBlob"
    | "indexSharedLayouts"
    | "sharedLayoutHash"
    | "movedLayout"
    | "sharedLayoutSources"
    | "currentObjectBlobByteLength"
    | "laterObjectMomentPaths"
    | "listLinkRevisionLogRows"
    | "currentObjectFile"
    | "refusedChange"
    | "isCurrentFileState"
    | "listCurrentFileLogRowsByBlob"
    | "indexReceivedWorkTargets"
    | "readShareTx"
  >,
  linkFreshnessPageSize: number,
  linkKey?: string | Uint8Array,
) {
  // The thread→channel resolver the chat share filter scopes by. Backed
  // by the shared workspace's own log (earliest chat.thread.create wins), so a
  // member-pushed forgery can never re-bind an existing thread. Memoized per
  // resolver (= per request): the filter asks about the same threadId across
  // thread-scoped rows on the hot read path, and the underlying lookup is a log
  // scan. Safe because a resolver never outlives its request and the log it
  // reads is append-only with earliest-binding-wins semantics.
  const chatResolverFor = (workspaceId: string): ChatShareThreadResolver => {
    const threadCache = new Map<string, string | null | undefined>();
    const kindCache = new Map<string, ChatShareChannelKind | null | undefined>();
    const bindingCache = new Map<string, ThreadFileBinding | null | undefined>();
    const pathCache = new Map<string, string | null | undefined>();
    const objectAtPathCache = new Map<string, string | undefined>();
    return {
      channelKind: (channelWireId) => {
        if (kindCache.has(channelWireId)) return kindCache.get(channelWireId);
        const kind = storage.findChannelCreateKind(workspaceId, channelWireId);
        kindCache.set(channelWireId, kind);
        return kind;
      },
      threadChannelWireId: (threadId) => {
        if (threadCache.has(threadId)) return threadCache.get(threadId);
        const bound = storage.findThreadCreateChannelWireId(workspaceId, threadId);
        threadCache.set(threadId, bound);
        return bound;
      },
      // Memoized for the same reason: the file-chat filter asks
      // about the same threadId and the same objectId across every
      // thread-scoped row of a page.
      threadFileBinding: (threadId) => {
        if (bindingCache.has(threadId)) return bindingCache.get(threadId);
        const bound = storage.findThreadCreateFileBinding(workspaceId, threadId);
        bindingCache.set(threadId, bound);
        return bound;
      },
      objectCurrentPath: (objectId) => {
        if (pathCache.has(objectId)) return pathCache.get(objectId);
        const path = storage.objectCurrentPath(workspaceId, objectId);
        pathCache.set(objectId, path);
        return path;
      },
      objectIdAtPath: (path) => {
        if (objectAtPathCache.has(path)) return objectAtPathCache.get(path);
        const objectId = storage.objectIdAtPath(workspaceId, path);
        objectAtPathCache.set(path, objectId);
        return objectId;
      },
      messageDeleted: (threadId, messageId) =>
        storage.messageDeleted(workspaceId, threadId, messageId),
    };
  };

  // A rename with one end outside the share, as the half its reader sees: a
  // delete of the old path or a write at the new one. Null leaves the filter's
  // refusal standing.
  const visibleHalfOfMove = (
    selector: AnyShareSelector,
    row: Pick<SyncRelayLogRow, "workspaceId" | "relaySeq" | "opKind" | "payloadJson">,
    chatResolver: ChatShareThreadResolver,
    audience: "authenticated" | "accountless",
    half?: "chat" | "files",
  ): ShareOpDecision | null => {
    if (row.opKind !== "moment.append" || half === "chat") return null;
    if (isGroupSelector(selector) && !groupChannelIsOrdinary(selector, chatResolver)) return null;
    const files = fileSideOf(selector);
    // The filter itself settles a move across a member's reach.
    if (!files || ("reach" in files && files.reach)) return null;
    // Most refused rows are plain edits outside the share. Don't parse those again.
    if (!row.payloadJson.includes('"rename"')) return null;
    const parsed = parseShareOpPayloadWithReferencedPaths(row.payloadJson);
    const record = parsed && asRecord(parsed.payload);
    if (!parsed || !record || record.operation !== "rename") return null;
    const ends = [record.payloadBeforePath, record.payloadAfterPath];
    if (ends.every((path) => typeof path !== "string" || outsideSharePaths(files, path)))
      return null;
    // It also settles a move that names an included list, by where the file is now.
    const lists = "collections" in files ? files.collections?.paths : undefined;
    if (lists && parsed.referencedPaths.some((path) => sharedCollectionOf(lists, path) !== null))
      return null;
    if (!hasValidShareMomentShape(record)) return null;
    // The reader never held what lies outside the share. A path the share
    // leaves out lies outside it.
    const moved = boundaryMove(
      files,
      record,
      (path) => visibleSharePath(files, path) !== null,
      chatResolver,
    );
    if (!moved?.decision.allowed) return null;
    if (audience === "accountless") return moved.decision;
    // An arrival is served only while it is the current file. Whatever
    // replaces it is served on its own.
    if (!moved.departs)
      return isCurrentState(row.workspaceId, files, row, record.payloadAfterPath)
        ? moved.decision
        : null;
    // Only the name goes: the reader may never have been served what the file
    // held. A link's page needs that digest to take the file away.
    (moved.decision.payload as Record<string, unknown>).payloadBeforeBlobSha256 = null;
    return moved.decision;
  };

  // What a share's reader gets of a log row. The log and the blob door both ask
  // this, so a reader is never told of a file they can't download, and a change
  // the server refused changes nothing for them.
  const readDecision = (
    selector: AnyShareSelector,
    row: Pick<SyncRelayLogRow, "workspaceId" | "relaySeq" | "opKind" | "payloadJson">,
    chatResolver: ChatShareThreadResolver,
    audience: "authenticated" | "accountless",
    half?: "chat" | "files",
  ): ShareOpDecision => {
    const decision = filterOpForShare(selector, row.opKind, row.payloadJson, chatResolver, half);
    const seen = decision.allowed
      ? decision
      : (visibleHalfOfMove(selector, row, chatResolver, audience, half) ?? decision);
    return seen.allowed && storage.refusedChange(row.relaySeq) ? { allowed: false } : seen;
  };

  // Below Edit a recipient reads current files only. A moment or fork
  // snapshot is current while the file it produced is still that file's
  // state (docs/engineering/security-boundaries.md).
  const isCurrentState = (
    workspaceId: string,
    selector: ShareSelector,
    row: Pick<SyncRelayLogRow, "relaySeq">,
    path: unknown,
  ) =>
    typeof path === "string" &&
    storage.isCurrentFileState({
      workspaceId,
      versionId: targetVersionId(selector),
      path,
      relaySeq: row.relaySeq,
    });

  // History needs Edit on the file. A reader's level can differ by folder, so
  // it is judged at each path, never once for the reader.
  const editAt = (selector: ShareSelector, path: unknown) =>
    typeof path === "string" && pathLevel(selector, path) === "edit";
  const momentAtEdit = (selector: ShareSelector, served: Record<string, unknown>) => {
    const paths = [served.path, served.payloadBeforePath, served.payloadAfterPath].filter(
      (path) => path != null,
    );
    return served.path != null && paths.every((path) => editAt(selector, path));
  };
  // One level everywhere: a named path share or a link.
  const levelEverywhere = (selector: ShareSelector) =>
    "access" in selector && !selector.levelAt ? selector.access : null;

  // Rewrites a served file op the recipient may not read as history, or drops it.
  // A replaced write is dropped. A replaced rename becomes a delete of its old
  // path, so a recipient that already holds that path loses it. A delete is
  // served without content: the engine records the deleted content as its
  // after-hash. No such op keeps a before-hash.
  const currentFilesOp = (
    workspaceId: string,
    selector: ShareSelector,
    row: Pick<SyncRelayLogRow, "relaySeq" | "opKind" | "payloadJson">,
    served: Record<string, unknown>,
  ): Record<string, unknown> | null => {
    if (row.opKind === "version.create") {
      const snapshots = Array.isArray(served.forkSnapshots) ? served.forkSnapshots : [];
      served.forkSnapshots = snapshots.filter(
        (snapshot: Record<string, unknown>) =>
          editAt(selector, snapshot.path) ||
          isCurrentState(workspaceId, selector, row, snapshot.path),
      );
      return served;
    }
    if (row.opKind !== "moment.append" || momentAtEdit(selector, served)) return served;
    served.payloadBeforeBlobSha256 = null;
    if (served.operation === "delete") {
      delete served.payloadAfterBlobSha256;
      delete served.payloadAfterContentKind;
      return served;
    }
    if (isCurrentState(workspaceId, selector, row, served.payloadAfterPath ?? served.path))
      return served;
    return served.operation === "rename" ? removedBefore(served) : null;
  };

  // The delete of the path an op started from, without content. `before` is the
  // digest of the file there, for a recipient that may know it.
  const removedBefore = (served: Record<string, unknown>, before: unknown = null) =>
    typeof served.payloadBeforePath !== "string"
      ? null
      : {
          operation: "delete",
          versionId: served.versionId,
          metadata: served.metadata,
          payloadBeforeBlobSha256: before,
          path: served.payloadBeforePath,
          payloadBeforePath: served.payloadBeforePath,
          ...(served.objectId !== undefined ? { objectId: served.objectId } : {}),
        };

  // A share carries no file kept in parts. An op that leaves one becomes a delete
  // of the path it started from, so a recipient never keeps an outdated copy there.
  // One that starts from such a file becomes a new file, for they had none there.
  const withoutLargeFiles = (
    workspaceId: string,
    row: Pick<SyncRelayLogRow, "opKind">,
    served: Record<string, unknown>,
  ): Record<string, unknown> | null => {
    const isLarge = (sha256: unknown) =>
      typeof sha256 === "string" && storage.largeFiles.holds(workspaceId, sha256);
    if (row.opKind === "version.create") {
      if (Array.isArray(served.forkSnapshots)) {
        served.forkSnapshots = served.forkSnapshots.filter(
          (snapshot: Record<string, unknown>) => !isLarge(snapshot.blobSha256),
        );
      }
      return served;
    }
    if (row.opKind !== "moment.append") return served;
    const { payloadBeforeBlobSha256: before, payloadBeforePath: _, ...created } = served;
    const fromLarge = isLarge(before);
    // The engine records the deleted content as a delete's after-hash.
    if (isLarge(served.payloadAfterBlobSha256) || (fromLarge && served.operation === "delete"))
      return removedBefore(served, fromLarge ? null : before);
    return fromLarge ? { ...created, operation: "write", payloadBeforeBlobSha256: null } : served;
  };

  const filteredLogPage = (
    workspaceId: string,
    shareId: string,
    authorize: () => AnyShareSelector,
    since: number,
    limit: number,
    audience: "authenticated" | "accountless",
    half?: "chat" | "files",
    recipient?: ReceivedRecipient,
    currentOnly = false,
    epochLogFloor = 0,
    maxRawRows = MAX_RAW_ROWS_PER_SHARE_PAGE,
    owner = false,
  ): {
    ops: Array<Record<string, unknown>>;
    nextCursor: number;
    hasMore: boolean;
  } => {
    const observed = new Map<
      string,
      Parameters<SyncRelayStorage["indexReceivedWorkTargets"]>[0][number]
    >();
    const layouts = projectLayouts(storage, workspaceId, owner);
    const page = readAuthorized(storage, authorize, (selector) => {
      const identity = createReceivedIdentity(
        linkKey,
        (recipient, workspaceId, objectId, objectToken) => {
          const sourceHandle = identity.source(recipient, workspaceId);
          if (sourceHandle)
            observed.set(objectToken, {
              recipient,
              workspaceId,
              objectId,
              objectToken,
              sourceHandle,
            });
        },
      );
      const chatResolver = chatResolverFor(workspaceId);
      const fileSelector = fileSideOf(selector);
      const accountlessProjection =
        audience === "accountless" && fileSelector
          ? createAccountlessPathProjection(fileSelector)
          : null;
      const currentFiles = new Map<string, ReturnType<typeof storage.currentObjectFile>>();
      // A named recipient and a personal agent read history only where they
      // have Edit. A link keeps its own revision rule.
      const currentFilesSelector =
        fileSelector &&
        levelEverywhere(fileSelector) !== "edit" &&
        (audience === "authenticated" || (!currentOnly && "reach" in fileSelector))
          ? fileSelector
          : null;
      return scanFilteredLog(
        storage,
        {
          workspaceId,
          since,
          limit,
          maxRawRows,
        },
        (logged) => {
          const row = storage.largeFiles.asApplied(logged);
          // A departed publication names a path its document no longer holds.
          if (row.settlementAdmission?.status === "refused" || row.relayAdmission !== undefined)
            return null;
          if (audience === "accountless" && !ACCOUNTLESS_FILE_REPLAY_OP_KINDS.has(row.opKind)) {
            return null;
          }
          const decision = readDecision(selector, row, chatResolver, audience, half);
          if (!decision.allowed) return null;
          let payload: unknown = decision.payload;
          // Before a replaced write is dropped: a recipient may still hold the
          // smaller file that this one replaced.
          if (!currentOnly && !owner && storage.largeFiles.present) {
            payload = withoutLargeFiles(workspaceId, row, payload as Record<string, unknown>);
            if (payload === null) return null;
          }
          if (currentFilesSelector) {
            payload = currentFilesOp(
              workspaceId,
              currentFilesSelector,
              row,
              payload as Record<string, unknown>,
            );
            if (payload === null) return null;
          }
          // Classify the original path before a link shortens its roots. The
          // current feed below uses the latest file, not this row's revision.
          if (!currentOnly && !owner) {
            const served = payload as Record<string, unknown>;
            if (row.opKind === "moment.append" && !layouts.moment(served, row.relaySeq))
              return null;
            if (row.opKind === "version.create") layouts.snapshots(served, row.relaySeq);
          }
          if (accountlessProjection) {
            payload = accountlessProjection.projectPayload(payload);
            if (payload === null) return null;
          }
          const authenticatedMoment =
            audience === "authenticated" && row.opKind === "moment.append";
          const original =
            recipient || authenticatedMoment
              ? (JSON.parse(row.payloadJson) as Record<string, unknown>)
              : undefined;
          if (recipient && original)
            tokenizeReceivedPayload({
              identity,
              recipient,
              workspaceId,
              selector,
              chat: chatResolver,
              opKind: row.opKind,
              original: decision.ofAnother ? {} : original,
              served: payload as Record<string, unknown>,
              ...(accountlessProjection ? { projectPath: accountlessProjection.projectPath } : {}),
            });
          if (currentOnly) {
            if (!fileSelector || !accountlessProjection || !recipient) return null;
            const reset = { relaySeq: row.relaySeq, opKind: "files.reset", payload: {} };
            if (row.opKind === "version.create") return reset;
            if (row.opKind !== "moment.append") return null;
            const objectId = original?.objectId;
            const receivedObject = identity.object(recipient, workspaceId, objectId);
            if (typeof objectId !== "string" || !receivedObject) return reset;
            const versionId = targetVersionId(fileSelector);
            if (!currentFiles.has(objectId)) {
              currentFiles.set(
                objectId,
                storage.currentObjectFile({ workspaceId, versionId, objectId, epochLogFloor }),
              );
            }
            const current = currentFiles.get(objectId)!;
            if (current === "reset") return reset;
            const projected =
              current === null ||
              visibleSharePath(fileSelector, current.path) === null ||
              (!owner && storage.largeFiles.holds(workspaceId, current.blobSha256))
                ? null
                : accountlessProjection.projectPath(current.path);
            const sha =
              current && projected !== null
                ? layouts.project(current.path, current.blobSha256, versionId)
                : null;
            return {
              relaySeq: row.relaySeq,
              opKind: "file.current",
              payload: {
                objectId: receivedObject,
                file:
                  current && projected !== null && sha
                    ? {
                        objectId: receivedObject,
                        path: projected,
                        blobSha256: sha,
                        contentKind: current.contentKind,
                      }
                    : null,
              },
            };
          }
          // A computer can send comments before their file, and a copy that read on in between
          // was given none of them. A thread this reader doesn't get isn't mentioned.
          if (recipient && authenticatedMoment && original) {
            const served = payload as Record<string, unknown>;
            const first =
              served.operation !== "delete" &&
              storage
                .threadsBeforeFile(workspaceId, String(original.objectId))
                .find(
                  (thread) => readDecision(selector, thread, chatResolver, audience, half).allowed,
                );
            if (first) served.commentsFrom = first.relaySeq - 1;
          }
          if (authenticatedMoment && original) {
            (payload as Record<string, unknown>).authors = sharedMomentAuthors(
              row.admittedAuthorSnapshot,
            );
            const unavailable = asRecord(original.attributionUnavailable);
            if (unavailable) {
              if (
                typeof unavailable.settlementId === "string" &&
                unavailable.settlementId.length > 0 &&
                unavailable.settlementId.length <= 512 &&
                typeof unavailable.reason === "string" &&
                unavailable.reason.length > 0 &&
                unavailable.reason.length <= 4096 &&
                typeof original.momentId === "string" &&
                storage.hasRefusedSettlement({
                  workspaceId,
                  originId: row.originId,
                  originSeq: row.originSeq,
                  momentId: original.momentId,
                  settlementId: unavailable.settlementId,
                  reason: unavailable.reason,
                })
              ) {
                (payload as Record<string, unknown>).metadata = {
                  origin: "sync",
                  summary: "Attribution unavailable",
                };
              }
            }
          }
          const privatePrefix = PRIVATE_ORIGIN_PREFIXES.find((prefix) =>
            row.originId.startsWith(prefix),
          );
          return {
            relaySeq: row.relaySeq,
            ...(audience === "authenticated"
              ? {
                  originId:
                    privatePrefix !== undefined
                      ? `${privatePrefix}${createHmac("sha256", shareId).update(row.originId).digest("hex")}`
                      : row.originId,
                }
              : {}),
            originSeq: row.originSeq,
            opKind: row.opKind,
            payload,
            recordedAtMs: row.recordedAtMs,
            ...(decision.reachMove ? { reachMove: decision.reachMove } : {}),
          };
        },
      );
    });
    layouts.save();
    if (observed.size) storage.indexReceivedWorkTargets([...observed.values()]);
    return { ops: page.items, nextCursor: page.nextCursor, hasMore: page.hasMore };
  };

  // What each selector's log held up to `checkedTo`, least recently read first.
  // Only committed rows may enter: a write that rolls back gives its relay
  // sequences to other rows. Its callers are GET routes, outside any write.
  const freshnessChecked = new Map<string, { checkedTo: number; freshness: LinkFreshness }>();

  const newestFilteredOpFreshness = (
    workspaceId: string,
    selector: ShareSelector,
    epochLogFloor: number,
    owner: boolean,
  ): LinkFreshness => {
    const key = freshnessKey(workspaceId, selector, epochLogFloor, owner);
    const checked = key === null ? undefined : freshnessChecked.get(key);
    const afterRelaySeq = checked?.checkedTo ?? epochLogFloor;
    let checkedTo = afterRelaySeq;
    const scan = (): LinkFreshness => {
      let beforeRelaySeq: number | null = null;
      const chatResolver = chatResolverFor(workspaceId);
      for (let pagesRead = 0; pagesRead < LINK_FRESHNESS_PAGE_BUDGET; pagesRead += 1) {
        const rows = storage.fetchLogPageDescending({
          workspaceId,
          afterRelaySeq,
          beforeRelaySeq,
          limit: linkFreshnessPageSize,
        });
        if (pagesRead === 0 && rows.length > 0) checkedTo = rows[0]!.relaySeq;
        for (const logged of rows) {
          if (
            logged.settlementAdmission?.status === "refused" ||
            logged.relayAdmission !== undefined
          )
            continue;
          if (!FILE_FRESHNESS_OP_KINDS.has(logged.opKind)) continue;
          const row = storage.largeFiles.asApplied(logged);
          const decision = readDecision(selector, row, chatResolver, "accountless");
          if (!decision.allowed) continue;
          // Only the owner sees files stored in parts. A link still sees
          // the removal of a smaller file replaced by a large one.
          const payload = decision.payload as Record<string, unknown>;
          const visible =
            !owner && storage.largeFiles.present
              ? withoutLargeFiles(workspaceId, row, payload)
              : payload;
          if (!visible) continue;
          // A draft can send a starting copy long after a visible edit.
          // An empty snapshot list changes no files for this reader.
          if (
            row.opKind === "version.create" &&
            Array.isArray(visible.forkSnapshots) &&
            visible.forkSnapshots.length === 0
          )
            continue;
          return { lastSettledAtMs: row.recordedAtMs, lastSettledKnown: true };
        }
        // Every newer row is checked, so the earlier answer stands.
        if (rows.length < linkFreshnessPageSize) {
          return checked?.freshness ?? { lastSettledAtMs: null, lastSettledKnown: true };
        }
        beforeRelaySeq = rows[rows.length - 1]!.relaySeq;
      }
      return { lastSettledAtMs: null, lastSettledKnown: false };
    };
    const freshness = scan();
    if (key !== null) {
      freshnessChecked.delete(key);
      freshnessChecked.set(key, { checkedTo, freshness });
      if (freshnessChecked.size > MAX_REMEMBERED_FRESHNESS) {
        freshnessChecked.delete(freshnessChecked.keys().next().value!);
      }
    }
    return freshness;
  };

  // Everything that decides whether a selector admits a file op already in the
  // log, or null when that can change for reasons it can't name: a
  // whole-workspace reach follows where each file is now.
  const freshnessKey = (
    workspaceId: string,
    selector: ShareSelector,
    epochLogFloor: number,
    owner: boolean,
  ): string | null => {
    const leavesOutLists = leavesOutCanvasLists(selector);
    // Which records a shared list holds follows where each file is now.
    if ("collections" in selector && selector.collections) return null;
    if (("reach" in selector && selector.reach) || (selector.levelAt && !leavesOutLists)) {
      return null;
    }
    const lists = leavesOutLists ? storage.canvasListFolders(workspaceId).sort() : null;
    return createHash("sha256")
      .update(JSON.stringify([workspaceId, epochLogFloor, selector, lists, owner]))
      .digest("base64");
  };

  // A named recipient's blob: the after-content of an op the log would serve.
  // Every readable level reads a current file, so the search starts from the
  // current files: a cap on historical candidates could hide a current file
  // whose bytes many newer objects once held, and the recipient's pull would
  // stop at it. An earlier version needs Edit where the op wrote it.
  const authorizedBlob = (
    workspaceId: string,
    selector: AnyShareSelector,
    sha256: string,
    source: BlobSource,
  ): Uint8Array | null => {
    if (
      isGroupSelector(selector) &&
      !groupChannelIsOrdinary(selector, chatResolverFor(workspaceId))
    ) {
      return null;
    }
    const fileSelector = fileSideOf(selector);
    // A smaller upload can leave the same bytes here whole.
    if (!fileSelector || storage.largeFiles.holds(workspaceId, sha256)) return null;
    selector = fileSelector;
    const versionId = targetVersionId(selector);
    const chatResolver = chatResolverFor(workspaceId);
    const level = levelEverywhere(selector);
    if (level !== "edit") {
      // Page past rows the share filter refuses, so they cannot hide an admitted file.
      const produced = ({ path, row: logged }: { path: string; row: SyncRelayLogRow }) => {
        if (!matchesSource(storage, workspaceId, versionId, sha256, path, source, logged.relaySeq))
          return false;
        const row = storage.largeFiles.asApplied(logged);
        const decision = readDecision(selector, row, chatResolver, "authenticated");
        if (!decision.allowed || !decision.blobSha256s.includes(sha256)) return false;
        const served = decision.payload as Record<string, unknown>;
        if (row.opKind === "version.create")
          return (Array.isArray(served.forkSnapshots) ? served.forkSnapshots : []).some(
            (snapshot: Record<string, unknown>) =>
              snapshot.path === path && snapshot.blobSha256 === sha256,
          );
        return (served.payloadAfterPath ?? served.path) === path;
      };
      for (let afterPath: string | undefined; ;) {
        const page = storage.listCurrentFileLogRowsByBlob({
          workspaceId,
          versionId,
          selectorPaths: selector.paths,
          sha256,
          ...(afterPath === undefined ? {} : { afterPath }),
        });
        if (page.some(produced)) return storage.getBlob(workspaceId, sha256);
        if (page.length < SHARED_BLOB_CANDIDATE_LIMIT) break;
        afterPath = page.at(-1)!.path;
      }
      if (level !== null) return null;
    }
    const reaches = (logged: SyncRelayLogRow) => {
      const row = storage.largeFiles.asApplied(logged, true);
      const decision = readDecision(selector, row, chatResolver, "authenticated");
      if (!decision.allowed || !decision.blobSha256s.includes(sha256)) return false;
      const served = decision.payload as Record<string, unknown>;
      return row.opKind === "version.create"
        ? (Array.isArray(served.forkSnapshots) ? served.forkSnapshots : []).some(
            (snapshot: Record<string, unknown>) =>
              snapshot.blobSha256 === sha256 &&
              matchesSource(
                storage,
                workspaceId,
                versionId,
                sha256,
                snapshot.path,
                source,
                row.relaySeq,
              ) &&
              (level === "edit" || editAt(selector, snapshot.path)),
          )
        : matchesSource(
            storage,
            workspaceId,
            versionId,
            sha256,
            served.payloadAfterPath,
            source,
            row.relaySeq,
          ) &&
            (level === "edit" || momentAtEdit(selector, served));
    };
    const moments = {
      workspaceId,
      versionId,
      sha256,
      semantics: "historical-log" as const,
      ...(selector.paths.length > 0 ? { selectorPaths: selector.paths } : {}),
      // A shared list's own folder is one of these, so it needs the search to look there.
      ...(!("collections" in selector && selector.collections) && leavesOutCanvasLists(selector)
        ? { outsideCanvasLists: true as const }
        : {}),
      source,
    };
    const momentReachable = () => {
      // The log refuses some rows by where a file is now: a record that left a
      // shared list, or a move into the share that was replaced. Page past
      // them, so they can't hide an earlier version the log still serves.
      for (let everyMomentBefore = Number.MAX_SAFE_INTEGER; ;) {
        const page = storage.listObjectMomentLogRowsByBlob({ ...moments, everyMomentBefore });
        if (page.some(reaches)) return true;
        if (page.length < SHARED_BLOB_CANDIDATE_LIMIT) return false;
        everyMomentBefore = page.at(-1)!.relaySeq;
      }
    };
    const reachable =
      momentReachable() ||
      storage.listVersionCreateLogRowsByBlob({ workspaceId, versionId, sha256 }).some(reaches);
    return reachable ? storage.getBlob(workspaceId, sha256) : null;
  };

  const namedShareBlob = (workspaceId: string, selector: AnyShareSelector, sha256: string) => {
    const ordinary = authorizedBlob(workspaceId, selector, sha256, "ordinary");
    if (ordinary) return ordinary;
    const files = fileSideOf(selector);
    if (!files) return null;
    for (const source of storage.sharedLayoutSources(
      workspaceId,
      sha256,
      targetVersionId(files),
      levelEverywhere(files) === null || levelEverywhere(files) === "edit",
    )) {
      const original = authorizedBlob(workspaceId, selector, source.sha256, "layout");
      if (original) return readSharedLayout(original, sha256);
    }
    return null;
  };

  // A share link reads an earlier revision only of a file still in the share
  // (docs/engineering/security-boundaries.md). The revision must be the after-content of a log row above
  // the epoch floor that this link's filter admits, and that row's object must
  // be the current file at a selected path now. The hash alone grants nothing.
  // Storage returns only rows whose object is still in the share, so deleted
  // or moved-out objects cannot fill the candidate cap.
  const linkRevisionByteLength = (
    workspaceId: string,
    selector: ShareSelector,
    sha256: string,
    epochLogFloor: number,
    source: BlobSource,
  ): number | null => {
    if ("reach" in selector && selector.reach)
      return authorizedBlob(workspaceId, selector, sha256, source)?.byteLength ?? null;
    const versionId = targetVersionId(selector);
    const candidates = [
      ...storage.listLinkRevisionLogRows({
        workspaceId,
        versionId,
        selectorPaths: selector.paths,
        sha256,
        epochLogFloor,
        source,
        ...(leavesOutCanvasLists(selector) ? { outsideCanvasLists: true as const } : {}),
      }),
      ...storage.listVersionCreateLogRowsByBlob({
        workspaceId,
        versionId,
        sha256,
        aboveRelaySeq: epochLogFloor,
      }),
    ];
    const chatResolver = chatResolverFor(workspaceId);
    for (const logged of candidates) {
      const row = storage.largeFiles.asApplied(logged, true);
      const decision = filterOpForShare(selector, row.opKind, row.payloadJson, chatResolver);
      if (!decision.allowed || !decision.blobSha256s.includes(sha256)) continue;
      for (const objectId of revisionObjectIds(
        storage,
        workspaceId,
        selector,
        row,
        sha256,
        source,
      )) {
        // The object must have stayed where this share admits it since the
        // revision: a delete, or any path the filter refuses, withdraws it.
        const laterPaths = storage.laterObjectMomentPaths({
          workspaceId,
          versionId,
          objectId,
          afterRelaySeq: row.relaySeq,
          limit: LINK_REVISION_SCAN_LIMIT + 1,
        });
        if (
          laterPaths.length > LINK_REVISION_SCAN_LIMIT ||
          laterPaths.some((path) => path === null || !pathVisibleThroughShare(selector, path))
        ) {
          continue;
        }
        const byteLength = storage.currentObjectBlobByteLength({
          workspaceId,
          versionId,
          selectorPaths: selector.paths,
          objectId,
          sha256,
          epochLogFloor,
        });
        if (byteLength !== null) return byteLength;
      }
    }
    return null;
  };

  return {
    chatResolverFor,
    filteredLogPage,
    newestFilteredOpFreshness: (
      workspaceId: string,
      authorize: () => ShareSelector,
      epochLogFloor: number,
      owner = false,
    ) =>
      readAuthorized(storage, authorize, (selector) =>
        newestFilteredOpFreshness(workspaceId, selector, epochLogFloor, owner),
      ),
    namedShareBlob: (workspaceId: string, authorize: () => AnyShareSelector, sha256: string) =>
      readAuthorized(storage, authorize, (selector) =>
        namedShareBlob(workspaceId, selector, sha256),
      ),
    linkRevisionByteLength: (
      workspaceId: string,
      authorize: () => ShareSelector,
      sha256: string,
      epochLogFloor: number,
      source: BlobSource,
    ) =>
      readAuthorized(storage, authorize, (selector) =>
        linkRevisionByteLength(workspaceId, selector, sha256, epochLogFloor, source),
      ),
  };
}

/**
 * Serves the rows `admit` maps, reading at most `maxRawRows` raw log rows.
 * The cursor passes every row read, served or not, so a run of rows the
 * reader may not see never stalls it.
 */
export function scanFilteredLog<T>(
  storage: Pick<SyncRelayStorage, "fetchLogPage">,
  input: { workspaceId: string; since: number; limit: number; maxRawRows: number },
  admit: (row: SyncRelayLogRow) => T | null,
): { items: T[]; nextCursor: number; hasMore: boolean } {
  const items: T[] = [];
  let nextCursor = input.since;
  let consumed = 0;
  for (;;) {
    const page = storage.fetchLogPage({
      workspaceId: input.workspaceId,
      sinceRelaySeq: nextCursor,
      limit: Math.min(MAX_LOG_PAGE_SIZE, input.maxRawRows - consumed),
    });
    for (const [index, row] of page.rows.entries()) {
      consumed += 1;
      nextCursor = row.relaySeq;
      const item = admit(row);
      if (item === null) continue;
      items.push(item);
      if (items.length === input.limit) {
        return { items, nextCursor, hasMore: index < page.rows.length - 1 || page.hasMore };
      }
    }
    if (!page.hasMore || consumed >= input.maxRawRows) {
      return { items, nextCursor, hasMore: page.hasMore };
    }
  }
}

// The objects whose after-content in an admitted row is `sha256`: the moment's
// object, or each selected fork-snapshot file with that content.
function revisionObjectIds(
  storage: Pick<SyncRelayStorage, "movedLayout">,
  workspaceId: string,
  selector: ShareSelector,
  row: Pick<SyncRelayLogRow, "opKind" | "payloadJson" | "relaySeq">,
  sha256: string,
  source: BlobSource,
): string[] {
  const versionId = targetVersionId(selector);
  const record = asRecord(JSON.parse(row.payloadJson));
  if (!record) return [];
  const objectId = (value: unknown): value is string =>
    typeof value === "string" && value.length > 0;

  if (row.opKind === "moment.append")
    return matchesSource(
      storage,
      workspaceId,
      versionId,
      sha256,
      record.payloadAfterPath,
      source,
      row.relaySeq,
    ) && objectId(record.objectId)
      ? [record.objectId]
      : [];
  if (row.opKind !== "version.create" || !Array.isArray(record.forkSnapshots)) return [];
  return record.forkSnapshots.flatMap((raw: unknown) => {
    const snapshot = asRecord(raw);
    if (!snapshot) return [];
    return snapshot.blobSha256 === sha256 &&
      matchesSource(storage, workspaceId, versionId, sha256, snapshot.path, source, row.relaySeq) &&
      objectId(snapshot.objectId) &&
      typeof snapshot.path === "string" &&
      visibleSharePath(selector, snapshot.path) === snapshot.path
      ? [snapshot.objectId]
      : [];
  });
}
