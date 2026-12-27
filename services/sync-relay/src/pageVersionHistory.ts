import { LIVE_MARKDOWN_MAX_BYTES } from "@dohc/live-session-contract/limits";
import { isCaptureRecoveryOrigin } from "@dohc/workspace-contracts/engine";
import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";

const HISTORY_PAGE = 100;
/** A page saves after each pause in typing, so one sitting can leave a hundred rows. */
const MAX_MOMENTS_READ = 1_000;
export const MAX_PAGE_VERSIONS = 200;

export interface PageVersion {
  /**
   * The change that replaced this text, so restoring puts back what the page held before it. Typing
   * the page never showed is named by its own record instead, and restoring puts back that text.
   */
  readonly momentId: string;
  readonly savedAtMs: number;
}

export interface PageHistory {
  readonly scanLimited: boolean;
  readonly blobSha256: string;
  /** The newest thing recorded about the page, whatever it is. */
  readonly head: { readonly momentId: string; readonly momentOrder: number };
  /** The changes the page is the same since: its head, and any with only a live session's own record of that text after. */
  readonly unchangedSince: ReadonlySet<string>;
  readonly versions: readonly (PageVersion & { readonly blobSha256: string })[];
}

/**
 * The earlier texts of the page now at `path`, newest first, or null when that object isn't a
 * page there now. Always read from the newest change, never from a place a caller names, and only
 * back to the last time the page was created, deleted, renamed or moved: before that it may have
 * been somewhere the person can't open.
 */
export async function readPageHistory(
  files: Pick<VersionedLiveAdapter, "listMoments" | "readTextFile">,
  input: {
    readonly workspaceId: string;
    readonly path: string;
    readonly objectId: string;
    readonly signal: AbortSignal;
  },
): Promise<PageHistory | null> {
  const { workspaceId, path, objectId, signal } = input;
  const file = await files.readTextFile({
    workspaceId,
    versionId: "main",
    path,
    maxBytes: LIVE_MARKDOWN_MAX_BYTES,
  });
  if (
    file?.objectId !== objectId ||
    file.contentKind !== "text" ||
    file.text === null ||
    file.byteLength > LIVE_MARKDOWN_MAX_BYTES
  )
    return null;
  const versions: (PageVersion & { blobSha256: string })[] = [];
  let head: PageHistory["head"] | undefined;
  let newer: string | null = file.blobSha256;
  let found: { momentId: string; blobSha256: string } | undefined;
  let beforeMomentOrder: number | undefined;
  const unchangedSince = new Set<string>();
  let unchanged = true;
  const history = (scanLimited = false) =>
    head ? { blobSha256: file.blobSha256, head, unchangedSince, versions, scanLimited } : null;
  for (let read = 0; read < MAX_MOMENTS_READ; read += HISTORY_PAGE) {
    signal.throwIfAborted();
    const page = await files.listMoments({
      workspaceId,
      versionId: "main",
      objectId,
      limit: HISTORY_PAGE,
      metadataOnly: true,
      ...(beforeMomentOrder === undefined ? {} : { beforeMomentOrder }),
    });
    for (const moment of page.moments) {
      head ??= { momentId: moment.momentId, momentOrder: moment.momentOrder };
      const samePath =
        moment.path === path && (moment.beforePath == null || moment.beforePath === path);
      if (unchanged) unchangedSince.add(moment.momentId);
      // Opening a page live records the text it already has. An edit that lost a conflict records other text.
      unchanged &&=
        moment.syncRecordOnly === true &&
        moment.operation === "write" &&
        samePath &&
        moment.beforeBlobSha256 === file.blobSha256 &&
        moment.afterBlobSha256 === file.blobSha256;
      if (isCaptureRecoveryOrigin(moment.metadataOrigin)) continue;
      if (moment.syncRecordOnly) {
        // Offline typing that met a newer change is kept as it was typed. A live session's own
        // records repeat the text beside them.
        const { afterBlobSha256: sha256, afterByteLength: bytes } = moment;
        if (
          moment.operation === "write" &&
          samePath &&
          moment.afterContentKind === "text" &&
          sha256 !== null &&
          sha256 !== newer &&
          sha256 !== file.blobSha256 &&
          sha256 !== versions.at(-1)?.blobSha256 &&
          bytes !== null &&
          bytes <= LIVE_MARKDOWN_MAX_BYTES
        ) {
          versions.push({
            momentId: moment.momentId,
            blobSha256: sha256,
            savedAtMs: moment.recordedAtMs,
          });
          if (versions.length === MAX_PAGE_VERSIONS) return history();
        }
        continue;
      }
      // The change before the one that replaced a text is the one that saved it.
      if (found) {
        versions.push({ ...found, savedAtMs: moment.recordedAtMs });
        found = undefined;
        if (versions.length === MAX_PAGE_VERSIONS) return history();
      }
      if (moment.operation !== "write" || !moment.beforePresent || !samePath) return history();
      const { beforeBlobSha256: sha256, beforeByteLength: bytes } = moment;
      if (
        moment.beforeContentKind === "text" &&
        sha256 !== null &&
        sha256 !== newer &&
        sha256 !== file.blobSha256 &&
        bytes !== null &&
        bytes <= LIVE_MARKDOWN_MAX_BYTES
      )
        found = { momentId: moment.momentId, blobSha256: sha256 };
      newer = sha256;
    }
    if (page.nextBeforeMomentOrder === null) return history();
    beforeMomentOrder = page.nextBeforeMomentOrder;
  }
  return history(true);
}
