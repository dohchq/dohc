CREATE TABLE "schedule" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "what" TEXT NOT NULL,
  "time" TEXT,
  "who" TEXT,
  "_record_version" INTEGER NOT NULL DEFAULT 1 CHECK ("_record_version" > 0)
) STRICT;

CREATE INDEX "idx_5b4b0566e11356fe9f193d319acef538" ON "schedule" ("what","id");

CREATE INDEX "idx_4f16d25d06bf5c398b23550155082f22" ON "schedule" ("time","id");

CREATE INDEX "idx_d2973e3f73465e9b82be7aeec9dfe9ad" ON "schedule" ("who","id");

CREATE TABLE "volunteers" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL,
  "job" TEXT,
  "status" TEXT CHECK ("status" IN ('Asked','Confirmed')),
  "_record_version" INTEGER NOT NULL DEFAULT 1 CHECK ("_record_version" > 0)
) STRICT;

CREATE INDEX "idx_dca5dae825f851f2b165c60ad2dba6b5" ON "volunteers" ("name","id");

CREATE INDEX "idx_e43722bd86d553a9bc285811605bbe71" ON "volunteers" ("job","id");

CREATE INDEX "idx_acd6245f06f856e7bb4611ff53fc3c48" ON "volunteers" ("status","id");

-- Sample rows. dohc adds them once, when you first approve this list.

INSERT INTO "schedule" ("id", "what", "time", "who") VALUES
  ('slot-01', 'Set up courts', '07:30', 'Marco'),
  ('slot-02', 'Check-in opens', '08:30', 'Bea'),
  ('slot-03', 'Session 1', '09:00', 'Everyone'),
  ('slot-04', 'Lunch and raffle', '12:00', 'Ana'),
  ('slot-05', 'Session 2', '13:00', 'Everyone'),
  ('slot-06', 'Pack up', '16:30', 'Marco');

INSERT INTO "volunteers" ("id", "name", "job", "status") VALUES
  ('volunteer-01', 'Marco', 'Courts and nets', 'Confirmed'),
  ('volunteer-02', 'Bea', 'Check-in table', 'Confirmed'),
  ('volunteer-03', 'Ana', 'Raffle', 'Confirmed'),
  ('volunteer-04', 'Luis', 'Keep score', 'Asked'),
  ('volunteer-05', 'Kim', 'Water and snacks', 'Asked');
