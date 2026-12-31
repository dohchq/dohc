CREATE TABLE "jobs" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "job" TEXT NOT NULL,
  "who" TEXT,
  "due" TEXT,
  "status" TEXT CHECK ("status" IN ('To do','Doing','Done')),
  "_record_version" INTEGER NOT NULL DEFAULT 1 CHECK ("_record_version" > 0)
) STRICT;

CREATE INDEX "idx_ab047bca93b05dd1a5ffd81ec8edcc77" ON "jobs" ("job","id");

CREATE INDEX "idx_91c60e8cafb1574bb89b0fbe0ea5c4fa" ON "jobs" ("who","id");

CREATE INDEX "idx_a157d0e2094d51c9933782da4d407755" ON "jobs" ("due","id");

CREATE INDEX "idx_ffb98f82be3f589fb9e4c36f774a5b50" ON "jobs" ("status","id");

CREATE TABLE "boxes" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "box" TEXT NOT NULL,
  "room" TEXT CHECK ("room" IN ('Kitchen','Bedroom','Living room','Bathroom')),
  "fragile" INTEGER CHECK ("fragile" IN (0,1)),
  "unpacked" INTEGER CHECK ("unpacked" IN (0,1)),
  "_record_version" INTEGER NOT NULL DEFAULT 1 CHECK ("_record_version" > 0)
) STRICT;

CREATE INDEX "idx_94ccd8069fbe592789aa2f0bdf0dd307" ON "boxes" ("box","id");

CREATE INDEX "idx_9b9c12bd96a55658a2804991077d28ba" ON "boxes" ("room","id");

CREATE INDEX "idx_aa6d5e7cd852559980ef15e5eb0118ef" ON "boxes" ("fragile","id");

CREATE INDEX "idx_33254bf6cce050d8a74425a64bcada0d" ON "boxes" ("unpacked","id");

-- Sample rows. dohc adds them once, when you first approve this list.

INSERT INTO "jobs" ("id", "job", "who", "due", "status") VALUES
  ('job-01', 'Book the van', 'Sam', '2027-06-01', 'Done'),
  ('job-02', 'Tell bank we''re moving', 'Alex', '2027-06-07', 'Done'),
  ('job-03', 'Pack the books', 'Alex', '2027-06-14', 'Doing'),
  ('job-04', 'Transfer broadband', 'Sam', '2027-06-15', 'Doing'),
  ('job-05', 'Take meter readings', 'Sam', '2027-06-25', 'To do'),
  ('job-06', 'Clean the old flat', 'Alex', '2027-06-27', 'To do'),
  ('job-07', 'Move into the new flat', 'Everyone', '2027-06-26', 'To do');

INSERT INTO "boxes" ("id", "box", "room", "fragile", "unpacked") VALUES
  ('box-01', '1. Plates and glasses', 'Kitchen', 1, 0),
  ('box-02', '2. Pots and pans', 'Kitchen', 0, 0),
  ('box-03', '3. Paperbacks', 'Living room', 0, 0),
  ('box-04', '4. Lamps', 'Living room', 1, 0),
  ('box-05', '5. Winter clothes', 'Bedroom', 0, 0),
  ('box-06', '6. Towels', 'Bathroom', 0, 0);
