CREATE TABLE file_parts (
    sha256 TEXT NOT NULL PRIMARY KEY,
    bytes  BLOB NOT NULL
) STRICT;

CREATE TABLE file_part_order (
    file_sha256 TEXT    NOT NULL REFERENCES binary_blobs(sha256) ON DELETE CASCADE,
    ordinal     INTEGER NOT NULL CHECK (ordinal >= 0),
    part_sha256 TEXT    NOT NULL REFERENCES file_parts(sha256),
    PRIMARY KEY (file_sha256, ordinal)
) STRICT, WITHOUT ROWID;
