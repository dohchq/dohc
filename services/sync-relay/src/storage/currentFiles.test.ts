import { createRequire } from "node:module";
import { expect, it } from "vitest";
import { filterOpForShare } from "../shareFilter";
import {
  applyCurrentFileOp,
  currentFileStateQuery,
  currentFileStatements,
  initializeCurrentFileKeySchema,
  OBJECT_MOMENT_INSERT_SQL,
  objectMomentFromMomentPayload,
} from "./currentFiles";
import { initializeSyncRelaySchema } from "./schema";
import type { SqliteDb } from "./types";
import { indexWorkReferenceSnapshot } from "./workReferenceSchema";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

it("maintains and backfills record identities across edits, deletes, and a UTF-8 prefix boundary", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const storageDb = db as unknown as SqliteDb;
    initializeSyncRelaySchema(storageDb);
    db.prepare(
      "INSERT INTO sync_relay_workspaces(workspace_id,owner_user_id,created_at_ms) VALUES (?,?,?)",
    ).run("ws", "owner", 1);
    const statements = currentFileStatements(storageDb);
    const schemaRow = db
      .prepare(
        "INSERT INTO sync_relay_log(workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms) VALUES(?,?,?,?,?,?)",
      )
      .run("ws", "schema", 0, "moment.append", "{}", 0);
    db.prepare(
      "INSERT INTO sync_relay_current_files(workspace_id,version_id,path,blob_sha256,content_kind,state_relay_seq) VALUES(?,?,?,?,?,?)",
    ).run(
      "ws",
      "main",
      "Tasks/collection.yaml",
      "f".repeat(64),
      "text",
      Number(schemaRow.lastInsertRowid),
    );
    let sequence = 0;
    const put = (id: string) => {
      const text = Buffer.from(`---\nid: ${id}\n---\n` + "é".repeat(40_000));
      const hash = (++sequence).toString().repeat(64);
      db.prepare(
        "INSERT INTO sync_relay_blobs(workspace_id,sha256,byte_length,content) VALUES (?,?,?,?)",
      ).run("ws", hash, text.length, text);
      const payload = JSON.stringify({
        objectId: "record",
        momentId: `m${sequence}`,
        versionId: "main",
        operation: "write",
        path: "Tasks/One.md",
        payloadBeforePath: sequence > 1 ? "Tasks/One.md" : null,
        payloadBeforeBlobSha256: sequence > 1 ? (sequence - 1).toString().repeat(64) : null,
        payloadAfterPath: "Tasks/One.md",
        payloadAfterBlobSha256: hash,
        payloadAfterContentKind: "text",
      });
      const row = db
        .prepare(
          "INSERT INTO sync_relay_log(workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms) VALUES (?,?,?,?,?,?)",
        )
        .run("ws", "owner", sequence, "moment.append", payload, sequence);
      applyCurrentFileOp(statements, "ws", "moment.append", payload, Number(row.lastInsertRowid));
    };
    const ids = () => db.prepare("SELECT record_id FROM sync_relay_current_record_ids").all();
    put("rec_aaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(ids()).toEqual([{ record_id: "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa" }]);
    put("rec_bbbbbbbbbbbbbbbbbbbbbbbbbb");
    expect(ids()).toEqual([{ record_id: "rec_bbbbbbbbbbbbbbbbbbbbbbbbbb" }]);
    db.exec(
      "DELETE FROM sync_relay_current_record_ids; DELETE FROM sync_relay_migrations WHERE migration_id='current-record-identities-v1'",
    );
    initializeCurrentFileKeySchema(storageDb);
    expect(ids()).toEqual([{ record_id: "rec_bbbbbbbbbbbbbbbbbbbbbbbbbb" }]);
    applyCurrentFileOp(
      statements,
      "ws",
      "moment.append",
      JSON.stringify({
        objectId: "record",
        versionId: "main",
        operation: "delete",
        path: "Tasks/One.md",
        payloadBeforePath: "Tasks/One.md",
        payloadBeforeBlobSha256: "2".repeat(64),
      }),
      3,
    );
    expect(ids()).toEqual([]);
  } finally {
    db.close();
  }
});

it("discovers a retained document from its enrolled file artifact and admits it to named-share replay", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const storageDb = db as unknown as SqliteDb;
    initializeSyncRelaySchema(storageDb);
    db.prepare(
      "INSERT INTO sync_relay_workspaces(workspace_id,owner_user_id,created_at_ms) VALUES (?,?,?)",
    ).run("workspace", "owner", 1);
    const statements = currentFileStatements(storageDb);
    const append = (opKind: string, payload: string, sequence: number) => {
      const row = db
        .prepare(
          "INSERT INTO sync_relay_log(workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms) VALUES (?,?,?,?,?,?)",
        )
        .run("workspace", "owner-origin", sequence, opKind, payload, sequence);
      applyCurrentFileOp(statements, "workspace", opKind, payload, Number(row.lastInsertRowid));
    };
    const selector = { paths: ["trip"], versionId: null, access: "edit" as const };
    const base = JSON.stringify({
      versionId: "main",
      objectId: "record-object",
      path: "trip/Tasks/first.md",
      contentKind: "richdoc",
      isBaseState: true,
      lineageClaimId: "a".repeat(64),
      updateBlobSha256: "a".repeat(64),
    });
    append("ydoc.update", base, 0);
    const query = currentFileStateQuery(selector.paths);
    const current = () =>
      db.prepare(query.sql).all("workspace", "main", 0, 100, ...query.selectorParams, 10);
    expect(current()).toEqual([]);
    expect(filterOpForShare(selector, "ydoc.update", base).allowed).toBe(false);

    const artifact = JSON.stringify({
      momentId: "captured-head",
      versionId: "main",
      objectId: "record-object",
      operation: "write",
      path: "trip/Tasks/first.md",
      payloadBeforePath: null,
      payloadBeforeBlobSha256: null,
      payloadAfterPath: "trip/Tasks/first.md",
      payloadAfterBlobSha256: "b".repeat(64),
      payloadAfterContentKind: "text",
    });
    append("moment.append", artifact, 1);
    expect(current()).toEqual([
      { path: "trip/Tasks/first.md", blob_sha256: "b".repeat(64), content_kind: "text" },
    ]);
    expect(filterOpForShare(selector, "moment.append", artifact).allowed).toBe(true);
  } finally {
    db.close();
  }
});

function largeFileHome() {
  const db = new DatabaseSync(":memory:");
  const storageDb = db as unknown as SqliteDb;
  initializeSyncRelaySchema(storageDb);
  db.prepare(
    "INSERT INTO sync_relay_workspaces(workspace_id,owner_user_id,created_at_ms) VALUES (?,?,?)",
  ).run("ws", "owner", 1);
  const statements = currentFileStatements(storageDb);
  const moment = db.prepare(OBJECT_MOMENT_INSERT_SQL);
  let sequence = 0;
  const append = (opKind: string, payload: Record<string, unknown>) => {
    const json = JSON.stringify(payload);
    const row = db
      .prepare(
        "INSERT INTO sync_relay_log(workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms) VALUES (?,?,?,?,?,?)",
      )
      .run("ws", "origin", sequence, opKind, json, sequence);
    sequence += 1;
    const relaySeq = Number(row.lastInsertRowid);
    const made = opKind === "moment.append" ? objectMomentFromMomentPayload(json) : null;
    if (made)
      moment.run(
        "ws",
        made.objectId,
        relaySeq,
        made.momentId,
        made.versionId,
        made.path,
        made.blobSha256,
        made.contentKind,
        made.byteLength,
        made.recordedAtMs,
      );
    applyCurrentFileOp(statements, "ws", opKind, json, relaySeq);
  };
  type State = { id: string; path: string; sha: string } | null;
  const change = (
    id: string,
    before: State,
    after: { path: string; sha: string } | null,
    more: Record<string, unknown> = {},
  ) => {
    append("moment.append", {
      objectId: "film",
      momentId: id,
      versionId: "main",
      operation: !after ? "delete" : before && before.path !== after.path ? "rename" : "write",
      path: (after ?? before)?.path,
      payloadBeforePath: before?.path ?? null,
      payloadBeforeBlobSha256: before?.sha ?? null,
      payloadAfterPath: (after ?? before)?.path,
      payloadAfterBlobSha256: (after ?? before)?.sha,
      payloadAfterContentKind: "binary",
      beforeLatestMomentId: before?.id ?? null,
      recordedAtMs: sequence,
      byteLength: 1,
      ...more,
    });
    return after && { id, ...after };
  };
  const files = (versionId = "main") =>
    db
      .prepare(
        "SELECT path, substr(blob_sha256,1,1) AS sha FROM sync_relay_current_files WHERE workspace_id='ws' AND version_id=? ORDER BY path",
      )
      .all(versionId)
      .map((row) => `${row.path}=${row.sha}`);
  return { db, append, change, files };
}
const sha = (letter: string) => letter.repeat(64);

it("replaces whichever side is current with the answer to a question about a large file", () => {
  for (const kept of ["first", "second", "deleted"] as const) {
    for (const startsFrom of ["first", "second"] as const) {
      const home = largeFileHome();
      try {
        const start = home.change("m0", null, { path: "film.mov", sha: sha("a") });
        // Two computers change the same file. The second change is outdated.
        const first = home.change("m1", start, { path: "film.mov", sha: sha("b") });
        const second = home.change("m2", start, { path: "cut.mov", sha: sha("c") });
        expect(home.files()).toEqual(["film.mov=b"]);
        const [before, other] = startsFrom === "first" ? [first, second] : [second, first];
        const answer = { first, second, deleted: null }[kept];
        home.change("m3", before, answer, { answersMomentId: other!.id });
        expect(home.files()).toEqual(
          { first: ["film.mov=b"], second: ["cut.mov=c"], deleted: [] }[kept],
        );
      } finally {
        home.db.close();
      }
    }
  }
});

it("leaves a large file alone when the answer is about files it has moved on from", () => {
  const home = largeFileHome();
  try {
    const start = home.change("m0", null, { path: "film.mov", sha: sha("a") });
    const first = home.change("m1", start, { path: "film.mov", sha: sha("b") });
    const second = home.change("m2", start, { path: "film.mov", sha: sha("c") });
    home.change("m3", first, { path: "film.mov", sha: sha("d") });
    home.change("m4", second, { path: "film.mov", sha: sha("c") }, { answersMomentId: "m1" });
    expect(home.files()).toEqual(["film.mov=d"]);
  } finally {
    home.db.close();
  }
});

it("does not put an answer over another file", () => {
  const home = largeFileHome();
  try {
    const start = home.change("m0", null, { path: "film.mov", sha: sha("a") });
    const first = home.change("m1", start, { path: "film.mov", sha: sha("b") });
    const second = home.change("m2", start, { path: "cut.mov", sha: sha("c") });
    home.change("n0", null, { path: "cut.mov", sha: sha("e") }, { objectId: "other" });
    home.change("m3", first, second, { answersMomentId: "m2" });
    expect(home.files()).toEqual(["cut.mov=e", "film.mov=b"]);
  } finally {
    home.db.close();
  }
});

it("lists no file a version keeps only for merging", () => {
  const home = largeFileHome();
  try {
    const row = (path: string, letter: string) => ({
      objectId: path,
      path,
      blobSha256: sha(letter),
      contentKind: "binary",
    });
    home.append("version.create", {
      versionId: "draft",
      forkSnapshots: [row("film.mov", "a"), { ...row("old.mov", "b"), forkBaseOnly: true }],
    });
    expect(home.files("draft")).toEqual(["film.mov=a"]);
    const log = home.db.prepare("SELECT relay_seq,payload_json FROM sync_relay_log").get()!;
    const relaySeq = Number(log.relay_seq);
    indexWorkReferenceSnapshot(
      home.db as unknown as SqliteDb,
      "ws",
      String(log.payload_json),
      relaySeq,
    );
    expect(
      home.db.prepare("SELECT path FROM sync_relay_work_reference_snapshot_objects").all(),
    ).toEqual([{ path: "film.mov" }]);
  } finally {
    home.db.close();
  }
});
