CREATE TABLE "shot_list" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "shot" TEXT NOT NULL,
  "place" TEXT,
  "status" TEXT CHECK ("status" IN ('Planned','Shot','Edited')),
  "_record_version" INTEGER NOT NULL DEFAULT 1 CHECK ("_record_version" > 0)
) STRICT;

CREATE INDEX "idx_1d186abb3e25583bb00096b23165d575" ON "shot_list" ("shot","id");

CREATE INDEX "idx_2628c2fa48eb51b0afeddc574f670cde" ON "shot_list" ("place","id");

CREATE INDEX "idx_4a9edcf0c31d5f70bad65289d35403a8" ON "shot_list" ("status","id");

-- Sample rows. dohc adds them once, when you first approve this list.

INSERT INTO "shot_list" ("id", "shot", "place", "status") VALUES
  ('shot-01', 'Arriving by boat', 'Harbor', 'Edited'),
  ('shot-02', 'Village from the water', 'Harbor', 'Edited'),
  ('shot-03', 'Lemon terrace', 'Villa garden', 'Edited'),
  ('shot-04', 'Sunset portraits', 'Beach', 'Shot'),
  ('shot-05', 'Walk on the beach', 'Beach', 'Shot'),
  ('shot-06', 'Dinner by candlelight', 'Terrace', 'Shot'),
  ('shot-07', 'Skyline at dusk', 'Pier', 'Planned'),
  ('shot-08', 'Close-up of the rings', 'Villa', 'Planned');
