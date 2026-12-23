CREATE TABLE "feedback" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "feedback" TEXT NOT NULL,
  "from" TEXT,
  "status" TEXT CHECK ("status" IN ('New','Planned','Shipped')),
  "_record_version" INTEGER NOT NULL DEFAULT 1 CHECK ("_record_version" > 0)
) STRICT;

CREATE INDEX "idx_9744aa595088593aaf9dcecdc6481a82" ON "feedback" ("feedback","id");

CREATE INDEX "idx_3997e750984d5963b5399ecc7868fcd0" ON "feedback" ("from","id");

CREATE INDEX "idx_aed7b74bca1c551892d93775936b503a" ON "feedback" ("status","id");

-- Sample rows. dohc adds them once, when you first approve this list.

INSERT INTO "feedback" ("id", "feedback", "from", "status") VALUES
  ('note-01', 'Can I undo an import?', 'Rosa', 'Planned'),
  ('note-02', 'Lost edits offline', 'Dev', 'Shipped'),
  ('note-03', 'Tiny text on my tablet', 'Kofi', 'New'),
  ('note-04', 'Can I export everything?', 'Lena', 'New'),
  ('note-05', 'Show conflicting edits', 'Yuki', 'Planned');
