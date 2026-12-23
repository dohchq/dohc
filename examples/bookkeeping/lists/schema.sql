CREATE TABLE "receipts" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "receipt" TEXT NOT NULL,
  "category" TEXT CHECK ("category" IN ('Supplies','Software','Travel','Meals')),
  "amount" REAL,
  "date" TEXT,
  "in_the_books" INTEGER CHECK ("in_the_books" IN (0,1)),
  "_record_version" INTEGER NOT NULL DEFAULT 1 CHECK ("_record_version" > 0)
) STRICT;

CREATE INDEX "idx_2ded63b482b350ce90763798a97b4ecf" ON "receipts" ("receipt","id");

CREATE INDEX "idx_3ba117197fdf5a389f7c9a6d3555680c" ON "receipts" ("category","id");

CREATE INDEX "idx_1dd288d25dc7582490dc4242d4e5f6a4" ON "receipts" ("amount","id");

CREATE INDEX "idx_132024132ebe5a738f83b296c0c02126" ON "receipts" ("date","id");

CREATE INDEX "idx_4c4c76793c205c10a5be37474d5514a8" ON "receipts" ("in_the_books","id");

CREATE TABLE "bills" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "bill" TEXT NOT NULL,
  "due" TEXT,
  "amount" REAL,
  "status" TEXT CHECK ("status" IN ('To pay','Paid')),
  "_record_version" INTEGER NOT NULL DEFAULT 1 CHECK ("_record_version" > 0)
) STRICT;

CREATE INDEX "idx_52ff36f07f6b5b449caddd1e0d11b291" ON "bills" ("bill","id");

CREATE INDEX "idx_b9e7181ef65d53ce9be55b35d33c1a5b" ON "bills" ("due","id");

CREATE INDEX "idx_013156bb9d1a5ac6ad8da998ef64b9f4" ON "bills" ("amount","id");

CREATE INDEX "idx_213efa475ec4574197108647a0734f21" ON "bills" ("status","id");

-- Sample rows. dohc adds them once, when you first approve this list.

INSERT INTO "receipts" ("id", "receipt", "category", "amount", "date", "in_the_books") VALUES
  ('receipt-01', 'Paper and ink', 'Supplies', 84.5, '2027-04-03', 1),
  ('receipt-02', 'Layout software', 'Software', 22, '2027-04-05', 1),
  ('receipt-03', 'Train to the fair', 'Travel', 36.4, '2027-04-10', 0),
  ('receipt-04', 'Lunch with a client', 'Meals', 41.2, '2027-04-14', 0),
  ('receipt-05', 'Shipping tubes', 'Supplies', 58, '2027-04-19', 0);

INSERT INTO "bills" ("id", "bill", "due", "amount", "status") VALUES
  ('bill-01', 'Studio rent', '2027-04-01', 650, 'Paid'),
  ('bill-02', 'Internet', '2027-04-09', 45, 'Paid'),
  ('bill-03', 'Studio insurance', '2027-04-20', 78, 'To pay'),
  ('bill-04', 'Poster printing', '2027-04-23', 310, 'To pay'),
  ('bill-05', 'Accountant', '2027-04-30', 120, 'To pay');
