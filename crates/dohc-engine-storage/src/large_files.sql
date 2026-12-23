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

CREATE TABLE large_files (
    workspace_id TEXT NOT NULL,
    object_id    TEXT NOT NULL,
    PRIMARY KEY (workspace_id, object_id),
    FOREIGN KEY (workspace_id, object_id)
        REFERENCES file_objects(workspace_id, object_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

-- Moves in the workspace folder whose change here has not committed.
CREATE TABLE unfinished_file_moves (
    from_path TEXT NOT NULL PRIMARY KEY,
    to_path   TEXT NOT NULL
) STRICT, WITHOUT ROWID;
