CREATE TABLE plans (
  id INTEGER PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  intro TEXT NOT NULL,
  options TEXT NOT NULL,
  stage TEXT NOT NULL CHECK(stage IN ('Draft','Open','Closed','Decided')),
  ballot_key TEXT UNIQUE,
  host_vote TEXT,
  choice TEXT,
  message TEXT,
  follow_up TEXT,
  _record_version INTEGER NOT NULL DEFAULT 1
) STRICT;

CREATE TABLE replies (
  receipt_hash TEXT PRIMARY KEY NOT NULL,
  plan_id INTEGER NOT NULL REFERENCES plans(id),
  name TEXT NOT NULL,
  ratings TEXT NOT NULL,
  note TEXT NOT NULL
) STRICT;
CREATE INDEX replies_by_plan ON replies(plan_id);

INSERT INTO plans(title, intro, options, stage, follow_up) VALUES (
  'A rainy day in Kyoto',
  'Saturday after lunch. Where should we hide from the rain?',
  '[
    {"title":"Kyoto Railway Museum","detail":"Climb aboard old trains · 2 hours in Umekōji","included":true},
    {"title":"Nishiki Market","detail":"Share snacks under the arcade · 1 hour","included":true},
    {"title":"Kyoto International Manga Museum","detail":"Read together · 2 hours at Karasuma Oike","included":true}
  ]',
  'Draft', 'Check last entry and the route from lunch.'
);
