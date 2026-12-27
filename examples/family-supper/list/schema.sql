CREATE TABLE places (
  seat INTEGER PRIMARY KEY NOT NULL CHECK (seat BETWEEN 1 AND 8),
  guest TEXT CHECK (guest IS NULL OR length(trim(guest)) BETWEEN 1 AND 32),
  _record_version INTEGER NOT NULL DEFAULT 1
);

INSERT INTO places (seat, guest) VALUES
  (1, 'Bea'), (2, NULL), (3, 'Noor'), (4, NULL),
  (5, NULL), (6, 'Milo'), (7, NULL), (8, NULL);
