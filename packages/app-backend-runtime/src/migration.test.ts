import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { DEFAULT_LIMITS } from "./protocol.ts";
import { authorizeMigration, verifyDatasetSchema } from "./migration.ts";

it("permits SQLite's scoped constraint check while adding a field", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(
      "CREATE TABLE items(id TEXT PRIMARY KEY NOT NULL) STRICT; INSERT INTO items VALUES('one');",
    );
    authorizeMigration(db, ["items"]);
    db.exec(
      "ALTER TABLE items ADD COLUMN status TEXT NOT NULL DEFAULT 'New' CHECK(status IN ('New','Done'));",
    );
    db.setAuthorizer(null);
    expect(db.prepare("SELECT status FROM items").get()!.status).toBe("New");
  } finally {
    db.close();
  }
});

it("refuses unscoped quick checks and checks of undeclared tables", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(
      "CREATE TABLE items(id TEXT PRIMARY KEY NOT NULL); CREATE TABLE private(id TEXT PRIMARY KEY NOT NULL);",
    );
    authorizeMigration(db, ["items"]);
    expect(() => db.exec("PRAGMA quick_check")).toThrow(/not authorized/);
    expect(() => db.exec("PRAGMA quick_check(private)")).toThrow(/not authorized/);
    expect(() => db.prepare("SELECT * FROM pragma_quick_check").all()).toThrow(/not authorized/);
    expect(() => db.prepare("SELECT * FROM private").all()).toThrow(/prohibited/);
  } finally {
    db.close();
  }
});

it("checks partial indexes and treats sqlite1 as an ordinary schema name", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const table = "CREATE TABLE items(id TEXT PRIMARY KEY NOT NULL) STRICT;";
    const partial = "CREATE INDEX pending ON items(id) WHERE id!='' AND rowid>0;";
    db.exec(table + partial);
    const verify = (schema: string) =>
      verifyDatasetSchema(db, schema, ["items"], DEFAULT_LIMITS, true);
    // Previously accepted checkpoints remain readable until their schema changes.
    expect(() => verifyDatasetSchema(db, table + partial, ["items"], DEFAULT_LIMITS)).not.toThrow();
    expect.soft(() => verify(table + partial)).toThrow(/implicit rowid/);
    db.exec("DROP INDEX pending;CREATE INDEX sqlite1 ON items(id);");
    expect(() => verify(table)).toThrow(/sqlite1/);
  } finally {
    db.close();
  }
});

it("keeps Unicode column names intact in partial indexes", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const schema =
      "CREATE TABLE items(id TEXT PRIMARY KEY NOT NULL, rowid来源 TEXT, 外部OID TEXT) STRICT;" +
      "CREATE INDEX pending ON items(id) WHERE rowid来源 IS NOT NULL AND 外部OID IS NOT NULL;";
    db.exec(schema);
    expect(() => verifyDatasetSchema(db, schema, ["items"], DEFAULT_LIMITS, true)).not.toThrow();
  } finally {
    db.close();
  }
});
