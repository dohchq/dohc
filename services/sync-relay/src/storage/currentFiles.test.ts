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
  REFUSED_CHANGE_INSERT_SQL,
} from "./currentFiles";
import type { StorageContext } from "./context";
import { createLargeFileTables } from "./fileLayouts";
import { createLargeFiles, recordLargeFileChangeInTransaction } from "./largeFiles";
import { initializeSyncRelaySchema } from "./schema";
import type { SqliteDb } from "./types";
import { indexWorkReferenceSnapshot } from "./workReferenceSchema";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

const largeFilesOf = (db: SqliteDb) => createLargeFiles({ db } as StorageContext, true);

it("maintains and backfills record identities across edits, deletes, and a UTF-8 prefix boundary", () => {
  using db = new DatabaseSync(":memory:");
  const storageDb = db as unknown as SqliteDb;
  initializeSyncRelaySchema(storageDb);
  db.prepare(
    "INSERT INTO sync_relay_workspaces(workspace_id,owner_user_id,created_at_ms) VALUES (?,?,?)",
  ).run("ws", "owner", 1);
  const statements = currentFileStatements(storageDb);
  const path = "Tasks/🚀 One.md";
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
      path,
      payloadBeforePath: sequence > 1 ? path : null,
      payloadBeforeBlobSha256: sequence > 1 ? (sequence - 1).toString().repeat(64) : null,
      payloadAfterPath: path,
      payloadAfterBlobSha256: hash,
      payloadAfterContentKind: "text",
    });
    const row = db
      .prepare(
        "INSERT INTO sync_relay_log(workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms) VALUES (?,?,?,?,?,?)",
      )
      .run("ws", "owner", sequence, "moment.append", payload, sequence);
    applyCurrentFileOp(
      statements,
      "ws",
      "moment.append",
      payload,
      Number(row.lastInsertRowid),
      largeFilesOf(storageDb),
    );
  };
  const ids = () => db.prepare("SELECT record_id FROM sync_relay_current_record_ids").all();
  put("rec_aaaaaaaaaaaaaaaaaaaaaaaaaa");
  expect(ids()).toEqual([]);
  // Records can arrive first. A name beginning outside the BMP still belongs to this folder.
  const schema = JSON.stringify({
    objectId: "schema",
    versionId: "main",
    operation: "write",
    path: "Tasks/collection.yaml",
    payloadAfterPath: "Tasks/collection.yaml",
    payloadAfterBlobSha256: "f".repeat(64),
    payloadAfterContentKind: "text",
  });
  const schemaRow = db
    .prepare(
      "INSERT INTO sync_relay_log(workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms) VALUES(?,?,?,?,?,?)",
    )
    .run("ws", "schema", 0, "moment.append", schema, 1);
  applyCurrentFileOp(
    statements,
    "ws",
    "moment.append",
    schema,
    Number(schemaRow.lastInsertRowid),
    largeFilesOf(storageDb),
  );
  expect(ids()).toEqual([{ record_id: "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa" }]);
  // An existing relay has already run v1 but missed this record when the
  // manifest arrived later. Repair it without rerunning the original migration.
  db.exec(
    "DELETE FROM sync_relay_current_record_ids; DELETE FROM sync_relay_migrations WHERE migration_id='current-record-identities-unicode-v2'",
  );
  initializeCurrentFileKeySchema(storageDb);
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
      path,
      payloadBeforePath: path,
      payloadBeforeBlobSha256: "2".repeat(64),
    }),
    3,
    largeFilesOf(storageDb),
  );
  expect(ids()).toEqual([]);
});

it("discovers a retained document from its enrolled file artifact and admits it to named-share replay", () => {
  using home = largeFileHome();
  const { db, append } = home;
  const selector = { paths: ["trip"], versionId: null, access: "edit" as const };
  const base = {
    versionId: "main",
    objectId: "record-object",
    path: "trip/Tasks/first.md",
    contentKind: "richdoc",
    isBaseState: true,
    lineageClaimId: "a".repeat(64),
    updateBlobSha256: "a".repeat(64),
  };
  append("ydoc.update", base);
  const query = currentFileStateQuery(selector.paths);
  const current = () =>
    db.prepare(query.sql).all("ws", "main", 0, 100, ...query.selectorParams, 10);
  expect(current()).toEqual([]);
  expect(filterOpForShare(selector, "ydoc.update", JSON.stringify(base)).allowed).toBe(false);

  const artifact = {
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
  };
  append("moment.append", artifact);
  expect(current()).toEqual([
    { path: "trip/Tasks/first.md", blob_sha256: "b".repeat(64), content_kind: "text" },
  ]);
  expect(filterOpForShare(selector, "moment.append", JSON.stringify(artifact)).allowed).toBe(true);
});

function largeFileHome(
  replacesStoredFile = (_opKind: string, _payload: Record<string, unknown>) => false,
) {
  const db = new DatabaseSync(":memory:");
  const storageDb = db as unknown as SqliteDb;
  initializeSyncRelaySchema(storageDb);
  db.prepare(
    "INSERT INTO sync_relay_workspaces(workspace_id,owner_user_id,created_at_ms) VALUES (?,?,?)",
  ).run("ws", "owner", 1);
  db.exec("BEGIN");
  createLargeFileTables(storageDb);
  db.exec("INSERT INTO sync_relay_large_file_objects VALUES ('ws','film'); COMMIT");
  const statements = currentFileStatements(storageDb);
  const largeFiles = largeFilesOf(storageDb);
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
    if (opKind === "version.create") indexWorkReferenceSnapshot(storageDb, "ws", json, relaySeq);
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
    const did = applyCurrentFileOp(statements, "ws", opKind, json, relaySeq, largeFiles, () =>
      replacesStoredFile(opKind, payload),
    );
    if (did?.large) recordLargeFileChangeInTransaction(storageDb, relaySeq, did.large);
    if (did?.refused) db.prepare(REFUSED_CHANGE_INSERT_SQL).run(relaySeq);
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
    return after && { ...after, id };
  };
  const files = (versionId = "main") =>
    db
      .prepare(
        "SELECT path, substr(blob_sha256,1,1) AS sha FROM sync_relay_current_files WHERE workspace_id='ws' AND version_id=? ORDER BY path",
      )
      .all(versionId)
      .map((row) => `${row.path}=${row.sha}`);
  return { db, append, change, files, [Symbol.dispose]: () => db.close() };
}
const sha = (letter: string) => letter.repeat(64);

it("skips matching record IDs but repairs missing and stale entries on a schema edit", () => {
  using home = largeFileHome();
  const { db, change } = home;
  const id = "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa";
  const other = "rec_bbbbbbbbbbbbbbbbbbbbbbbbbb";
  const schema = { path: "Tasks/collection.yaml", sha: sha("a") };
  const text = { payloadAfterContentKind: "text" };
  const before = change("schema", null, schema, { ...text, objectId: "schema" });
  const record = (name: string, hash: string, fields: string) => {
    const content = Buffer.from(`---\n${fields}\n---\n`);
    db.prepare(
      "INSERT INTO sync_relay_blobs(workspace_id,sha256,byte_length,content) VALUES (?,?,?,?)",
    ).run("ws", hash, content.length, content);
    change(name, null, { path: `Tasks/${name}.md`, sha: hash }, { ...text, objectId: name });
  };
  record("indexed", sha("b"), `id: ${id}`);
  record("missing", sha("c"), `id: ${id}\nTitle: Duplicate`);
  record("stale", sha("d"), `id: ${other}\nRelated: ${id}`);
  // Even an exact line match is insufficient if the damaged entry is YAML syntax.
  const block = ">-".padEnd(30);
  record("block", sha("e"), `id: ${block}\n  ${other}`);
  db.exec(`DELETE FROM sync_relay_current_record_ids WHERE path='Tasks/missing.md';
    UPDATE sync_relay_current_record_ids SET record_id='${id}' WHERE path='Tasks/stale.md';
    UPDATE sync_relay_current_record_ids SET record_id='${block}' WHERE path='Tasks/block.md'`);

  const { records } = currentFileStatements(db as unknown as SqliteDb);
  expect(
    Array.from(
      records.iterate("ws", "main", "Tasks/", "Tasks0", "Tasks/"),
      (row) => row.path,
    ).sort(),
  ).toEqual(["Tasks/block.md", "Tasks/missing.md", "Tasks/stale.md"]);
  change("edit", before, { ...schema, sha: sha("f") }, { ...text, objectId: "schema" });
  expect(
    db.prepare("SELECT path,record_id FROM sync_relay_current_record_ids ORDER BY path").all(),
  ).toEqual([
    { path: "Tasks/block.md", record_id: other },
    { path: "Tasks/indexed.md", record_id: id },
    { path: "Tasks/missing.md", record_id: id },
    { path: "Tasks/stale.md", record_id: other },
  ]);
});

it("seeks a single root and its descendants without walking prefix siblings", () => {
  using home = largeFileHome();
  const root = "Docs/é";
  for (const suffix of ["", "-old", ".md", "/🚀.md", "/a/b", "0", "1"]) {
    const path = root + suffix;
    home.change(path, null, { path, sha: sha("a") }, { objectId: path });
  }
  const { sql, selectorParams } = currentFileStateQuery([root]);
  const params = ["ws", "main", 0, 100, ...selectorParams];
  const plan = home.db
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...params, 2)
    .map((row) => row.detail)
    .join("\n");
  expect(plan).toContain("path=?");
  expect(plan).toContain("path>? AND path<?");
  expect(plan).not.toContain("TEMP B-TREE");
  const query = home.db.prepare(sql);
  const paths = (limit: number) => query.all(...params, limit).map((row) => row.path);
  expect(paths(2)).toEqual([root, "Docs/é/a/b"]);
  expect(paths(10)).toEqual([root, "Docs/é/a/b", "Docs/é/🚀.md"]);
});

it("replaces whichever side is current with the answer to a question about a large file", () => {
  for (const kept of ["first", "second", "deleted"] as const) {
    for (const startsFrom of ["first", "second"] as const) {
      using home = largeFileHome();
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
    }
  }
});

it("takes an edit of text by the rules for text, also where another version has the file large", () => {
  using home = largeFileHome((_, payload) => payload.momentId === "m2");
  const text = { payloadAfterContentKind: "text" };
  const start = home.change("m0", null, { path: "note.txt", sha: sha("a") }, text);
  home.change("m1", start, { path: "note.txt", sha: sha("b") }, text);
  // Two computers edited it at once. The server takes the edit that may replace a note.
  const second = home.change("m2", start, { path: "note.txt", sha: sha("c") }, text);
  expect(home.files()).toEqual(["note.txt=c"]);
  home.change("m3", start, { path: "note.txt", sha: sha("d") }, text);
  expect(home.files()).toEqual(["note.txt=c"]);
  home.change("m4", second, { path: "note.txt", sha: sha("e") }, text);
  expect(home.files()).toEqual(["note.txt=e"]);
});

it("lists the text of a once large file as it lists any note", () => {
  const start = { path: "old.md", sha: sha("a") };
  const moved = { path: "new.md", sha: sha("a") };
  const late = { path: "old.md", sha: sha("b") };
  // One computer renames the note while another edits it, and then someone keeps
  // the old name, the new one or neither and goes on from there.
  const goesOn = [
    [late, { path: "old.md", sha: sha("c") }, null],
    [moved, { path: "new.md", sha: sha("c") }, { path: "last.md", sha: sha("c") }],
    [late, { path: "last.md", sha: sha("b") }, { path: "last.md", sha: sha("d") }],
    [moved, null],
  ];
  for (const versionId of ["main", "draft"]) {
    for (const replaces of [true, false]) {
      for (const first of [moved, late]) {
        for (const [from, ...changes] of goesOn) {
          const [once, never] = ["film", "note"].map((objectId) => {
            using home = largeFileHome(() => replaces);
            const more = { payloadAfterContentKind: "text", versionId, objectId };
            const begun = home.change("m0", null, start, more);
            const sides = [first, first === moved ? late : moved].map((side, index) =>
              home.change(`side${index}`, begun, side, more),
            );
            let last = sides.find((side) => side?.sha === from?.sha) ?? null;
            const listed = [home.files(versionId)];
            for (const [index, next] of changes.entries()) {
              last = home.change(`next${index}`, last, next, more);
              listed.push(home.files(versionId));
            }
            return listed;
          });
          expect(once).toEqual(never);
        }
      }
    }
  }
});

it("takes a note that was once large no further than any note after a refused move", () => {
  const [once, never] = ["film", "note"].map((objectId) => {
    using home = largeFileHome();
    const text = { payloadBeforeContentKind: "text", payloadAfterContentKind: "text" };
    const begun = { path: "private/a.md", sha: sha("a") };
    const start = home.change("m0", null, begun, { ...text, objectId });
    const other = { ...text, objectId: "other" };
    home.change("m1", null, { path: "private/b.md", sha: sha("b") }, other);
    const refused = { path: "private/b.md", sha: sha("a") };
    const moved = home.change("m2", start, refused, { ...text, objectId });
    home.change("m3", moved, { path: "shared/c.md", sha: sha("a") }, { ...text, objectId });
    return home.files();
  });
  expect(once).toEqual(["private/a.md=a", "private/b.md=b"]);
  expect(never).toEqual(once);
});

it("leaves a note alone when one that was once large was refused its name", () => {
  for (const next of ["edited", "moved", "deleted"] as const) {
    using home = largeFileHome();
    const text = { payloadBeforeContentKind: "text", payloadAfterContentKind: "text" };
    const start = home.change("m0", null, { path: "a.md", sha: sha("a") }, text);
    const other = { ...text, objectId: "other" };
    home.change("n0", null, { path: "b.md", sha: sha("a") }, other);
    const refused = home.change("m1", start, { path: "b.md", sha: sha("a") }, text);
    const edited = { path: "b.md", sha: sha("b") };
    const moved = { path: "c.md", sha: sha("a") };
    home.change("m2", refused, { edited, moved, deleted: null }[next], text);
    expect(home.files()).toEqual(["a.md=a", "b.md=a"]);
  }
});

it("deletes a note that was once large where a version began with it", () => {
  using home = largeFileHome();
  const text = { ...copy, payloadBeforeContentKind: "text", payloadAfterContentKind: "text" };
  const film = { ...forkRow("film", "a.md"), contentKind: "text" };
  home.append("version.create", { ...copy, forkSnapshots: [film] });
  const start = { id: "film-0", path: "a.md", sha: sha("a") };
  const other = { ...text, objectId: "other" };
  const taken = home.change("n0", null, { path: "b.md", sha: sha("b") }, other);
  const refused = home.change("m1", start, { path: "b.md", sha: sha("a") }, text);
  home.change("n1", taken, null, other);
  const edited = home.change("m2", refused, { path: "b.md", sha: sha("c") }, text);
  expect(home.files("copy")).toEqual(["a.md=a", "b.md=c"]);
  home.change("m3", start, null, text);
  home.change("m4", edited, null, text);
  expect(home.files("copy")).toEqual([]);
});

it("never lists a large file under two names, whichever computer renamed it first", () => {
  for (const kept of ["cut", "end", "deleted"] as const) {
    using home = largeFileHome();
    const start = home.change("m0", null, { path: "film.mov", sha: sha("a") });
    const cut = home.change("m1", start, { path: "cut.mov", sha: sha("b") });
    const end = home.change("m2", start, { path: "end.mov", sha: sha("c") });
    home.change("m3", start, { path: "film.mov", sha: sha("d") });
    home.change("m4", null, { path: "new.mov", sha: sha("e") });
    expect(home.files()).toEqual(["cut.mov=b"]);
    home.change("m5", end, { cut, end, deleted: null }[kept], { answersMomentId: "m1" });
    expect(home.files()).toEqual({ cut: ["cut.mov=b"], end: ["end.mov=c"], deleted: [] }[kept]);
  }
});

it("takes two answers when three computers changed a large file at once", () => {
  using home = largeFileHome();
  const start = home.change("m0", null, { path: "film.mov", sha: sha("a") });
  home.change("m1", start, { path: "film.mov", sha: sha("b") });
  const second = home.change("m2", start, { path: "cut.mov", sha: sha("c") });
  home.change("m3", start, { path: "end.mov", sha: sha("d") });
  // Nobody chose between these two and the one that is current.
  const chosen = home.change("m4", second, second, { answersMomentId: "m3" });
  expect(home.files()).toEqual(["film.mov=b"]);
  home.change("m5", chosen, chosen, { answersMomentId: "m1" });
  expect(home.files()).toEqual(["cut.mov=c"]);
});

it("goes on from a change to a large file whose name was taken when it came", () => {
  using home = largeFileHome();
  const start = home.change("m0", null, { path: "film.mov", sha: sha("a") });
  const other = home.change("n0", null, { path: "cut.mov", sha: sha("b") }, { objectId: "other" });
  const moved = home.change("m1", start, { path: "cut.mov", sha: sha("b") });
  expect(home.files()).toEqual(["cut.mov=b", "film.mov=a"]);
  // The same content under the same name is still another file.
  home.change("m2", moved, null);
  expect(home.files()).toEqual(["cut.mov=b"]);
  home.change("m3", moved, null);
  expect(home.files()).toEqual(["cut.mov=b"]);
  home.change("n1", other, null, { objectId: "other" });
  expect(home.files()).toEqual([]);
});

it("leaves a large file as it is when an answer can't take its name, then goes on from it", () => {
  using home = largeFileHome();
  const start = home.change("m0", null, { path: "film.mov", sha: sha("a") });
  home.change("m1", start, { path: "film.mov", sha: sha("b") });
  const second = home.change("m2", start, { path: "cut.mov", sha: sha("c") });
  const other = { objectId: "other" };
  const note = home.change("n0", null, { path: "cut.mov", sha: sha("e") }, other);
  const chosen = home.change("m3", second, second, { answersMomentId: "m1" });
  expect(home.files()).toEqual(["cut.mov=e", "film.mov=b"]);
  home.change("m4", chosen, chosen, { path: "../cut.mov", payloadAfterPath: "../cut.mov" });
  expect(home.files()).toEqual(["cut.mov=e", "film.mov=b"]);

  home.change("n1", note, null, other);
  home.change("m5", chosen, { path: "cut.mov", sha: sha("d") });
  expect(home.files()).toEqual(["cut.mov=d"]);
});

const forkRow = (objectId: string, path: string) => ({
  objectId,
  path,
  blobSha256: sha("a"),
  contentKind: "binary",
  latestMomentId: `${objectId}-0`,
});
/** A version that began with these files, and what each is there. */
function versionOf(home: ReturnType<typeof largeFileHome>, files: Record<string, string>) {
  const forkSnapshots = Object.entries(files).map(([id, path]) => forkRow(id, path));
  home.append("version.create", { versionId: "copy", forkSnapshots });
  return (objectId: string) => ({ id: `${objectId}-0`, path: files[objectId]!, sha: sha("a") });
}
const copy = { versionId: "copy" };

it("takes the first change to a large file that a version began with", () => {
  using home = largeFileHome();
  const start = versionOf(home, { film: "film.mov" })("film");
  home.change("c1", start, { path: "cut.mov", sha: sha("b") }, copy);
  expect(home.files("copy")).toEqual(["cut.mov=b"]);
  expect(home.files()).toEqual([]);
});

it("goes on from an outdated change to a large file that a version began with", () => {
  using home = largeFileHome();
  const start = versionOf(home, { film: "film.mov" })("film");
  const other = { ...copy, objectId: "other" };
  const cut = home.change("n0", null, { path: "cut.mov", sha: sha("b") }, other);
  const moved = home.change("m1", start, { path: "cut.mov", sha: sha("a") }, copy);
  home.change("n1", cut, null, other);
  expect(home.files("copy")).toEqual(["film.mov=a"]);
  home.change("m2", moved, { path: "cut.mov", sha: sha("c") }, copy);
  expect(home.files("copy")).toEqual(["cut.mov=c"]);
});

it("removes no other file that a version began with", () => {
  using home = largeFileHome();
  const start = versionOf(home, { film: "film.mov", other: "cut.mov" })("film");
  home.change("m1", start, null, copy);
  const moved = home.change("m2", start, { path: "cut.mov", sha: sha("a") }, copy);
  home.change("m3", moved, null, { ...copy, answersMomentId: "m1" });
  expect(home.files("copy")).toEqual(["cut.mov=a"]);
});

it("removes no other file that a version was given again", () => {
  using home = largeFileHome();
  const files = { film: "film.mov", other: "cut.mov" };
  const begun = versionOf(home, files);
  home.change("n1", begun("other"), null, { ...copy, objectId: "other" });
  expect(home.files("copy")).toEqual(["film.mov=a"]);
  versionOf(home, files);
  expect(home.files("copy")).toEqual(["cut.mov=a", "film.mov=a"]);
  home.change("m1", begun("film"), null, copy);
  const moved = home.change("m2", begun("film"), { path: "cut.mov", sha: sha("a") }, copy);
  home.change("m3", moved, null, { ...copy, answersMomentId: "m1" });
  expect(home.files("copy")).toEqual(["cut.mov=a"]);
});

it("takes the large file a version began with once, though two computers send it", () => {
  for (const after of [{ path: "cut.mov", sha: sha("b") }, null]) {
    using home = largeFileHome();
    versionOf(home, { other: "other.mov" });
    const late = { versionId: "copy", forkSnapshots: [forkRow("film", "film.mov")] };
    home.append("version.create", late);
    home.append("version.create", late);
    home.change("m1", { id: "film-0", path: "film.mov", sha: sha("a") }, after, copy);
    home.append("version.create", late);
    expect(home.files("copy")).toEqual(after ? ["cut.mov=b", "other.mov=a"] : ["other.mov=a"]);
  }
});

it("does not list a large file again where the version has moved on from it", () => {
  using home = largeFileHome();
  const film = forkRow("film", "film.mov");
  const movedOn = { versionId: "copy", forkSnapshots: [{ ...film, forkBaseOnly: true }] };
  home.append("version.create", movedOn);
  const start = { id: "film-0", path: "film.mov", sha: sha("a") };
  home.change("m1", start, { path: "cut.mov", sha: sha("b") }, copy);
  const late = { versionId: "copy", forkSnapshots: [film] };
  home.append("version.create", late);
  expect(home.files("copy")).toEqual(["cut.mov=b"]);
});

it("takes a new file that comes with one a version already began with", () => {
  using home = largeFileHome();
  versionOf(home, { film: "film.mov" });
  const forkSnapshots = [forkRow("film", "film.mov"), forkRow("other", "other.mov")];
  home.append("version.create", { versionId: "copy", forkSnapshots });
  expect(home.files("copy")).toEqual(["film.mov=a", "other.mov=a"]);
});

it("takes a large file that comes after a change to it that had no effect", () => {
  // Another file has the name the change moves it to, or the one it moves it from.
  for (const taken of ["cut.mov", "film.mov"]) {
    using home = largeFileHome();
    const about = { ...copy, objectId: "other" };
    const other = home.change("n0", null, { path: taken, sha: sha("a") }, about);
    const start = { id: "film-0", path: "film.mov", sha: sha("a") };
    const moved = home.change("m1", start, { path: "cut.mov", sha: sha("b") }, copy);
    expect(home.files("copy")).toEqual([`${taken}=a`]);
    home.change("n1", other, { path: "other.mov", sha: sha("a") }, about);
    versionOf(home, { film: "film.mov" });
    expect(home.files("copy")).toEqual(["film.mov=a", "other.mov=a"]);
    // What follows the change that had no effect follows the file too.
    home.change("m2", moved, { path: "cut.mov", sha: sha("c") }, copy);
    expect(home.files("copy")).toEqual(["cut.mov=c", "other.mov=a"]);
  }
});

it("takes no large file that was deleted before it came", () => {
  for (const nameTaken of [false, true]) {
    using home = largeFileHome();
    const about = { ...copy, objectId: "other" };
    const after = { path: "film.mov", sha: sha("a") };
    const other = nameTaken ? home.change("n0", null, after, about) : null;
    home.change("m1", { id: "film-0", path: "film.mov", sha: sha("b") }, null, copy);
    if (other) home.change("n1", other, null, about);
    versionOf(home, { film: "film.mov" });
    expect(home.files("copy")).toEqual([]);
  }
});

it("reads what a version began with only from the version", () => {
  using home = largeFileHome();
  const start = versionOf(home, { film: "film.mov" })("film");
  home.change("m1", start, null, copy);
  const forkSnapshots = [forkRow("film", "film.mov")];
  const other = { ...copy, objectId: "other", forkSnapshots };
  home.change("n1", null, { path: "film.mov", sha: sha("a") }, other);
  home.change("m2", start, null, copy);
  expect(home.files("copy")).toEqual(["film.mov=a"]);
});

it("does not let a version begin with two files at one name", () => {
  using home = largeFileHome();
  const other = versionOf(home, { other: "film.mov" })("other");
  home.change("n1", other, null, { ...copy, objectId: "other" });
  const start = versionOf(home, { film: "film.mov" })("film");
  expect(home.files("copy")).toEqual([]);
  home.change("m1", start, { path: "cut.mov", sha: sha("b") }, copy);
  expect(home.files("copy")).toEqual(["cut.mov=b"]);
});

it("takes a large file once from a version that names it twice", () => {
  using home = largeFileHome();
  const forkSnapshots = [forkRow("film", "film.mov"), forkRow("film", "cut.mov")];
  home.append("version.create", { versionId: "copy", forkSnapshots });
  expect(home.files("copy")).toEqual(["film.mov=a"]);
});

it("counts only the first name a version gives a large file, free or not", () => {
  using home = largeFileHome();
  home.change("n1", null, { path: "used.mov", sha: sha("b") }, { ...copy, objectId: "other" });
  const forkSnapshots = [forkRow("film", "used.mov"), forkRow("film", "film.mov")];
  home.append("version.create", { ...copy, forkSnapshots });
  expect(home.files("copy")).toEqual(["used.mov=b"]);
  home.change("m1", null, { path: "end.mov", sha: sha("c") }, copy);
  expect(home.files("copy")).toEqual(["end.mov=c", "used.mov=b"]);
});

it("takes a large file only at a name that no earlier file in the version claims", () => {
  const other = { ...copy, objectId: "other" };
  const used = { path: "used.mov", sha: sha("b") };
  const starts = [
    // The other file is named twice, and its first name is in use.
    {
      before: (home: ReturnType<typeof largeFileHome>) => versionOf(home, { third: "used.mov" }),
      rows: [forkRow("other", "used.mov"), forkRow("other", "film.mov")],
      takes: ["film.mov=a"],
    },
    // The version had the other file before.
    {
      before: (home: ReturnType<typeof largeFileHome>) => home.change("n1", null, used, other),
      rows: [forkRow("other", "film.mov")],
    },
    // The other file comes without content.
    { before: () => {}, rows: [{ ...forkRow("other", "film.mov"), blobSha256: undefined }] },
  ];
  for (const { before, rows, takes = [] } of starts) {
    using home = largeFileHome();
    home.db.exec("INSERT INTO sync_relay_large_file_objects VALUES ('ws','other')");
    before(home);
    const listed = [...takes, ...home.files("copy")];
    home.append("version.create", {
      ...copy,
      forkSnapshots: [...rows, forkRow("film", "film.mov")],
    });
    expect(home.files("copy")).toEqual(listed);
    // It can still come, and has one name.
    home.change("m1", null, { path: "end.mov", sha: sha("c") }, copy);
    expect(home.files("copy")).toEqual(["end.mov=c", ...listed]);
  }
});

it("takes a large file whose first entry in a version has no name", () => {
  using home = largeFileHome();
  const forkSnapshots = [{ objectId: "film" }, forkRow("film", "film.mov")];
  home.append("version.create", { ...copy, forkSnapshots });
  expect(home.files("copy")).toEqual(["film.mov=a"]);
  const start = { id: "film-0", path: "film.mov", sha: sha("a") };
  home.change("m1", start, { path: "cut.mov", sha: sha("b") }, copy);
  expect(home.files("copy")).toEqual(["cut.mov=b"]);
});

it("keeps the file it took of two at one name when the other became large since", () => {
  using home = largeFileHome();
  const clip = { ...copy, objectId: "clip" };
  const start = { id: "clip-0", path: "film.mov", sha: sha("a") };
  const begin = (...ids: string[]) => {
    const forkSnapshots = ids.map((id) => forkRow(id, "film.mov"));
    home.append("version.create", { ...copy, forkSnapshots });
  };
  begin("clip");
  home.change("m1", start, null, clip);
  begin("other", "clip");
  home.db.exec("INSERT INTO sync_relay_large_file_objects VALUES ('ws','clip')");
  home.change("m2", start, null, { ...clip, answersMomentId: "m1" });
  expect(home.files("copy")).toEqual(["film.mov=a"]);
});

it("does not take another file for the one a version began with", () => {
  using home = largeFileHome();
  const start = versionOf(home, { film: "film.mov" })("film");
  const moved = home.change("m1", start, { path: "cut.mov", sha: sha("a") }, copy);
  home.change("m2", moved, null, copy);
  const other = { ...copy, objectId: "other" };
  home.change("n1", null, { path: "film.mov", sha: sha("a") }, other);
  home.change("m3", moved, { path: "cut.mov", sha: sha("b") }, copy);
  expect(home.files("copy")).toEqual(["cut.mov=b", "film.mov=a"]);
});

it("begins a version with a large file once, whatever its name was the second time", () => {
  using home = largeFileHome();
  const start = versionOf(home, { film: "film.mov" })("film");
  versionOf(home, { film: "cut.mov" });
  expect(home.files("copy")).toEqual(["film.mov=a"]);
  // Read again after a change, the version still began with the file.
  home.change("m1", start, { path: "end.mov", sha: sha("b") }, copy);
  const taken = (relaySeq: number) =>
    largeFilesOf(home.db as unknown as SqliteDb).takenSnapshots(relaySeq, [
      forkRow("film", "film.mov"),
    ]).length;
  expect([taken(1), taken(2)]).toEqual([1, 0]);
});

it("keeps another file where a version sent again names a large one", () => {
  using home = largeFileHome();
  const start = versionOf(home, { film: "film.mov" })("film");
  home.change("m1", start, null, copy);
  versionOf(home, { other: "film.mov", film: "film.mov" });
  expect(home.files("copy")).toEqual(["film.mov=a"]);
  home.change("m2", start, null, { ...copy, answersMomentId: "m1" });
  expect(home.files("copy")).toEqual(["film.mov=a"]);
});

it("takes the large file a version began with after a change that says no path", () => {
  using home = largeFileHome();
  const nowhere = { ...copy, path: null, payloadAfterPath: null };
  home.change("m1", null, { path: "cut.mov", sha: sha("b") }, nowhere);
  versionOf(home, { film: "film.mov" });
  expect(home.files("copy")).toEqual(["film.mov=a"]);
});

it("shares only the file a version took of two at one name", () => {
  using home = largeFileHome();
  home.db.exec("INSERT INTO sync_relay_large_file_objects VALUES ('ws','clip')");
  const rows = [forkRow("film", "film.mov"), forkRow("clip", "film.mov")];
  home.append("version.create", { ...copy, forkSnapshots: rows });
  const largeFiles = largeFilesOf(home.db as unknown as SqliteDb);
  expect(largeFiles.takenSnapshots(1, rows)).toEqual([rows[0]]);
});

it("saves a deleted large file again after a later file began at its first name", () => {
  using home = largeFileHome();
  home.change("m1", versionOf(home, { film: "film.mov" })("film"), null, copy);
  versionOf(home, { other: "film.mov" });
  home.change("m2", null, { path: "cut.mov", sha: sha("b") }, copy);
  expect(home.files("copy")).toEqual(["cut.mov=b", "film.mov=a"]);
});

it("takes no change to a large file that no computer could take", () => {
  using home = largeFileHome();
  const start = versionOf(home, { film: "film.mov", other: "cut.mov" })("film");
  const moved = home.change("m1", start, { path: "cut.mov", sha: sha("a") }, copy);
  const other = { ...copy, objectId: "other" };
  home.change("n1", { id: "other-0", path: "cut.mov", sha: sha("a") }, null, other);
  const end = { path: "end.mov", sha: sha("b") };
  home.change("m2", start, end, { ...copy, recordedAtMs: undefined });
  expect(home.files("copy")).toEqual(["film.mov=a"]);
  home.change("m3", moved, moved, { ...copy, answersMomentId: "m2" });
  expect(home.files("copy")).toEqual(["cut.mov=a"]);
});

it("removes no file that has no id", () => {
  using home = largeFileHome();
  const { objectId: _, ...unnamed } = forkRow("other", "cut.mov");
  const forkSnapshots = [forkRow("film", "film.mov"), unnamed];
  home.append("version.create", { versionId: "copy", forkSnapshots });
  const start = { id: "film-0", path: "film.mov", sha: sha("a") };
  home.change("m1", start, null, copy);
  home.change("m2", { ...start, path: "cut.mov" }, null, { ...copy, answersMomentId: "m1" });
  expect(home.files("copy")).toEqual(["cut.mov=a"]);
});

it("goes on from a large file next to a damaged one in its version", () => {
  using home = largeFileHome();
  const film = forkRow("film", "film.mov");
  const merging = { ...film, latestMomentId: "older", forkBaseOnly: true };
  const forkSnapshots = ["note", null, merging, film];
  home.append("version.create", { versionId: "copy", forkSnapshots });
  const start = { id: "film-0", path: "film.mov", sha: sha("a") };
  // The film changed twice before this computer sent it.
  const more = { ...copy, beforeLatestMomentId: "film-0" };
  home.change("m1", { ...start, sha: sha("c") }, { path: "cut.mov", sha: sha("b") }, more);
  expect(home.files("copy")).toEqual(["cut.mov=b"]);
});

it("gives an answer no meaning for a file that was never large", () => {
  using home = largeFileHome();
  const more = { objectId: "note" };
  const start = home.change("m0", null, { path: "note.bin", sha: sha("a") }, more);
  home.change("m1", null, null, { ...more, answersMomentId: "m0", path: "elsewhere.bin" });
  home.change("m2", { ...start!, sha: sha("b") }, null, { ...more, answersMomentId: "m0" });
  expect(home.files()).toEqual(["note.bin=a"]);
});

it("finds a large file here without reading every other file", () => {
  using db = largeFileHome().db;
  const plans: string[] = [];
  const spy = {
    prepare: (sql: string) => {
      const names = sql.split("?").length === 4 ? ["ws", "film", "main"] : null;
      if (names && sql.includes("sync_relay_current_files f INDEXED"))
        plans.push(
          ...db
            .prepare(`EXPLAIN QUERY PLAN ${sql}`)
            .all(...names)
            .map((row) => String(row.detail)),
        );
      return db.prepare(sql);
    },
  };
  currentFileStatements(spy as unknown as SqliteDb);
  expect(plans.filter((step) => step.startsWith("SEARCH f "))).toHaveLength(2);
  expect(plans.filter((step) => !/^SEARCH .*=\?/u.test(step))).toEqual([]);
  expect(plans.join("\n")).toMatch(/SEARCH m USING .* AND object_id=\?\)/u);
});

it("leaves a large file alone when the answer is about files it has moved on from", () => {
  using home = largeFileHome();
  const start = home.change("m0", null, { path: "film.mov", sha: sha("a") });
  const first = home.change("m1", start, { path: "film.mov", sha: sha("b") });
  const second = home.change("m2", start, { path: "film.mov", sha: sha("c") });
  home.change("m3", first, { path: "film.mov", sha: sha("d") });
  home.change("m4", second, { path: "film.mov", sha: sha("c") }, { answersMomentId: "m1" });
  expect(home.files()).toEqual(["film.mov=d"]);
});

it("does not put an answer over another file", () => {
  using home = largeFileHome();
  const start = home.change("m0", null, { path: "film.mov", sha: sha("a") });
  const first = home.change("m1", start, { path: "film.mov", sha: sha("b") });
  const second = home.change("m2", start, { path: "cut.mov", sha: sha("c") });
  home.change("n0", null, { path: "cut.mov", sha: sha("e") }, { objectId: "other" });
  home.change("m3", first, second, { answersMomentId: "m2" });
  expect(home.files()).toEqual(["cut.mov=e", "film.mov=b"]);
});

it("lists no file a version keeps only for merging", () => {
  using home = largeFileHome();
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
  expect(
    home.db.prepare("SELECT path FROM sync_relay_work_reference_snapshot_objects").all(),
  ).toEqual([{ path: "film.mov" }]);
});
