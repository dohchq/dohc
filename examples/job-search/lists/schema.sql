CREATE TABLE "applications" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "company" TEXT NOT NULL,
  "role" TEXT,
  "status" TEXT CHECK ("status" IN ('Saved','Applied','Interview','Offer')),
  "next_step" TEXT,
  "next_date" TEXT,
  "_record_version" INTEGER NOT NULL DEFAULT 1 CHECK ("_record_version" > 0)
) STRICT;

CREATE INDEX "idx_25a6df31d46d5fca88bd01d23ad09dc6" ON "applications" ("company","id");

CREATE INDEX "idx_a7bc587b2d1c546a8f51b272dd6310dd" ON "applications" ("role","id");

CREATE INDEX "idx_65106c94cd4c53c5b96b433c5026af24" ON "applications" ("status","id");

CREATE INDEX "idx_e70f6d4ecbb95bfe9c7b70e5a5367a5c" ON "applications" ("next_step","id");

CREATE INDEX "idx_4dc5d66871bb569c92a4b5d8c5ed37e2" ON "applications" ("next_date","id");

CREATE TABLE "people" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL,
  "company" TEXT,
  "how_we_met" TEXT,
  "_record_version" INTEGER NOT NULL DEFAULT 1 CHECK ("_record_version" > 0)
) STRICT;

CREATE INDEX "idx_69c07ba2a3805abfa54a650f197f5890" ON "people" ("name","id");

CREATE INDEX "idx_2807c2a88e8e506e85bc4d01a207164d" ON "people" ("company","id");

CREATE INDEX "idx_7faa028ba2f7515faeb54d10b6f2b006" ON "people" ("how_we_met","id");

-- Sample rows. dohc adds them once, when you first approve this list.

INSERT INTO "applications" ("id", "company", "role", "status", "next_step", "next_date") VALUES
  ('application-01', 'Kite & Thimble', 'Product designer', 'Interview', 'Portfolio review', '2027-02-10'),
  ('application-02', 'Pollen Ferry', 'UX designer', 'Interview', 'First call', '2027-02-12'),
  ('application-03', 'Acorn Relay', 'Design lead', 'Applied', 'Follow up', '2027-02-16'),
  ('application-04', 'Studio Plumwake', 'Brand designer', 'Applied', 'Follow up', '2027-02-18'),
  ('application-05', 'Fable Orchard', 'Product designer', 'Saved', 'Send application', '2027-02-19'),
  ('application-06', 'Sparrow & Slate', 'Web designer', 'Offer', 'Reply to offer', '2027-02-22');

INSERT INTO "people" ("id", "name", "company", "how_we_met") VALUES
  ('person-01', 'Dana', 'Kite & Thimble', 'On the same team'),
  ('person-02', 'Marcus', 'Acorn Relay', 'Design meetup'),
  ('person-03', 'Yara', 'Sparrow & Slate', 'Design school');
