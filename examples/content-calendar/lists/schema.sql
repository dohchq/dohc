CREATE TABLE "posts" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "post" TEXT NOT NULL,
  "where" TEXT CHECK ("where" IN ('Instagram','Newsletter','YouTube')),
  "date" TEXT,
  "status" TEXT CHECK ("status" IN ('Idea','Draft','Ready','Posted')),
  "_record_version" INTEGER NOT NULL DEFAULT 1 CHECK ("_record_version" > 0)
) STRICT;

CREATE INDEX "idx_963d09de29ae518e8a09712603297c42" ON "posts" ("post","id");

CREATE INDEX "idx_f2ed8e0942f75b32bf72efadacb51eb9" ON "posts" ("where","id");

CREATE INDEX "idx_7e1b2cdddea65e28acee686788c3858c" ON "posts" ("date","id");

CREATE INDEX "idx_f05f2481bcc25473bd725981533aeb79" ON "posts" ("status","id");

-- Sample rows. dohc adds them once, when you first approve this list.

INSERT INTO "posts" ("id", "post", "where", "date", "status") VALUES
  ('post-01', 'Studio tour', 'YouTube', '2027-03-02', 'Posted'),
  ('post-02', 'Spring studio news', 'Newsletter', '2027-03-05', 'Posted'),
  ('post-03', 'How we mix ink', 'Instagram', '2027-03-09', 'Ready'),
  ('post-04', 'Meet the printers', 'Instagram', '2027-03-12', 'Ready'),
  ('post-05', 'First look at Low tide', 'Instagram', '2027-03-16', 'Draft'),
  ('post-06', 'April fair dates', 'Newsletter', '2027-03-19', 'Draft'),
  ('post-07', 'What we pack for a fair', 'YouTube', '2027-03-24', 'Idea'),
  ('post-08', 'Prints in your homes', 'Instagram', '2027-03-26', 'Idea');
