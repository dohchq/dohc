import { createHash } from "node:crypto";
import {
  parseAppPublicationCandidate,
  type AppPublicationCandidate,
} from "@dohc/security-contract/app-publication";
import {
  parseApprovalAgent,
  type ApprovalAgent,
} from "@dohc/security-contract/approval-provenance";
import { preparedStatement, type JournalDb } from "@dohc/app-backend-runtime/journal";
import { assertMayApprove, type AppApproval, type AppApprover } from "./appApproval";
import { APP_PUBLICATION_LIMITS } from "./ownerAppPublication";
import type { ClosedAppBuild } from "./closedAppCompiler";
import {
  carryWorkSummary,
  enableWorkSummary,
  ensureWorkSummarySchema,
  type WorkSummaryStore,
} from "./workSummaryStore";

/** What an approval reaches: a Dataset, a document Collection, or no workspace data. */
export type LocalAppKind = "dataset" | "collection" | "unconnected";
export type LocalAppPrepared = {
  candidate: AppPublicationCandidate;
  files: ClosedAppBuild["files"];
};
export interface LocalAppStorage {
  kind: LocalAppKind;
  publicationTable: string;
  artifactTable: string;
  /** Null for a kind that reaches no resource. Its rows have an empty resourceId. */
  resourceColumn: string | null;
  ensureSchema(): void;
  /** Throws while a publication still has admitted work that replacing it would orphan. */
  assertRetirable?(publicationId: string): void;
}
export interface LocalAppRow {
  kind: LocalAppKind;
  publicationId: string;
  appRoot: string;
  resourceId: string;
  authorityRevision: number;
  candidate: AppPublicationCandidate;
  storageBytes: number;
  active: boolean;
}
export interface LocalAppHistoryEntry {
  publicationId: string;
  appRoot: string;
  sourceRevision: string;
  savedAtMs: number;
}
export interface LocalAppStoredHistory {
  row: LocalAppHistoryEntry;
  prepared: LocalAppPrepared;
  rootRevision: number;
}
type HistoryRow = {
  publication_id: string;
  app_root: string;
  kind: string;
  candidate: string;
  storage_bytes: number;
  saved_at_ms: number;
};
type StoredRow = {
  publication_id: string;
  app_root: string;
  resource_id: string;
  authority_revision: number;
  candidate: string;
  storage_bytes: number;
  active: number;
};
/** Who gave an app the access it holds. A narrower or equal update keeps it. */
export interface AppAccessApproval {
  by: "person" | "agent" | "unknown";
  atMs?: number;
}
type StoredAccess = { window: boolean; agent: ApprovalAgent | null; atMs?: number };
type Root = { revision: number; active_kind: string | null; active_publication_id: string | null };
const hash = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");
export const MAX_LOCAL_APP_HISTORY_PER_ROOT = 3;
const DEFAULT_MAX_HISTORY_BYTES = 64 * 1024 * 1024;

/** Stores app authority and bundles in the workspace's existing authority transaction. */
export function createLocalAppStore(options: {
  db: JournalDb;
  sources: readonly LocalAppStorage[];
  assertCurrent(): void;
  transaction<T>(work: () => T): T;
  charge(kind: LocalAppKind, resourceId: string, bytes: number): void;
  maxHistoryBytes?: number;
  markWork?: WorkSummaryStore["markApp"];
  /** Runs as soon as any app's approval may have changed, even inside a commit that may still fail. */
  onApprovalChanged?: () => void;
  /** Personal apps, whose access the canvas's owner limits, are approved without the check for now. */
  personal?: true;
}) {
  const { db } = options;
  // Every statement here is one of a fixed set built from the sources' table names.
  const sql = (text: string) => preparedStatement(db, text);
  const maxHistoryBytes = options.maxHistoryBytes ?? DEFAULT_MAX_HISTORY_BYTES;
  let historySavepoint = 0;
  const source = (kind: LocalAppKind) => {
    const value = options.sources.find((value) => value.kind === kind);
    if (!value) throw new Error("Invalid app approval.");
    return value;
  };
  // Parsed candidates, reused only while the stored JSON is the same text. Callers never change a candidate.
  const parsed = new Map<string, { json: string; candidate: AppPublicationCandidate }>();
  const candidateOf = (publicationId: string, json: string) => {
    const known = parsed.get(publicationId);
    if (known?.json === json) return known.candidate;
    const candidate = parseAppPublicationCandidate(JSON.parse(json), APP_PUBLICATION_LIMITS);
    if (parsed.size >= 128) parsed.delete(parsed.keys().next().value!);
    parsed.set(publicationId, { json, candidate });
    return candidate;
  };
  const decode = (storage: LocalAppStorage, value: StoredRow): LocalAppRow => ({
    kind: storage.kind,
    publicationId: value.publication_id,
    appRoot: value.app_root,
    resourceId: value.resource_id,
    authorityRevision: value.authority_revision,
    candidate: candidateOf(value.publication_id, value.candidate),
    storageBytes: value.storage_bytes,
    active: !!value.active,
  });
  const rows = (storage: LocalAppStorage, where: string, values: string[]) =>
    (
      sql(
        "SELECT *, " +
          (storage.resourceColumn ?? "''") +
          " AS resource_id FROM " +
          storage.publicationTable +
          " " +
          where,
      ).all(...values) as StoredRow[]
    ).map((value) => decode(storage, value));
  const root = (appRoot: string) =>
    sql(
      "SELECT revision,active_kind,active_publication_id FROM local_app_roots WHERE app_root=?",
    ).get(appRoot) as Root | undefined;
  function nextRevision(appRoot: string) {
    const next = (root(appRoot)?.revision ?? 0) + 1;
    if (!Number.isSafeInteger(next) || next < 1)
      throw new Error("This app's stored authorityRevision cannot advance.");
    return next;
  }
  function writeRoot(
    row: Pick<LocalAppRow, "appRoot" | "kind" | "publicationId">,
    revision: number,
    active: boolean,
  ) {
    sql(
      "INSERT INTO local_app_roots VALUES(?,?,?,?) ON CONFLICT(app_root) DO UPDATE SET revision=excluded.revision,active_kind=excluded.active_kind,active_publication_id=excluded.active_publication_id",
    ).run(row.appRoot, revision, active ? row.kind : null, active ? row.publicationId : null);
  }
  function assertCanAdvance(revisions: string, values: string[] = []) {
    if (
      sql("SELECT 1 FROM (" + revisions + ") WHERE revision<0 OR revision>=? LIMIT 1").get(
        ...values,
        Number.MAX_SAFE_INTEGER,
      )
    )
      throw new Error("This app's stored authorityRevision cannot advance.");
  }
  options.transaction(() => {
    db.exec(
      "CREATE TABLE IF NOT EXISTS local_app_roots(app_root TEXT PRIMARY KEY,revision INTEGER NOT NULL,active_kind TEXT,active_publication_id TEXT,CHECK((active_kind IS NULL)=(active_publication_id IS NULL))) STRICT",
    );
    db.exec(
      "CREATE TABLE IF NOT EXISTS local_app_approval_provenance(publication_id TEXT PRIMARY KEY,provenance TEXT NOT NULL) STRICT",
    );
    db.exec(
      "CREATE TABLE IF NOT EXISTS local_app_history(publication_id TEXT PRIMARY KEY,app_root TEXT NOT NULL,kind TEXT NOT NULL,resource_id TEXT NOT NULL,candidate TEXT NOT NULL,storage_bytes INTEGER NOT NULL,saved_at_ms INTEGER NOT NULL) STRICT;" +
        "CREATE INDEX IF NOT EXISTS idx_local_app_history_root ON local_app_history(app_root,saved_at_ms DESC);" +
        "CREATE TABLE IF NOT EXISTS local_app_history_artifacts(publication_id TEXT NOT NULL REFERENCES local_app_history(publication_id) ON DELETE CASCADE,path TEXT NOT NULL,content BLOB NOT NULL,PRIMARY KEY(publication_id,path)) STRICT",
    );
    ensureWorkSummarySchema(db);
    for (const storage of options.sources) storage.ensureSchema();
    for (const storage of options.sources) {
      const table = storage.publicationTable;
      sql(
        "INSERT INTO local_app_roots SELECT app_root,authority_revision,CASE WHEN active=1 THEN ? END,CASE WHEN active=1 THEN publication_id END FROM " +
          table +
          " WHERE 1 ON CONFLICT(app_root) DO NOTHING",
      ).run(storage.kind);
      // Older builds can delete, withdraw, or replace rows without updating roots.
      const stale =
        "active_kind=? AND NOT EXISTS(SELECT 1 FROM " +
        table +
        " p WHERE p.app_root=local_app_roots.app_root AND p.publication_id=local_app_roots.active_publication_id AND p.active=1 AND p.authority_revision=local_app_roots.revision)";
      assertCanAdvance("SELECT revision FROM local_app_roots WHERE " + stale, [storage.kind]);
      sql(
        "UPDATE local_app_roots SET revision=revision+1,active_kind=NULL,active_publication_id=NULL WHERE " +
          stale,
      ).run(storage.kind);
      // Only explicit replacement moves a root another kind holds.
      const free =
        "NOT EXISTS(SELECT 1 FROM local_app_roots o WHERE o.app_root=p.app_root AND o.active_kind<>?)";
      const untracked =
        "active=1 AND " +
        free +
        " AND NOT EXISTS(SELECT 1 FROM local_app_roots r WHERE r.app_root=p.app_root AND r.active_kind=? AND r.active_publication_id=p.publication_id AND r.revision=p.authority_revision)";
      const revision =
        "MAX(authority_revision,(SELECT revision FROM local_app_roots r WHERE r.app_root=p.app_root))";
      assertCanAdvance(
        "SELECT " + revision + " AS revision FROM " + table + " p WHERE " + untracked,
        [storage.kind, storage.kind],
      );
      sql(
        "DELETE FROM local_app_approval_provenance WHERE publication_id IN (SELECT publication_id FROM " +
          table +
          " p WHERE " +
          untracked +
          ")",
      ).run(storage.kind, storage.kind);
      sql(
        "UPDATE " + table + " AS p SET authority_revision=" + revision + "+1 WHERE " + untracked,
      ).run(storage.kind, storage.kind);
      sql(
        "INSERT INTO local_app_roots SELECT app_root,authority_revision,?,publication_id FROM " +
          table +
          " p WHERE active=1 AND " +
          free +
          " ON CONFLICT(app_root) DO UPDATE SET revision=excluded.revision,active_kind=excluded.active_kind,active_publication_id=excluded.active_publication_id",
      ).run(storage.kind, storage.kind);
      db.exec(
        "UPDATE local_app_roots AS r SET revision=MAX(revision,COALESCE((SELECT MAX(authority_revision) FROM " +
          table +
          " p WHERE p.app_root=r.app_root),0)) WHERE active_publication_id IS NULL",
      );
    }
    db.exec(
      "DELETE FROM local_app_approval_provenance WHERE " +
        options.sources
          .map(
            (storage) =>
              "NOT EXISTS(SELECT 1 FROM " +
              storage.publicationTable +
              " p WHERE p.publication_id=local_app_approval_provenance.publication_id)",
          )
          .join(" AND "),
    );
  });
  function lookup(publicationId: string) {
    options.assertCurrent();
    const matches = options.sources.flatMap((storage) =>
      rows(storage, "WHERE publication_id=?", [publicationId]),
    );
    if (matches.length > 1) throw new Error("Ambiguous app approval.");
    return matches[0];
  }
  function row(publicationId: string, expected?: number) {
    const value = lookup(publicationId),
      authority = value && root(value.appRoot);
    if (
      !value ||
      !value.active ||
      !authority ||
      authority.active_kind !== value.kind ||
      authority.active_publication_id !== publicationId ||
      authority.revision !== value.authorityRevision ||
      (expected !== undefined && expected !== authority.revision)
    )
      throw new Error("This app approval changed. Prepare the app again.");
    return value;
  }
  /** Main's approval of an app root, read now. An app whose active row is not whole counts as ended. */
  function approval(appRoot: string): AppApproval {
    const authority = root(appRoot);
    const value = authority?.active_publication_id && lookup(authority.active_publication_id);
    return {
      revision: authority?.revision ?? 0,
      active: value && held(value) ? value.candidate : null,
    };
  }
  /** Throws when `by` may not give the app what it asks for. */
  function checkApproval(candidate: AppPublicationCandidate, by: AppApprover) {
    options.assertCurrent();
    if (!options.personal) assertMayApprove(candidate, by, approval(candidate.appRoot));
  }
  const grantedNow = (by: AppApprover): StoredAccess => ({
    window: by.window === true,
    agent: parseApprovalAgent(by.agent),
    atMs: Date.now(),
  });
  function storedAccess(publicationId: string): StoredAccess {
    const stored = sql(
      "SELECT provenance FROM local_app_approval_provenance WHERE publication_id=?",
    ).get(publicationId);
    const { agent, access } = (stored ? JSON.parse(String(stored.provenance)) : {}) as {
      agent?: unknown;
      access?: StoredAccess;
    };
    // An approval from before dohc kept this says only whether an agent named itself.
    return access ?? { window: false, agent: parseApprovalAgent(agent) };
  }
  /** `provenance` is the whole record, for an approval that has none. */
  function writeAccess(publicationId: string, access: StoredAccess, provenance: string) {
    sql(
      "INSERT INTO local_app_approval_provenance VALUES(?,?) ON CONFLICT(publication_id) DO UPDATE SET provenance=json_set(provenance,'$.access',json(?))",
    ).run(publicationId, provenance, JSON.stringify(access));
  }
  function list(appRoot: string) {
    options.assertCurrent();
    return options.sources.flatMap((storage) => rows(storage, "WHERE app_root=?", [appRoot]));
  }
  /** Whether this device's authority for the app root names this row. */
  function held(value: LocalAppRow) {
    const authority = root(value.appRoot);
    return (
      value.active &&
      authority?.active_kind === value.kind &&
      authority.active_publication_id === value.publicationId &&
      authority.revision === value.authorityRevision
    );
  }
  function readArtifacts(table: string, publicationId: string, candidate: AppPublicationCandidate) {
    return candidate.files.map((metadata) => {
      const stored = sql("SELECT content FROM " + table + " WHERE publication_id=? AND path=?").get(
        publicationId,
        metadata.path,
      );
      if (
        !stored ||
        !(stored.content instanceof Uint8Array) ||
        stored.content.byteLength !== metadata.byteLength ||
        hash(stored.content) !== metadata.sha256
      )
        throw new Error("App bundle integrity check failed.");
      return { ...metadata, bytes: Uint8Array.from(stored.content) };
    });
  }
  function snapshotArtifacts(value: LocalAppRow | null) {
    if (!value || value.candidate.versionId !== "main") return null;
    try {
      return readArtifacts(source(value.kind).artifactTable, value.publicationId, value.candidate);
    } catch {
      return null;
    }
  }
  function dropHistory(where: string, ...values: (string | number)[]) {
    const removed = sql(
      `SELECT publication_id,storage_bytes FROM local_app_history WHERE ${where}`,
    ).all(...values) as Pick<HistoryRow, "publication_id" | "storage_bytes">[];
    let bytes = 0;
    for (const entry of removed) {
      sql("DELETE FROM local_app_history_artifacts WHERE publication_id=?").run(
        entry.publication_id,
      );
      sql("DELETE FROM local_app_history WHERE publication_id=?").run(entry.publication_id);
      bytes += entry.storage_bytes;
    }
    if (bytes) options.charge("unconnected", "", -bytes);
    return removed.length > 0;
  }
  const dropOldestHistory = () =>
    dropHistory(
      "publication_id=(SELECT publication_id FROM local_app_history ORDER BY saved_at_ms ASC, rowid ASC LIMIT 1)",
    );
  function archiveToHistory(
    archived: LocalAppRow,
    files: ReadonlyArray<{ path: string; bytes: Uint8Array }>,
  ) {
    if (archived.candidate.versionId !== "main" || maxHistoryBytes <= 0) return;
    const json = JSON.stringify(archived.candidate);
    const historyBytes =
      Buffer.byteLength(json) + files.reduce((sum, file) => sum + file.bytes.byteLength, 0) + 512;
    if (historyBytes > maxHistoryBytes) return;
    const savepoint = `local_app_history_${++historySavepoint}`;
    db.exec(`SAVEPOINT ${savepoint}`);
    try {
      dropHistory(
        "publication_id=? OR (app_root=? AND json_extract(candidate,'$.sourceRevision')=?)",
        archived.publicationId,
        archived.appRoot,
        archived.candidate.sourceRevision,
      );
      dropHistory(
        "publication_id IN (SELECT publication_id FROM local_app_history WHERE app_root=? ORDER BY saved_at_ms DESC, rowid DESC LIMIT -1 OFFSET ?)",
        archived.appRoot,
        MAX_LOCAL_APP_HISTORY_PER_ROOT - 1,
      );
      const totalBytes = () =>
        Number(
          sql("SELECT coalesce(sum(storage_bytes),0) AS bytes FROM local_app_history").get()!.bytes,
        );
      while (totalBytes() + historyBytes > maxHistoryBytes) {
        if (!dropOldestHistory()) throw new Error("history-full");
      }
      options.charge("unconnected", "", historyBytes);
      sql("INSERT INTO local_app_history VALUES(?,?,?,?,?,?,?)").run(
        archived.publicationId,
        archived.appRoot,
        archived.kind,
        archived.resourceId,
        json,
        historyBytes,
        Date.now(),
      );
      for (const file of files)
        sql("INSERT INTO local_app_history_artifacts VALUES(?,?,?)").run(
          archived.publicationId,
          file.path,
          file.bytes,
        );
      db.exec(`RELEASE ${savepoint}`);
    } catch {
      db.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
    }
  }
  function assertRootRevision(appRoot: string, expectedRevision: number) {
    options.assertCurrent();
    if ((root(appRoot)?.revision ?? 0) !== expectedRevision)
      throw new Error("This app approval changed. Prepare the app again.");
  }
  function readPublication(publicationId: string) {
    const checked = row(publicationId);
    const files = readArtifacts(
      source(checked.kind).artifactTable,
      publicationId,
      checked.candidate,
    );
    return {
      publicationId,
      authorityRevision: checked.authorityRevision,
      appRoot: checked.appRoot,
      kind: checked.kind,
      resourceId: checked.resourceId,
      candidate: checked.candidate,
      files,
    };
  }
  return {
    row,
    held,
    assertRootRevision,
    evictOldestHistory: dropOldestHistory,
    has(publicationId: string) {
      return !!lookup(publicationId);
    },
    list,
    history(appRoot: string): LocalAppHistoryEntry[] {
      options.assertCurrent();
      const rows = sql(
        "SELECT publication_id,app_root,candidate,saved_at_ms FROM local_app_history WHERE app_root=? ORDER BY saved_at_ms DESC, rowid DESC LIMIT ?",
      ).all(appRoot, MAX_LOCAL_APP_HISTORY_PER_ROOT) as HistoryRow[];
      return rows.map((entry) => ({
        publicationId: entry.publication_id,
        appRoot: entry.app_root,
        sourceRevision: candidateOf(entry.publication_id, entry.candidate).sourceRevision,
        savedAtMs: entry.saved_at_ms,
      }));
    },
    readHistory(publicationId: string): LocalAppStoredHistory | null {
      options.assertCurrent();
      const active = lookup(publicationId);
      if (active && held(active))
        throw new Error("This app version is already approved on this device.");
      const stored = sql("SELECT * FROM local_app_history WHERE publication_id=?").get(
        publicationId,
      ) as HistoryRow | undefined;
      if (!stored) return null;
      source(stored.kind as LocalAppKind);
      const candidate = candidateOf(publicationId, stored.candidate);
      const files = readArtifacts("local_app_history_artifacts", publicationId, candidate);
      return {
        row: {
          publicationId: stored.publication_id,
          appRoot: stored.app_root,
          sourceRevision: candidate.sourceRevision,
          savedAtMs: stored.saved_at_ms,
        },
        prepared: { candidate, files },
        rootRevision: root(stored.app_root)?.revision ?? 0,
      };
    },
    heldRow(publicationId: string) {
      const value = lookup(publicationId);
      return value && held(value) ? value : null;
    },
    approval,
    checkApproval,
    accessApproval(publicationId: string): AppAccessApproval | undefined {
      const { window, agent, atMs } = storedAccess(publicationId);
      return {
        by: window ? "person" : agent ? "agent" : "unknown",
        ...(atMs === undefined ? {} : { atMs }),
      };
    },
    /** `displaced` is another kind's publication that holds the root; the commit deactivates it. */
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
      options.assertCurrent();
      signal.throwIfAborted();
      const storage = source(input.kind),
        candidate = parseAppPublicationCandidate(input.prepared.candidate, APP_PUBLICATION_LIMITS);
      if (input.expectedAuthorityRevision !== undefined)
        assertRootRevision(candidate.appRoot, input.expectedAuthorityRevision);
      const atRoot = list(candidate.appRoot),
        previous = atRoot.find((value) => value.kind === input.kind);
      const displaced = atRoot.find((value) => value.kind !== input.kind && held(value));
      if (input.prepared.files.length !== candidate.files.length)
        throw new Error("App bundle files changed. Prepare the app again.");
      const files = candidate.files.map((metadata) => {
        const matches = input.prepared.files.filter((file) => file.path === metadata.path),
          file = matches[0];
        if (
          matches.length !== 1 ||
          !file ||
          file.bytes.byteLength !== metadata.byteLength ||
          hash(file.bytes) !== metadata.sha256
        )
          throw new Error("App bundle files changed. Prepare the app again.");
        return { path: file.path, bytes: Uint8Array.from(file.bytes) };
      });
      const outgoing =
        previous && held(previous) ? previous : displaced && held(displaced) ? displaced : null;
      // An update within the access keeps who gave it. A person who approves gives it anew.
      const access =
        outgoing && !input.by.window ? storedAccess(outgoing.publicationId) : grantedNow(input.by);
      const json = JSON.stringify(candidate),
        provenance = JSON.stringify({
          agent: parseApprovalAgent(input.by.agent),
          committedCandidateDigest: createHash("sha256").update(json).digest("hex"),
          sourceRevision: candidate.sourceRevision,
          capabilities: candidate.capabilities,
          access,
        });
      if (previous?.publicationId === input.publicationId && held(previous))
        return options.transaction(() => {
          const { authorityRevision } = row(input.publicationId, previous.authorityRevision);
          // The person approves here what an agent opened before, so the access becomes theirs.
          if (input.by.window) writeAccess(input.publicationId, access, provenance);
          return { publicationId: input.publicationId, authorityRevision };
        });
      const storageBytes =
        Buffer.byteLength(json) +
        Buffer.byteLength(provenance) +
        files.reduce((sum, file) => sum + file.bytes.byteLength, 0) +
        512;
      let authorityRevision = 0;
      bind(previous, displaced, () =>
        options.transaction(() => {
          signal.throwIfAborted();
          options.assertCurrent();
          // Read here, so an approval that ended or narrowed since the app was prepared counts.
          checkApproval(candidate, input.by);
          const currentRoot = root(candidate.appRoot);
          if (
            input.expectedAuthorityRevision !== undefined &&
            (currentRoot?.revision ?? 0) !== input.expectedAuthorityRevision
          )
            throw new Error("This app approval changed. Prepare the app again.");
          const count = Number(
            sql(
              "SELECT count(*) AS count FROM local_app_roots WHERE active_publication_id IS NOT NULL",
            ).get()!.count,
          );
          if (!currentRoot?.active_publication_id && count >= 64)
            throw new Error("Remove an app before approving another one.");
          authorityRevision = nextRevision(candidate.appRoot);
          for (const retired of [previous, displaced])
            if (retired) source(retired.kind).assertRetirable?.(retired.publicationId);
          const outgoingFiles =
            outgoing &&
            outgoing.publicationId !== input.publicationId &&
            outgoing.candidate.sourceRevision !== candidate.sourceRevision
              ? snapshotArtifacts(outgoing)
              : null;
          dropHistory(
            "publication_id=? OR (app_root=? AND json_extract(candidate,'$.sourceRevision')=?)",
            input.publicationId,
            candidate.appRoot,
            candidate.sourceRevision,
          );
          if (displaced)
            sql(
              "UPDATE " +
                source(displaced.kind).publicationTable +
                " SET active=0,authority_revision=? WHERE publication_id=?",
            ).run(authorityRevision, displaced.publicationId);
          if (previous) {
            sql("DELETE FROM local_app_approval_provenance WHERE publication_id=?").run(
              previous.publicationId,
            );
            sql("DELETE FROM " + storage.artifactTable + " WHERE publication_id=?").run(
              previous.publicationId,
            );
            sql("DELETE FROM " + storage.publicationTable + " WHERE publication_id=?").run(
              previous.publicationId,
            );
            options.charge(previous.kind, previous.resourceId, -previous.storageBytes);
          }
          options.charge(input.kind, input.resourceId, storageBytes);
          const resource: string[] = storage.resourceColumn === null ? [] : [input.resourceId];
          const column = storage.resourceColumn === null ? "" : storage.resourceColumn + ",",
            value = resource.length ? "?," : "";
          sql(
            "INSERT INTO " +
              storage.publicationTable +
              "(publication_id,app_root," +
              column +
              "authority_revision,candidate,storage_bytes,active) VALUES(?,?," +
              value +
              "?,?,?,1)",
          ).run(
            input.publicationId,
            candidate.appRoot,
            ...resource,
            authorityRevision,
            json,
            storageBytes,
          );
          sql("INSERT INTO local_app_approval_provenance VALUES(?,?)").run(
            input.publicationId,
            provenance,
          );
          for (const file of files)
            sql("INSERT INTO " + storage.artifactTable + " VALUES(?,?,?)").run(
              input.publicationId,
              file.path,
              file.bytes,
            );
          writeRoot(
            { appRoot: candidate.appRoot, kind: input.kind, publicationId: input.publicationId },
            authorityRevision,
            true,
          );
          if (outgoing && outgoingFiles) archiveToHistory(outgoing, outgoingFiles);
          if (candidate.workSummary && candidate.versionId === "main") {
            if (currentRoot && outgoing?.candidate.workSummary) {
              carryWorkSummary(db, candidate.appRoot, currentRoot.revision, authorityRevision);
            } else {
              enableWorkSummary(db, candidate.appRoot, authorityRevision, Date.now());
            }
          }
        }),
      );
      options.onApprovalChanged?.();
      row(input.publicationId, authorityRevision);
      // The approval has committed. A lost mark only costs an app arrival.
      try {
        options.markWork?.(Date.now(), input.by.agent ? "agent" : "person", candidate.appRoot);
      } catch (error) {
        console.warn("[desktop] work summary mark:", error);
      }
      return { publicationId: input.publicationId, authorityRevision };
    },
    /**
     * Ends the publication's authority at the next revision. Repeating at the revision a withdrawal or replacement
     * already ended it changes nothing, so its caller can confirm admitted work settled.
     */
    withdraw(
      publicationId: string,
      expected: number,
      bind: (row: LocalAppRow, commit: () => void) => void,
    ) {
      const value = lookup(publicationId);
      if (value && !held(value) && value.authorityRevision === expected)
        return { kind: value.kind, publicationId, authorityRevision: expected };
      const checked = row(publicationId, expected),
        storage = source(checked.kind);
      let authorityRevision = 0;
      bind(checked, () =>
        options.transaction(() => {
          row(publicationId, expected);
          const checkedFiles = snapshotArtifacts(checked);
          authorityRevision = nextRevision(checked.appRoot);
          sql(
            "UPDATE " +
              storage.publicationTable +
              " SET active=0,authority_revision=? WHERE publication_id=?",
          ).run(authorityRevision, publicationId);
          writeRoot(checked, authorityRevision, false);
          if (checkedFiles) archiveToHistory(checked, checkedFiles);
        }),
      );
      options.onApprovalChanged?.();
      return { kind: checked.kind, publicationId, authorityRevision };
    },
    browserPublication(publicationId: string) {
      const { authorityRevision, appRoot, files } = readPublication(publicationId);
      return { publicationId, authorityRevision, appRoot, files };
    },
    verificationPublication(publicationId: string) {
      return readPublication(publicationId);
    },
    deleteResources(kind: LocalAppKind, resourceId: string) {
      options.assertCurrent();
      const storage = source(kind);
      if (storage.resourceColumn === null) throw new Error("Invalid app approval.");
      const publications =
        "SELECT publication_id FROM " +
        storage.publicationTable +
        " WHERE " +
        storage.resourceColumn +
        "=?";
      const active = "active_kind=? AND active_publication_id IN (" + publications + ")";
      assertCanAdvance("SELECT revision FROM local_app_roots WHERE " + active, [kind, resourceId]);
      sql(
        "UPDATE local_app_roots SET revision=revision+1,active_kind=NULL,active_publication_id=NULL WHERE " +
          active,
      ).run(kind, resourceId);
      sql(
        "DELETE FROM local_app_approval_provenance WHERE publication_id IN (" + publications + ")",
      ).run(resourceId);
      sql(
        "DELETE FROM " + storage.artifactTable + " WHERE publication_id IN (" + publications + ")",
      ).run(resourceId);
      sql(
        "DELETE FROM " + storage.publicationTable + " WHERE " + storage.resourceColumn + "=?",
      ).run(resourceId);
      if (kind === "dataset")
        dropHistory(
          "kind='dataset' AND (resource_id=? OR EXISTS(SELECT 1 FROM json_each(candidate,'$.capabilities') WHERE json_extract(value,'$.kind')='dataset' AND json_extract(value,'$.datasetId')=?))",
          resourceId,
          resourceId,
        );
      options.onApprovalChanged?.();
    },
    deletePublications(kind: LocalAppKind, publicationIds: readonly string[]) {
      options.assertCurrent();
      if (publicationIds.length === 0) return;
      const storage = source(kind);
      for (const publicationId of publicationIds) {
        assertCanAdvance(
          "SELECT revision FROM local_app_roots WHERE active_kind=? AND active_publication_id=?",
          [kind, publicationId],
        );
        sql(
          "UPDATE local_app_roots SET revision=revision+1,active_kind=NULL,active_publication_id=NULL WHERE active_kind=? AND active_publication_id=?",
        ).run(kind, publicationId);
        sql("DELETE FROM local_app_approval_provenance WHERE publication_id=?").run(publicationId);
        sql("DELETE FROM " + storage.artifactTable + " WHERE publication_id=?").run(publicationId);
        sql("DELETE FROM " + storage.publicationTable + " WHERE publication_id=?").run(
          publicationId,
        );
      }
      options.onApprovalChanged?.();
    },
  };
}
export type LocalAppStore = ReturnType<typeof createLocalAppStore>;
