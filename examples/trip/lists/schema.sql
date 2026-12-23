CREATE TABLE "guests" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL,
  "status" TEXT CHECK ("status" IN ('Invited','Going','Can''t come')),
  "arrives" TEXT,
  "paid" INTEGER CHECK ("paid" IN (0,1)),
  "_record_version" INTEGER NOT NULL DEFAULT 1 CHECK ("_record_version" > 0)
) STRICT;

CREATE INDEX "idx_460523b5d1cf56debbbe41f115b3143f" ON "guests" ("name","id");

CREATE INDEX "idx_62466be848345fedb0ff68fd48b0f779" ON "guests" ("status","id");

CREATE INDEX "idx_1d69687ada5250f8b8e0dec6eee1ed96" ON "guests" ("arrives","id");

CREATE INDEX "idx_6329127e00d054dcb4f6457409793c20" ON "guests" ("paid","id");

CREATE TABLE "itinerary" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "plan" TEXT NOT NULL,
  "day" TEXT,
  "time" TEXT,
  "status" TEXT CHECK ("status" IN ('Idea','Booked')),
  "_record_version" INTEGER NOT NULL DEFAULT 1 CHECK ("_record_version" > 0)
) STRICT;

CREATE INDEX "idx_c33e74e444cf5d9e88d627db468d0db9" ON "itinerary" ("plan","id");

CREATE INDEX "idx_a59627b59a5c5007842f44a612d13929" ON "itinerary" ("day","id");

CREATE INDEX "idx_cc00a904d6985260a3935a8bc67890d9" ON "itinerary" ("time","id");

CREATE INDEX "idx_674e2227a40955bc98e286eb674dcd45" ON "itinerary" ("status","id");

CREATE TABLE "expenses" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "expense" TEXT NOT NULL,
  "paid_by" TEXT,
  "amount" REAL,
  "_record_version" INTEGER NOT NULL DEFAULT 1 CHECK ("_record_version" > 0)
) STRICT;

CREATE INDEX "idx_db443a0176e75d5f8ff1686e9bddb4dc" ON "expenses" ("expense","id");

CREATE INDEX "idx_ece27349598a515d88a7270bdcbf9bf0" ON "expenses" ("paid_by","id");

CREATE INDEX "idx_e4603f1d5c875000ad6e326966fa54c8" ON "expenses" ("amount","id");

-- Sample rows. dohc adds them once, when you first approve this list.

INSERT INTO "guests" ("id", "name", "status", "arrives", "paid") VALUES
  ('guest-01', 'Maya', 'Going', '2027-05-07', 1),
  ('guest-02', 'Leo', 'Going', '2027-05-07', 0),
  ('guest-03', 'Nina', 'Going', '2027-05-07', 1),
  ('guest-04', 'Sam', 'Going', '2027-05-08', 0),
  ('guest-05', 'Jo', 'Invited', '2027-05-08', 0),
  ('guest-06', 'Ben', 'Can''t come', NULL, 0);

INSERT INTO "itinerary" ("id", "plan", "day", "time", "status") VALUES
  ('plan-01', 'Check in', '2027-05-07', '16:00', 'Booked'),
  ('plan-02', 'Sunset lookout', '2027-05-07', '19:45', 'Idea'),
  ('plan-03', 'Tile museum', '2027-05-08', '10:00', 'Booked'),
  ('plan-04', 'Dinner in Alfama', '2027-05-08', '20:00', 'Booked'),
  ('plan-05', 'Train to Sintra', '2027-05-09', '09:10', 'Idea'),
  ('plan-06', 'Surf lesson', '2027-05-10', '11:00', 'Idea'),
  ('plan-07', 'Check out', '2027-05-11', '10:00', 'Booked');

INSERT INTO "expenses" ("id", "expense", "paid_by", "amount") VALUES
  ('expense-01', 'Flat, four nights', 'Maya', 640),
  ('expense-02', 'Museum tickets', 'Nina', 40),
  ('expense-03', 'Train tickets', 'Leo', 36),
  ('expense-04', 'First night pizza', 'Sam', 52);
