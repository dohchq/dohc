CREATE TABLE plans (
  id INTEGER PRIMARY KEY NOT NULL,
  edition INTEGER NOT NULL DEFAULT 0,
  stage TEXT NOT NULL DEFAULT 'draft' CHECK (stage IN ('draft','open','confirmed','reopened','ended')),
  terms TEXT NOT NULL,
  _record_version INTEGER NOT NULL DEFAULT 1
) STRICT;

CREATE TABLE offers (
  id INTEGER PRIMARY KEY NOT NULL,
  plan INTEGER NOT NULL REFERENCES plans(id),
  participant TEXT NOT NULL,
  edition INTEGER NOT NULL,
  nickname TEXT,
  choices TEXT,
  agreed TEXT,
  _record_version INTEGER NOT NULL DEFAULT 1,
  UNIQUE (plan, participant)
) STRICT;
CREATE INDEX offers_by_edition ON offers(plan, edition, id);

INSERT INTO plans(terms) VALUES (
  '{"title":"Rooftop cinema","details":"Friday at dusk · Up the blue stairs. We’ll watch a short film under the stars.","jobs":["Bring a projector","Hang a sheet","Make popcorn"]}'
);
