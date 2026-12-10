-- From release 3: crates gains helped, for Wren's helper. The table is rebuilt so its columns sit in schema.sql's
-- order; every row keeps its values, and helped starts at 0.
CREATE TABLE migration_65208d526d7d4e8a8f3e12a364b115fa AS SELECT * FROM crates;
DROP TABLE crates;
CREATE TABLE crates (
  crate INTEGER PRIMARY KEY NOT NULL CHECK (crate >= 1),
  line INTEGER NOT NULL,
  since INTEGER,
  pieces TEXT NOT NULL DEFAULT '',
  lines INTEGER CHECK (lines >= 0),
  fair INTEGER NOT NULL DEFAULT 1 CHECK (fair IN (0, 1)),
  world TEXT NOT NULL DEFAULT '',
  helped INTEGER NOT NULL DEFAULT 0 CHECK (helped IN (0, 1)),
  "_record_version" INTEGER NOT NULL DEFAULT 1 CHECK ("_record_version" > 0)
);
INSERT INTO crates (crate, line, since, pieces, lines, fair, world, "_record_version")
  SELECT crate, line, since, pieces, lines, fair, world, "_record_version"
  FROM migration_65208d526d7d4e8a8f3e12a364b115fa;
DROP TABLE migration_65208d526d7d4e8a8f3e12a364b115fa;
