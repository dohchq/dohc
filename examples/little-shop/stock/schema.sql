CREATE TABLE items (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  price_cents INTEGER NOT NULL CHECK (price_cents > 0),
  remaining INTEGER NOT NULL CHECK (remaining >= 0),
  _record_version INTEGER NOT NULL DEFAULT 1
) STRICT;

CREATE TABLE sales (
  id TEXT PRIMARY KEY NOT NULL,
  item_id TEXT NOT NULL REFERENCES items(id),
  status TEXT NOT NULL CHECK (status IN ('Sold', 'Cancelled')),
  price_cents INTEGER NOT NULL CHECK (price_cents > 0),
  sold_at TEXT NOT NULL,
  _record_version INTEGER NOT NULL DEFAULT 1
) STRICT;

INSERT INTO items(id, name, price_cents, remaining) VALUES
  ('ferry', 'Last Ferry', 2800, 1),
  ('lemons', 'Lemon Season', 2400, 5),
  ('night', 'Night Watch', 3200, 2);
