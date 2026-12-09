import { useCallback, useEffect, useRef, useState } from "react";
import { Download, FileText, LoaderCircle, Trash2, X } from "lucide-react";
import {
  DIRECT_ATTACHMENT_MAX_BYTES,
  DIRECT_ATTACHMENTS_MAX_PER_MESSAGE,
  directMimeForFilename,
  isDirectAttachmentMimeType,
  sanitizeDirectAttachmentFilename,
  type DirectAttachment,
} from "@dohc/security-contract/direct-messages";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import type { DirectStore, DirectViewer } from "./directConversations";

const MIME_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

/** Sanitizes a browser File name to satisfy the DM attachment filename contract. */
export function sanitizeDirectFilename(rawName: string, mimeType: string): string {
  const clean = sanitizeDirectAttachmentFilename(rawName);
  if (clean) return clean;
  const ext = MIME_EXT[mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? ""];
  return ext ? `image.${ext}` : "attachment";
}

export function formatDirectBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export const DIRECT_PREVIEW_CACHE_MAX_ENTRIES = 48;
export const DIRECT_PREVIEW_CACHE_MAX_BYTES = 64 * 1024 * 1024;

/** Bounded session-scoped LRU cache for CSP-safe raster data URLs, capped by entry count and total bytes. */
export function createDirectPreviewCache(
  maxEntries = DIRECT_PREVIEW_CACHE_MAX_ENTRIES,
  maxBytes = DIRECT_PREVIEW_CACHE_MAX_BYTES,
) {
  let session = -1;
  let totalBytes = 0;
  const entries = new Map<string, string>();

  const reset = (nextSession: number) => {
    session = nextSession;
    totalBytes = 0;
    entries.clear();
  };

  return {
    get(forSession: number, key: string): string | undefined {
      if (forSession < session) return undefined;
      if (session !== forSession) {
        reset(forSession);
        return undefined;
      }
      const value = entries.get(key);
      if (value === undefined) return undefined;
      entries.delete(key);
      entries.set(key, value);
      return value;
    },
    set(forSession: number, key: string, dataUrl: string): void {
      if (forSession < session) return;
      if (session !== forSession) reset(forSession);
      const bytes = dataUrl.length;
      if (bytes > maxBytes) return;
      const existing = entries.get(key);
      if (existing !== undefined) {
        totalBytes -= existing.length;
        entries.delete(key);
      }
      while (entries.size > 0 && (entries.size >= maxEntries || totalBytes + bytes > maxBytes)) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        const oldestVal = entries.get(oldestKey)!;
        entries.delete(oldestKey);
        totalBytes -= oldestVal.length;
      }
      if (entries.size < maxEntries && totalBytes + bytes <= maxBytes) {
        entries.set(key, dataUrl);
        totalBytes += bytes;
      }
    },
    stats: () => ({ size: entries.size, totalBytes }),
    clear: () => reset(-1),
  };
}

const previewCache = createDirectPreviewCache();

function uploadMimeType(fileType: string, filename: string): string {
  const rawMime = fileType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return isDirectAttachmentMimeType(rawMime) ? rawMime : directMimeForFilename(filename);
}

export interface DirectSendFinish {
  committed: boolean;
  retryable?: boolean;
  viewer: DirectViewer | null;
}

interface DirectRetryClaim {
  readonly token: symbol;
  readonly session: number;
  readonly viewer: DirectViewer;
  readonly ids: readonly string[];
  readonly isStaged: (attachmentId: string) => boolean;
}

const sendingCountsByStore = new WeakMap<DirectStore, Map<string, number>>();
const retryClaimsByStore = new WeakMap<DirectStore, Map<string, DirectRetryClaim>>();

function sendingCountsFor(store: DirectStore): Map<string, number> {
  let map = sendingCountsByStore.get(store);
  if (!map) {
    map = new Map();
    sendingCountsByStore.set(store, map);
  }
  return map;
}

function retryClaimsFor(store: DirectStore): Map<string, DirectRetryClaim> {
  let map = retryClaimsByStore.get(store);
  if (!map) {
    map = new Map();
    retryClaimsByStore.set(store, map);
  }
  return map;
}

function isAttachmentProtected(store: DirectStore, attachmentId: string): boolean {
  if ((sendingCountsFor(store).get(attachmentId) ?? 0) > 0) return true;
  const session = store.session();
  for (const claim of retryClaimsFor(store).values()) {
    if (claim.session === session && claim.ids.includes(attachmentId)) return true;
  }
  return false;
}

function deleteUnreferencedStaged(
  store: DirectStore,
  forSession: number,
  viewer: DirectViewer | null,
  ids: readonly string[],
  isStaged: (attachmentId: string) => boolean,
): void {
  if (!viewer || forSession !== store.session()) return;
  for (const attachmentId of new Set(ids)) {
    if (isStaged(attachmentId) || isAttachmentProtected(store, attachmentId)) continue;
    void bridge()
      .directDeleteStagedAttachment({
        viewerId: viewer.viewerId,
        scope: viewer.scope,
        attachmentId,
      })
      .catch(() => undefined);
  }
}

/** Shared serialized staging state for DM conversation and New message composers. */
export function useDirectStaging(input: {
  key: string;
  sendIdentity: string;
  viewer: DirectViewer | null;
  store: DirectStore;
  onError: (message: string, cause?: unknown) => void;
  onStartUpload?: () => void;
  onStaleRetry?: () => void;
}) {
  const [staged, setStaged] = useState<readonly DirectAttachment[]>([]);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [forKey, setForKey] = useState(input.key);
  const keyRef = useRef(input.key);
  const sendIdentityRef = useRef(input.sendIdentity);
  sendIdentityRef.current = input.sendIdentity;
  const generationRef = useRef(0);
  const mountedRef = useRef(true);
  const viewerRef = useRef(input.viewer);
  viewerRef.current = input.viewer;
  const stagedRef = useRef<readonly DirectAttachment[]>([]);
  const inFlightRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    keyRef.current = input.key;
    setForKey(input.key);
    const mineSession = input.store.session();
    return () => {
      generationRef.current += 1;
      const abandoned = stagedRef.current;
      stagedRef.current = [];
      inFlightRef.current = 0;
      setStaged([]);
      setUploadingCount(0);
      deleteUnreferencedStaged(
        input.store,
        mineSession,
        viewerRef.current,
        abandoned.map((entry) => entry.attachmentId),
        () => false,
      );
    };
  }, [input.key, input.store]);

  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const viewerId = input.viewer?.viewerId ?? null;
  const scope = input.viewer?.scope ?? null;
  const callbacks = useRef(input);
  callbacks.current = input;

  const uploadFiles = useCallback(
    async (files: readonly File[]) => {
      if (viewerId === null || scope === null || files.length === 0) return;
      const mineSession = input.store.session();
      const mineKey = keyRef.current;
      const mineGen = generationRef.current;
      const isCurrent = () =>
        mountedRef.current &&
        mineSession === input.store.session() &&
        mineKey === keyRef.current &&
        mineGen === generationRef.current;

      const available = Math.max(
        0,
        DIRECT_ATTACHMENTS_MAX_PER_MESSAGE - (stagedRef.current.length + inFlightRef.current),
      );
      if (files.length > available) {
        callbacks.current.onError(
          `You can attach up to ${DIRECT_ATTACHMENTS_MAX_PER_MESSAGE} files per message.`,
        );
      }
      const accepted = files.slice(0, available);
      if (accepted.length === 0) return;

      callbacks.current.onStartUpload?.();
      inFlightRef.current += accepted.length;
      setUploadingCount(inFlightRef.current);

      const batch = queueRef.current.then(async () => {
        for (const file of accepted) {
          try {
            if (!isCurrent()) continue;
            const filename = sanitizeDirectFilename(file.name, file.type);
            if (file.size === 0) {
              callbacks.current.onError(`"${filename}" is empty and cannot be attached.`);
              continue;
            }
            if (file.size > DIRECT_ATTACHMENT_MAX_BYTES) {
              callbacks.current.onError(
                `"${filename}" is ${formatDirectBytes(file.size)}, above the ${formatDirectBytes(DIRECT_ATTACHMENT_MAX_BYTES)} limit.`,
              );
              continue;
            }
            const bytes = new Uint8Array(await file.arrayBuffer());
            if (!isCurrent()) continue;
            if (bytes.byteLength === 0 || bytes.byteLength > DIRECT_ATTACHMENT_MAX_BYTES) {
              callbacks.current.onError(`"${filename}" could not be attached.`);
              continue;
            }
            const uploaded = await bridge().directUploadAttachment({
              viewerId,
              scope,
              filename,
              mimeType: uploadMimeType(file.type, filename),
              bytes,
            });
            if (!isCurrent()) {
              void bridge()
                .directDeleteStagedAttachment({
                  viewerId,
                  scope,
                  attachmentId: uploaded.attachmentId,
                })
                .catch(() => undefined);
              continue;
            }
            stagedRef.current = [...stagedRef.current, uploaded];
            setStaged(stagedRef.current);
          } catch (cause) {
            if (isCurrent()) {
              const filename = sanitizeDirectFilename(file.name, file.type);
              callbacks.current.onError(
                ipcErrorMessage(cause, `dohc could not upload "${filename}".`),
                cause,
              );
            }
          } finally {
            if (isCurrent()) {
              inFlightRef.current = Math.max(0, inFlightRef.current - 1);
              setUploadingCount(inFlightRef.current);
            }
          }
        }
      });
      queueRef.current = batch.catch(() => undefined);
      await batch;
    },
    [viewerId, scope, input.store],
  );

  const onAddFiles = useCallback(
    async (_link: (paths: readonly string[]) => number, files?: readonly File[]) => {
      if (!files) {
        fileInputRef.current?.click();
        return;
      }
      await uploadFiles(files);
    },
    [uploadFiles],
  );

  const remove = useCallback(
    (attachmentId: string) => {
      stagedRef.current = stagedRef.current.filter((entry) => entry.attachmentId !== attachmentId);
      setStaged(stagedRef.current);
      const identity = sendIdentityRef.current;
      const claims = retryClaimsFor(input.store);
      const claim = claims.get(identity);
      if (claim && claim.ids.includes(attachmentId)) {
        claims.delete(identity);
        callbacks.current.onStaleRetry?.();
        deleteUnreferencedStaged(
          input.store,
          claim.session,
          claim.viewer,
          claim.ids.filter((id) => id !== attachmentId),
          claim.isStaged,
        );
      }
      if (viewerId === null || scope === null) return;
      void bridge()
        .directDeleteStagedAttachment({ viewerId, scope, attachmentId })
        .catch(() => undefined);
    },
    [viewerId, scope, input.store],
  );

  /**
   * Claims staged attachment IDs for an in-flight send (and, on retryable failure, while
   * the Try again notice remains active) so composer switches or unmount do not delete them.
   * Supersedes any prior retry claim for `sendIdentity`, deleting unreferenced old IDs.
   */
  const beginSend = useCallback(
    (sendIdentity: string, ids: readonly string[]) => {
      const mineGen = generationRef.current;
      const mineSession = input.store.session();
      const uniqueIds = [...new Set(ids)];
      const counts = sendingCountsFor(input.store);
      for (const id of uniqueIds) counts.set(id, (counts.get(id) ?? 0) + 1);

      const claims = retryClaimsFor(input.store);
      const superseded = claims.get(sendIdentity);
      if (superseded) {
        claims.delete(sendIdentity);
        deleteUnreferencedStaged(
          input.store,
          superseded.session,
          superseded.viewer,
          superseded.ids,
          superseded.isStaged,
        );
      }

      const isStagedHere = (attachmentId: string) =>
        mountedRef.current &&
        mineGen === generationRef.current &&
        stagedRef.current.some((entry) => entry.attachmentId === attachmentId);

      const releaseSending = () => {
        for (const id of uniqueIds) {
          const next = (counts.get(id) ?? 0) - 1;
          if (next > 0) counts.set(id, next);
          else counts.delete(id);
        }
      };

      return (outcome: DirectSendFinish): { onDismiss?: () => void } => {
        if (uniqueIds.length === 0) return {};
        if (outcome.committed) {
          releaseSending();
          if (mountedRef.current && mineGen === generationRef.current) {
            const sent = new Set(uniqueIds);
            stagedRef.current = stagedRef.current.filter((entry) => !sent.has(entry.attachmentId));
            setStaged(stagedRef.current);
          }
          return {};
        }
        if (outcome.retryable && outcome.viewer && mineSession === input.store.session()) {
          const claim: DirectRetryClaim = {
            token: Symbol("direct-retry"),
            session: mineSession,
            viewer: outcome.viewer,
            ids: uniqueIds,
            isStaged: isStagedHere,
          };
          claims.set(sendIdentity, claim);
          releaseSending();
          return {
            onDismiss: () => {
              if (claims.get(sendIdentity)?.token !== claim.token) return;
              claims.delete(sendIdentity);
              deleteUnreferencedStaged(
                input.store,
                claim.session,
                claim.viewer,
                claim.ids,
                claim.isStaged,
              );
            },
          };
        }
        releaseSending();
        deleteUnreferencedStaged(input.store, mineSession, outcome.viewer, uniqueIds, isStagedHere);
        return {};
      };
    },
    [input.store],
  );

  const currentKey = forKey === input.key;
  return {
    staged: currentKey ? staged : [],
    stagedRef,
    uploading: currentKey && uploadingCount > 0,
    fileInputRef,
    uploadFiles,
    onAddFiles,
    remove,
    beginSend,
  };
}

/** Workspace-agnostic strip of staged DM attachments shown above the composer. */
export function DirectStagedAttachments(props: {
  testIdPrefix: string;
  attachments: readonly DirectAttachment[];
  uploading?: boolean;
  disabled?: boolean;
  onRemove: (attachmentId: string) => void;
}) {
  if (props.attachments.length === 0 && !props.uploading) return null;
  return (
    <div
      data-testid={`${props.testIdPrefix}-staged-attachments`}
      className="flex flex-wrap items-center gap-1.5 border-b border-line px-3 py-2"
    >
      {props.attachments.map((attachment) => (
        <span
          key={attachment.attachmentId}
          data-testid={`${props.testIdPrefix}-staged-attachment`}
          data-attachment-id={attachment.attachmentId}
          className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-line bg-panel-2 py-1 pl-2 pr-1 text-[12px] text-ink"
        >
          <FileText size={13} aria-hidden className="shrink-0 text-subtle" />
          <span className="max-w-44 truncate">{attachment.filename}</span>
          <span className="shrink-0 tabular-nums text-[11px] text-muted">
            {formatDirectBytes(attachment.byteLength)}
          </span>
          <button
            type="button"
            disabled={props.disabled}
            data-testid={`${props.testIdPrefix}-staged-remove`}
            aria-label={`Remove ${attachment.filename}`}
            title={`Remove ${attachment.filename}`}
            onClick={() => props.onRemove(attachment.attachmentId)}
            className="grid size-5 shrink-0 cursor-pointer place-items-center rounded text-subtle hover:bg-hover hover:text-ink disabled:opacity-40"
          >
            <X size={12} aria-hidden />
          </button>
        </span>
      ))}
      {props.uploading ? (
        <span
          role="status"
          data-testid={`${props.testIdPrefix}-uploading-attachments`}
          className="inline-flex items-center gap-1.5 text-[12px] text-muted"
        >
          <LoaderCircle size={12} aria-hidden className="animate-spin" />
          Uploading…
        </span>
      ) : null}
    </div>
  );
}

function DirectImagePreview(props: {
  viewer: DirectViewer;
  session: number;
  conversationId: string;
  attachment: DirectAttachment;
  offline: boolean;
  onDownload: () => void;
}) {
  const { viewerId, scope } = props.viewer;
  const key = `${props.conversationId}:${props.attachment.attachmentId}`;
  const [src, setSrc] = useState<string | null>(() => previewCache.get(props.session, key) ?? null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const existing = previewCache.get(props.session, key);
    if (existing) {
      setSrc(existing);
      setFailed(false);
      return;
    }
    if (props.offline) return;
    let active = true;
    bridge()
      .directDownloadAttachment({
        viewerId,
        scope,
        conversationId: props.conversationId,
        attachmentId: props.attachment.attachmentId,
        mode: "preview",
      })
      .then(
        (result) => {
          if (result.mode !== "preview") return;
          previewCache.set(props.session, key, result.dataUrl);
          if (active) setSrc(result.dataUrl);
        },
        () => {
          if (active) setFailed(true);
        },
      );
    return () => {
      active = false;
    };
  }, [
    viewerId,
    scope,
    props.session,
    props.conversationId,
    props.attachment.attachmentId,
    props.offline,
    key,
  ]);

  if (failed || (!src && props.offline)) return null;
  // Group chat's image frame. It holds the preview's place while it downloads, so the messages below do not move.
  const frame = "flex h-48 max-w-[320px] items-start";
  if (!src) return <div aria-hidden className={`${frame} w-[320px] rounded-md bg-panel-2`} />;
  return (
    <button
      type="button"
      data-testid="chats-dm-attachment-preview"
      aria-label={`Download ${props.attachment.filename}`}
      title={`Download ${props.attachment.filename}`}
      onClick={props.onDownload}
      className={`${frame} cursor-pointer text-left`}
    >
      <img
        src={src}
        alt={props.attachment.filename}
        className="max-h-full max-w-full rounded-md border border-line object-contain"
      />
    </button>
  );
}

/** Workspace-agnostic attachment chips and CSP-safe inline raster previews for one DM. */
export function DirectMessageAttachments(props: {
  viewer: DirectViewer;
  session: number;
  conversationId: string;
  attachments: readonly DirectAttachment[];
  canDelete: boolean;
  offline: boolean;
  onDownload: (attachment: DirectAttachment) => void;
  onDelete: (attachment: DirectAttachment) => Promise<void>;
}) {
  const [confirming, setConfirming] = useState<DirectAttachment | null>(null);
  const [deleting, setDeleting] = useState(false);

  return (
    <div data-testid="chats-dm-attachments" className="mt-1.5 flex flex-col gap-1.5">
      {props.attachments.map((attachment) => (
        <div
          key={attachment.attachmentId}
          data-testid="chats-dm-attachment"
          data-attachment-id={attachment.attachmentId}
          className="flex flex-col items-start gap-1"
        >
          {attachment.previewable ? (
            <DirectImagePreview
              viewer={props.viewer}
              session={props.session}
              conversationId={props.conversationId}
              attachment={attachment}
              offline={props.offline}
              onDownload={() => props.onDownload(attachment)}
            />
          ) : null}
          <div className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-line bg-panel-2 py-1 pl-2 pr-1 text-[12px] text-ink">
            <FileText size={13} aria-hidden className="shrink-0 text-subtle" />
            <span className="max-w-52 truncate">{attachment.filename}</span>
            <span className="shrink-0 tabular-nums text-[11px] text-muted">
              {formatDirectBytes(attachment.byteLength)}
            </span>
            <button
              type="button"
              disabled={props.offline}
              data-testid="chats-dm-attachment-download"
              aria-label={`Download ${attachment.filename}`}
              title={`Download ${attachment.filename}`}
              onClick={() => props.onDownload(attachment)}
              className="grid size-6 shrink-0 cursor-pointer place-items-center rounded text-muted hover:bg-hover hover:text-ink disabled:opacity-40"
            >
              <Download size={13} aria-hidden />
            </button>
            {props.canDelete && !props.offline ? (
              <button
                type="button"
                data-testid="chats-dm-attachment-delete"
                aria-label={`Delete ${attachment.filename}`}
                title={`Delete ${attachment.filename}`}
                onClick={() => setConfirming(attachment)}
                className="grid size-6 shrink-0 cursor-pointer place-items-center rounded text-muted hover:bg-hover hover:text-danger"
              >
                <Trash2 size={13} aria-hidden />
              </button>
            ) : null}
          </div>
        </div>
      ))}
      {confirming ? (
        <ConfirmDialog
          title="Delete attachment?"
          icon={Trash2}
          intent="danger"
          confirmLabel={deleting ? "Deleting…" : "Delete"}
          confirmDisabled={deleting}
          testId="chats-dm-attachment-delete-dialog"
          cancelTestId="chats-dm-attachment-delete-cancel"
          confirmTestId="chats-dm-attachment-delete-confirm"
          onCancel={() => {
            if (!deleting) setConfirming(null);
          }}
          onConfirm={() => {
            const target = confirming;
            setDeleting(true);
            void props.onDelete(target).finally(() => {
              setDeleting(false);
              setConfirming(null);
            });
          }}
        >
          {`Remove "${confirming.filename}" from this conversation for both people. This cannot be undone.`}
        </ConfirmDialog>
      ) : null}
    </div>
  );
}
