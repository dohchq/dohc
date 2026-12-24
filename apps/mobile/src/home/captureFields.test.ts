import { expect, it } from "vitest";
import { captureFields } from "./captureFields";

const typed = { note: "", title: "", link: "" };

it("saves a note that is only a link as the link, and keeps any other note as written", () => {
  expect(captureFields({ ...typed, note: " https://example.com/a \n" })).toEqual({
    url: "https://example.com/a",
    kind: "link",
  });
  for (const note of ["see https://example.com/a", "https://a.test https://b.test", "ftp://a.test"])
    expect(captureFields({ ...typed, note })).toEqual({ body: note, kind: "note" });
  // A link typed beside it stays the link, and the note stays a note.
  expect(captureFields({ ...typed, note: "https://a.test", link: "https://b.test" })).toEqual({
    body: "https://a.test",
    url: "https://b.test",
    kind: "link",
  });
  expect(captureFields({ note: " ", title: "\n", link: "" })).toBeNull();
});
