CREATE TABLE "stock" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "print" TEXT NOT NULL,
  "price" REAL,
  "left" REAL,
  "reorder_at" REAL,
  "_record_version" INTEGER NOT NULL DEFAULT 1 CHECK ("_record_version" > 0)
) STRICT;

CREATE INDEX "idx_aa809be5ed67502693bf6131f7b63d50" ON "stock" ("print","id");

CREATE INDEX "idx_25919baf1c0753449d7ebc37f34a1e3d" ON "stock" ("price","id");

CREATE INDEX "idx_e202ad3b496a567a9c8031ed29fa0e8f" ON "stock" ("left","id");

CREATE INDEX "idx_bb29de83f1b159bfb959f5c518a19cda" ON "stock" ("reorder_at","id");

CREATE TABLE "orders" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "customer" TEXT NOT NULL,
  "print" TEXT,
  "copies" REAL,
  "total" REAL,
  "status" TEXT CHECK ("status" IN ('New','Packed','Sent')),
  "ordered" TEXT,
  "_record_version" INTEGER NOT NULL DEFAULT 1 CHECK ("_record_version" > 0)
) STRICT;

CREATE INDEX "idx_ac3df6727fb65dc7ae3c8502dab11cb0" ON "orders" ("customer","id");

CREATE INDEX "idx_c9478d6d1d6d52879c24b2379a1c2da4" ON "orders" ("print","id");

CREATE INDEX "idx_b3cdb5f8007054d59a59a27872aba5bb" ON "orders" ("copies","id");

CREATE INDEX "idx_1df61b3be4f1595ea3e1f17cfdb93d8b" ON "orders" ("total","id");

CREATE INDEX "idx_693d6f3ff7205a94bc7298cbd745c9b5" ON "orders" ("status","id");

CREATE INDEX "idx_146753c5a7305fc2bb9bc3f6230f063b" ON "orders" ("ordered","id");

-- Sample rows. dohc adds them once, when you first approve this list.

INSERT INTO "stock" ("id", "print", "price", "left", "reorder_at") VALUES
  ('print-01', 'Night swim', 25, 8, 3),
  ('print-02', 'Blue hour', 30, 4, 3),
  ('print-03', 'Last tram', 20, 6, 3),
  ('print-04', 'Fig tree', 25, 2, 3),
  ('print-05', 'Low tide', 30, 3, 4);

INSERT INTO "orders" ("id", "customer", "print", "copies", "total", "status", "ordered") VALUES
  ('order-01', 'Priya', 'Night swim', 2, 50, 'Sent', '2027-04-05'),
  ('order-02', 'Tom', 'Blue hour', 1, 30, 'Sent', '2027-04-06'),
  ('order-03', 'Kit', 'Low tide', 4, 120, 'Sent', '2027-04-08'),
  ('order-04', 'Ines', 'Fig tree', 3, 75, 'Packed', '2027-04-12'),
  ('order-05', 'Omar', 'Last tram', 1, 20, 'Packed', '2027-04-13'),
  ('order-06', 'Hana', 'Night swim', 3, 75, 'New', '2027-04-14'),
  ('order-07', 'Ruth', 'Blue hour', 2, 60, 'New', '2027-04-15');
