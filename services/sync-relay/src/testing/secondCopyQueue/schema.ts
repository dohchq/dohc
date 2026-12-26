import type { DatabaseSync } from "node:sqlite";
import { requireProof } from "./record";

// This pair has one format, created from scratch. Unknown tables, triggers
// and older reader contracts must never be silently adopted or repaired.
export const mainSchema = [
  "CREATE TABLE sync_relay_continuity(singleton INTEGER PRIMARY KEY CHECK(singleton=1), namespace TEXT NOT NULL,generation INTEGER NOT NULL,stamp INTEGER NOT NULL,nonce TEXT NOT NULL,previous_nonce TEXT,minimum_reader INTEGER NOT NULL,upgrade TEXT NOT NULL) STRICT",
  "CREATE TABLE payload(id INTEGER PRIMARY KEY,value BLOB NOT NULL) STRICT",
];
export const sideSchema = [
  "CREATE TABLE continuity(singleton INTEGER PRIMARY KEY CHECK(singleton=1), namespace TEXT NOT NULL,generation INTEGER NOT NULL,confirmed_stamp INTEGER NOT NULL,confirmed_nonce TEXT NOT NULL,minimum_reader INTEGER NOT NULL,upgrade TEXT NOT NULL) STRICT",
  "CREATE TABLE sender(singleton INTEGER PRIMARY KEY CHECK(singleton=1),body TEXT NOT NULL,tag TEXT NOT NULL) STRICT",
];

export function checkLayout(db: DatabaseSync, expected: string[]) {
  const rows = db
    .prepare("SELECT substr(sql,1,1024) AS sql FROM sqlite_schema ORDER BY rowid LIMIT 3")
    .all();
  requireProof(
    rows.length === expected.length && rows.every((row, i) => row.sql === expected[i]),
    "fixture schema",
  );
}
