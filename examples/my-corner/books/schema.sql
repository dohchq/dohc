CREATE TABLE books (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  page INTEGER NOT NULL DEFAULT 0 CHECK (typeof(page) = 'integer' AND page BETWEEN 0 AND pages),
  pages INTEGER NOT NULL CHECK (typeof(pages) = 'integer' AND pages > 0),
  author TEXT,
  provenance TEXT,
  _record_version INTEGER NOT NULL DEFAULT 1
);

INSERT INTO books (id, title, page, pages, author, provenance) VALUES
  ('01', 'Bitter Peel', 192, 192, 'Sofia Vale', 'Mum’s copy, still dusted with flour.'),
  ('02', 'A Field of Ferns', 0, 164, 'Elin Moss', 'The little shop under the railway arch.'),
  ('03', 'Blue Hour Ferry', 84, 216, 'Aya Mori', 'From June, on the last boat home.'),
  ('04', 'Soft Corners', 0, 256, 'Otis Bell', 'Left in the laundry room with a paper star inside.'),
  ('05', 'On Leaving', 0, 128, 'Lena Okafor', 'Swapped for two jars of jam.');
