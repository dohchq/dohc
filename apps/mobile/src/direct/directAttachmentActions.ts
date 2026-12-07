import type { DirectAttachment } from "@dohc/security-contract/direct-messages";

export interface CachedAttachmentHandle {
  readonly uri: string;
  readonly file: { preview(options: { title: string; mimeType?: string }): Promise<unknown> };
  remove(): void;
}

/**
 * Writes an attachment to the sign-out-wiped binary cache and hands it off to the platform:
 * - iOS: opens the native share sheet and deletes the temp copy immediately in `finally`.
 * - Android: opens in an external app (`file.preview`, matching FileViewer) and retains cleanup
 *   for unmount so the receiving app can read the file after the intent returns.
 * - On any error: immediately deletes the cached file before rethrowing.
 */
export async function handoffDirectAttachment(input: {
  readonly platform: string;
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly writeCached: (name: string, bytes: Uint8Array) => Promise<CachedAttachmentHandle | null>;
  readonly shareIos: (options: { url: string; title: string }) => Promise<unknown>;
  readonly retainAndroidCleanup: (remove: () => void) => void;
}): Promise<void> {
  const cached = await input.writeCached(input.filename, input.bytes);
  if (!cached) throw new Error("The file cache was cleared.");
  if (input.platform === "ios") {
    try {
      await input.shareIos({ url: cached.uri, title: input.filename });
    } finally {
      cached.remove();
    }
    return;
  }
  try {
    try {
      await cached.file.preview({ title: input.filename });
    } catch {
      await cached.file.preview({ title: input.filename, mimeType: "application/octet-stream" });
    }
  } catch (error) {
    cached.remove();
    throw error;
  }
  input.retainAndroidCleanup(cached.remove);
}

/**
 * Runs a single mobile DM attachment upload while fencing against conversation switches,
 * sign-out, or unmount. If the upload completes after the view moved away, deletes the
 * orphaned staged attachment on the relay and never adds it to the new conversation.
 */
export async function stageMobileDirectAttachment(input: {
  readonly upload: () => Promise<DirectAttachment>;
  readonly deleteStaged: (attachmentId: string) => Promise<void>;
  readonly isCurrent: () => boolean;
  readonly onStaged: (attachment: DirectAttachment) => void;
  readonly onError: (error: unknown) => void;
}): Promise<boolean> {
  if (!input.isCurrent()) return false;
  try {
    const uploaded = await input.upload();
    if (!input.isCurrent()) {
      void input.deleteStaged(uploaded.attachmentId).catch(() => undefined);
      return false;
    }
    input.onStaged(uploaded);
    return true;
  } catch (error) {
    if (input.isCurrent()) input.onError(error);
    return false;
  }
}

export interface MobileDirectSendFinish {
  readonly committed: boolean;
  readonly definitiveFailure?: boolean;
  readonly deleteStaged?: (attachmentId: string) => Promise<void>;
}

/**
 * Tracks completed staged attachments and in-flight send ownership for a mobile DM composer.
 * Discarding on conversation/recipient switch or unmount deletes abandoned unsent uploads
 * without touching attachment IDs currently owned by an in-flight send.
 */
export function createMobileDirectStagingController() {
  let staged: readonly DirectAttachment[] = [];
  let gen = 0;
  const sendingIds = new Set<string>();

  return {
    list: (): readonly DirectAttachment[] => staged,
    generation: (): number => gen,
    add(uploaded: DirectAttachment): readonly DirectAttachment[] {
      staged = [...staged, uploaded];
      return staged;
    },
    remove(
      attachmentId: string,
      deleteStaged: ((attachmentId: string) => Promise<void>) | null,
    ): readonly DirectAttachment[] {
      staged = staged.filter((entry) => entry.attachmentId !== attachmentId);
      if (deleteStaged) void deleteStaged(attachmentId).catch(() => undefined);
      return staged;
    },
    beginSend(ids: readonly string[]) {
      const mineGen = gen;
      for (const id of ids) sendingIds.add(id);
      return (outcome: MobileDirectSendFinish): readonly DirectAttachment[] => {
        for (const id of ids) sendingIds.delete(id);
        if (ids.length === 0) return staged;
        if (outcome.committed) {
          if (mineGen === gen) {
            const sent = new Set(ids);
            staged = staged.filter((entry) => !sent.has(entry.attachmentId));
          }
          return staged;
        }
        if (outcome.definitiveFailure && mineGen !== gen && outcome.deleteStaged) {
          for (const id of ids) void outcome.deleteStaged(id).catch(() => undefined);
        }
        return staged;
      };
    },
    discardAbandoned(
      deleteStaged: ((attachmentId: string) => Promise<void>) | null,
    ): readonly DirectAttachment[] {
      gen += 1;
      const abandoned = staged;
      staged = [];
      if (deleteStaged) {
        for (const entry of abandoned) {
          if (sendingIds.has(entry.attachmentId)) continue;
          void deleteStaged(entry.attachmentId).catch(() => undefined);
        }
      }
      return staged;
    },
  };
}
