-- A file History has and this computer's folder does not hold: the disk can't
-- use its name, or this computer's rules leave it out. Capture never takes
-- its absence for a deletion, nor a file at its path for an edit of it. The
-- row ends when the disk holds the file. It outlives the file, so that a pulled
-- deletion leaves alone what the person has at that path.
CREATE TABLE set_aside_files (
    workspace_id TEXT NOT NULL,
    version_id TEXT NOT NULL,
    path TEXT NOT NULL,
    reason TEXT NOT NULL CHECK (reason IN ('name','rules')),
    PRIMARY KEY (workspace_id, version_id, path),
    FOREIGN KEY (workspace_id, version_id) REFERENCES versions(workspace_id, version_id)
) STRICT;

-- A new file at the path is another file, which this row says nothing about.
CREATE TRIGGER set_aside_file_added AFTER INSERT ON path_aliases BEGIN
    DELETE FROM set_aside_files WHERE workspace_id = NEW.workspace_id
        AND version_id = NEW.version_id AND path = NEW.path;
END;

CREATE TRIGGER set_aside_file_moved AFTER UPDATE OF path, object_id ON path_aliases
    WHEN OLD.path <> NEW.path OR OLD.object_id <> NEW.object_id BEGIN
    DELETE FROM set_aside_files WHERE workspace_id = NEW.workspace_id
        AND version_id = NEW.version_id AND path = NEW.path;
END;

CREATE TRIGGER set_aside_secret_added AFTER INSERT ON secret_files BEGIN
    DELETE FROM set_aside_files WHERE workspace_id = NEW.workspace_id
        AND version_id = NEW.version_id AND path = NEW.path;
END;
