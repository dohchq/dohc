import { createHash } from "node:crypto";
import { parseAppPublicationCandidate } from "@dohc/security-contract/app-publication";
import { addedAppAccess } from "@dohc/security-contract/app-access";
import { assertMayApprove, type AppApproval, type AppApprover } from "./appApproval";
import { APP_PUBLICATION_LIMITS } from "./ownerAppPublication";
import type { LocalAppKind, LocalAppPrepared, LocalAppRow, LocalAppStore } from "./localAppStore";

export const MAIN_ONLY_SCHEMA_CHANGES =
  "Collection schema and rule changes can only be approved on Main. Merge this version into Main first.";
export const PREVIEW_READ_ONLY =
  "Previews of non-Main versions are read-only. Merge into Main to save changes to this Collection.";

type Held = LocalAppRow & {
  files: Map<string, Uint8Array>;
  /** Main's approval when this preview opened, or when it was last read. */
  main: AppApproval;
};
const hash = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");

/**
 * Approvals of other versions' previews, kept until dohc quits. A preview reads the same records as Main's app, so
 * only a person in dohc's window gives one more than Main's approval, which `approval` reads.
 */
export function createLocalPreviewStore(
  assertCurrent: () => void,
  approval: (appRoot: string) => AppApproval,
): LocalAppStore & {
  /** Compares every open preview with Main's approval, which the caller runs whenever that may have changed. */
  followMain(): void;
} {
  const rows = new Map<string, Held>();
  const roots = new Map<string, { revision: number; active: string | null }>();
  const rootOf = (value: Pick<LocalAppRow, "appRoot" | "candidate">) =>
    JSON.stringify([value.appRoot, value.candidate.versionId]);
  /**
   * A preview reads the records Main's app reads, so it ends when Main's approval ends or narrows. It runs at each
   * change, as one that ended and came back looks the same later.
   */
  function followMain(value: Held) {
    const now = approval(value.appRoot),
      { main } = value;
    if (now.revision === main.revision) return;
    const lost =
      !now.active ||
      (main.active && addedAppAccess(now.active, main.active, () => true).length > 0);
    if (lost) end(value, advance(rootOf(value), null));
    else value.main = now;
  }
  const held = (value: LocalAppRow) => {
    const kept = rows.get(value.publicationId);
    if (kept?.active) followMain(kept);
    const root = roots.get(rootOf(value));
    return (
      value.active &&
      root?.active === value.publicationId &&
      root.revision === value.authorityRevision
    );
  };
  function row(publicationId: string, expected?: number): Held {
    assertCurrent();
    const value = rows.get(publicationId);
    if (!value || !held(value) || (expected !== undefined && expected !== value.authorityRevision))
      throw new Error("This app approval changed. Prepare the app again.");
    return value;
  }
  function checkApproval(candidate: LocalAppRow["candidate"], by: AppApprover) {
    assertCurrent();
    assertMayApprove(candidate, by, approval(candidate.appRoot));
  }
  const advance = (key: string, active: string | null) => {
    const revision = (roots.get(key)?.revision ?? 0) + 1;
    roots.set(key, { revision, active });
    return revision;
  };
  function end(value: Held, revision: number) {
    value.active = false;
    value.authorityRevision = revision;
    value.files.clear();
  }
  function read(publicationId: string) {
    const value = row(publicationId);
    const files = value.candidate.files.map((metadata) => {
      const bytes = value.files.get(metadata.path);
      if (!bytes || hash(bytes) !== metadata.sha256)
        throw new Error("App bundle integrity check failed.");
      return { ...metadata, bytes: Uint8Array.from(bytes) };
    });
    return {
      publicationId,
      authorityRevision: value.authorityRevision,
      appRoot: value.appRoot,
      kind: value.kind,
      resourceId: value.resourceId,
      candidate: value.candidate,
      files,
    };
  }
  const deactivate = (match: (value: Held) => boolean) => {
    assertCurrent();
    for (const value of rows.values())
      if (match(value)) {
        if (held(value)) end(value, advance(rootOf(value), null));
        rows.delete(value.publicationId);
      }
  };
  /** A preview is compared with Main's approval, so its review names that one's revision. */
  function assertRootRevision(appRoot: string, expected: number) {
    assertCurrent();
    if (approval(appRoot).revision !== expected)
      throw new Error("This app approval changed. Prepare the app again.");
  }
  return {
    row,
    held,
    followMain() {
      for (const value of rows.values()) if (value.active) followMain(value);
    },
    assertRootRevision,
    evictOldestHistory: () => false,
    has: (publicationId: string) => rows.has(publicationId),
    list(appRoot: string) {
      assertCurrent();
      return [...rows.values()].filter((value) => value.appRoot === appRoot);
    },
    approval,
    checkApproval,
    accessApproval: () => undefined,
    history: () => [],
    readHistory: () => null,
    heldRow(publicationId: string) {
      const value = rows.get(publicationId);
      return value && held(value) ? value : null;
    },
    activate(
      input: {
        kind: LocalAppKind;
        resourceId: string;
        publicationId: string;
        prepared: LocalAppPrepared;
        by: AppApprover;
        expectedAuthorityRevision?: number;
      },
      signal: AbortSignal,
      bind: (
        previous: LocalAppRow | undefined,
        displaced: LocalAppRow | undefined,
        commit: () => void,
      ) => void,
    ) {
      assertCurrent();
      signal.throwIfAborted();
      const candidate = parseAppPublicationCandidate(
        input.prepared.candidate,
        APP_PUBLICATION_LIMITS,
      );
      const files = new Map(
        input.prepared.files.map((file) => [file.path, Uint8Array.from(file.bytes)]),
      );
      if (
        files.size !== candidate.files.length ||
        candidate.files.some((metadata) => {
          const bytes = files.get(metadata.path);
          return (
            !bytes || bytes.byteLength !== metadata.byteLength || hash(bytes) !== metadata.sha256
          );
        })
      )
        throw new Error("App bundle files changed. Prepare the app again.");
      if (input.expectedAuthorityRevision !== undefined)
        assertRootRevision(candidate.appRoot, input.expectedAuthorityRevision);
      const key = rootOf({ appRoot: candidate.appRoot, candidate });
      const atRoot = [...rows.values()].filter((value) => rootOf(value) === key);
      const previous = atRoot.find((value) => value.kind === input.kind);
      const displaced = atRoot.find((value) => value.kind !== input.kind && held(value));
      if (previous?.publicationId === input.publicationId && held(previous))
        return {
          publicationId: input.publicationId,
          authorityRevision: previous.authorityRevision,
        };
      let authorityRevision = 0;
      bind(previous, displaced, () => {
        signal.throwIfAborted();
        checkApproval(candidate, input.by);
        if (input.expectedAuthorityRevision !== undefined)
          assertRootRevision(candidate.appRoot, input.expectedAuthorityRevision);
        authorityRevision = advance(key, input.publicationId);
        if (displaced) end(rows.get(displaced.publicationId)!, authorityRevision);
        if (previous) rows.delete(previous.publicationId);
        rows.set(input.publicationId, {
          kind: input.kind,
          publicationId: input.publicationId,
          appRoot: candidate.appRoot,
          resourceId: input.resourceId,
          authorityRevision,
          candidate,
          storageBytes: 0,
          active: true,
          files,
          main: approval(candidate.appRoot),
        });
      });
      row(input.publicationId, authorityRevision);
      return { publicationId: input.publicationId, authorityRevision };
    },
    withdraw(
      publicationId: string,
      expected: number,
      bind: (row: LocalAppRow, commit: () => void) => void,
    ) {
      const value = rows.get(publicationId);
      if (value && !held(value) && value.authorityRevision === expected)
        return { kind: value.kind, publicationId, authorityRevision: expected };
      const checked = row(publicationId, expected);
      let authorityRevision = 0;
      bind(checked, () => {
        row(publicationId, expected);
        authorityRevision = advance(rootOf(checked), null);
        end(checked, authorityRevision);
      });
      return { kind: checked.kind, publicationId, authorityRevision };
    },
    browserPublication(publicationId: string) {
      const { authorityRevision, appRoot, files } = read(publicationId);
      return { publicationId, authorityRevision, appRoot, files };
    },
    verificationPublication: read,
    deleteResources(kind: LocalAppKind, resourceId: string) {
      deactivate((value) => value.kind === kind && value.resourceId === resourceId);
    },
    deletePublications(kind: LocalAppKind, publicationIds: readonly string[]) {
      deactivate((value) => value.kind === kind && publicationIds.includes(value.publicationId));
    },
  };
}
