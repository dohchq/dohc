import type { ShareViewSelector } from "./shareViewInfo";
import type {
  CaptureTextFileMetadata,
  CaptureVersionedTextStore,
} from "./workspaceEngineCaptureLiveStore";

/** This computer's own newest version of a shared file, which a pull replaced and History kept. */
export interface KeptShareEdit {
  path: string;
  /** The person's last save. Its text is the whole file as they left it. */
  momentId: string;
  /** The file is no longer at this path. */
  removed?: true;
  /** History can't show the bytes. */
  binary?: true;
}

/** The start of a received version's id. A person's own save never has it. */
const RECEIVED_MOMENT = "moment-share-";

const received = (file: CaptureTextFileMetadata) => file.latestMomentId.startsWith(RECEIVED_MOMENT);

/**
 * The files whose newest version was saved on this computer and that the owner
 * is not known to have accepted. Read before a pull, because the answer is
 * about the newest version. Never throws: a refresh must not fail over it.
 */
export async function unsentShareEdits(input: {
  store: CaptureVersionedTextStore;
  workspaceId: string;
  shareId: string;
  grantedSelector: ShareViewSelector;
  files: readonly CaptureTextFileMetadata[];
}): Promise<CaptureTextFileMetadata[]> {
  const own = input.files.filter((file) => !received(file));
  if (own.length === 0) return [];
  try {
    const { paths, unchecked } = await input.store.listUnconfirmedSharePaths({
      workspaceId: input.workspaceId,
      shareId: input.shareId,
      grantedSelector: input.grantedSelector,
    });
    // An unfinished check doesn't say which files it reached.
    if (unchecked) return own;
    const unsent = new Set(paths);
    return own.filter((file) => unsent.has(file.path));
  } catch (error) {
    console.error(`[desktop] share ${input.shareId} could not check unsent edits:`, error);
    return own;
  }
}

/**
 * Which of those edits a pull replaced. It compares the files rather than
 * reading the pull's own list, because each page is saved as it arrives and a
 * pull that fails later returns no list. Never throws.
 */
export async function replacedShareEdits(input: {
  store: CaptureVersionedTextStore;
  workspaceId: string;
  shareId: string;
  versionId: string;
  before: readonly CaptureTextFileMetadata[];
  unsent: readonly CaptureTextFileMetadata[];
}): Promise<KeptShareEdit[]> {
  if (input.unsent.length === 0) return [];
  try {
    const { workspaceId, versionId } = input;
    const after = await input.store.listTextFileMetadata({ workspaceId, versionId });
    const byPath = new Map(after.map((file) => [file.path, file]));
    const headsBefore = new Set(input.before.map((file) => file.latestMomentId));
    // A file gone from its path needs no word when its text arrived at another.
    const arrived = new Set(
      after
        .filter((file) => received(file) && !headsBefore.has(file.latestMomentId))
        .map((file) => file.sha256),
    );
    return input.unsent.flatMap((file): KeptShareEdit[] => {
      const now = byPath.get(file.path);
      if (now && !received(now)) return [];
      // A file still at its path is compared only with itself.
      const sameText = now ? now.sha256 === file.sha256 : arrived.has(file.sha256);
      if (file.sha256 !== null && sameText) return [];
      return [
        {
          path: file.path,
          momentId: file.latestMomentId,
          ...(now ? {} : { removed: true as const }),
          ...(file.contentKind === "binary" ? { binary: true as const } : {}),
        },
      ];
    });
  } catch (error) {
    console.error(`[desktop] share ${input.shareId} could not list replaced edits:`, error);
    return [];
  }
}
