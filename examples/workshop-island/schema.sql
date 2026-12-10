CREATE TABLE things (
  line INTEGER PRIMARY KEY NOT NULL CHECK (line >= 1),
  word TEXT NOT NULL CHECK (length(word) BETWEEN 1 AND 24),
  place TEXT NOT NULL,
  "_record_version" INTEGER NOT NULL DEFAULT 1 CHECK ("_record_version" > 0)
);

-- The bottles the island has opened. Since is the ledger's change count when the bottle opened, plus each rewrite
-- the island's laws have made since. Lines stays empty until the bottle is read, then keeps the person's changes. Stood lists
-- the lines already on Gull Rock or a sea floor when the bottle opened; a line leaves the list once it moves.
CREATE TABLE bottles (
  bottle INTEGER PRIMARY KEY NOT NULL CHECK (bottle >= 1),
  line INTEGER NOT NULL UNIQUE,
  since INTEGER NOT NULL,
  stood TEXT NOT NULL DEFAULT '',
  lines INTEGER CHECK (lines >= 0),
  "_record_version" INTEGER NOT NULL DEFAULT 1 CHECK ("_record_version" > 0)
);

-- The crates that have come in, after the bottles. Since is the ledger's change count once a crate's pieces landed,
-- plus each rewrite the island's laws have made since; it stays empty while the crate is shut. Pieces lists the lines
-- it brought. Lines stays empty until the crate is kept. Fair goes to 0 when a table move or a world.json edit
-- forfeits the mark. World is the fingerprint of world.json when the crate opened. Helped goes to 1 when Wren's helper
-- repacks its pieces.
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

-- Everything the sea ever brought. Line 1 is the visitor, and its Where is a region, not a spot.
-- game/world.ts names the keeper's lines: key 4, sky 6, compass 7, embers 9, lens 14.
INSERT INTO things (line, word, place) VALUES
  (1, 'visitor', 'south'),
  (2, 'plank', 'beach'),
  (3, 'shell', 'beach'),
  (4, 'key', 'nest'),
  (5, 'nest', 'nest'),
  (6, 'moon', 'sky'),
  (7, 'compass', 'shelf'),
  (8, 'map', 'shelf'),
  (9, 'embers', 'hearth'),
  (10, 'stone', 'strait-floor-1'),
  (11, 'stone', 'strait-floor-2'),
  (12, 'stone', 'strait-floor-3'),
  (13, 'tree', 'bank'),
  (14, 'lens', 'strait-floor-2');
