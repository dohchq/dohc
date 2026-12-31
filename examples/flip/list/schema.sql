CREATE TABLE cards (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  front TEXT NOT NULL,
  back TEXT NOT NULL,
  side TEXT NOT NULL DEFAULT 'Front' CHECK (side IN ('Front', 'Back')),
  marked INTEGER,
  morning INTEGER NOT NULL DEFAULT 0 CHECK (morning IN (0, 1)),
  expires INTEGER,
  art TEXT NOT NULL,
  prior TEXT,
  updated INTEGER NOT NULL,
  _record_version INTEGER NOT NULL DEFAULT 1
);

INSERT INTO cards (id, title, front, back, art, updated) VALUES
  ('miso', 'Miso’s bowl', 'Empty', 'Full',
   '[{"cat":0,"lines":[]},{"cat":1,"lines":[]}]', 0);
