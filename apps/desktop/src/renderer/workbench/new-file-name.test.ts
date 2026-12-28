import { expect, it } from "vitest";
import { nextPagePath, pageFileStem } from "./new-file-name";

it("leaves room for the extension and each duplicate suffix in a 255-byte filename", () => {
  const title = "界".repeat(120);
  const stem = pageFileStem(title, "linux");
  const occupied = new Set<string>();
  for (let index = 1; index <= 11; index++) {
    const path = nextPagePath("notes", stem, occupied, "linux");
    const ending = index === 1 ? ".md" : ` ${index}.md`;
    expect(path).toBe("notes/" + "界".repeat(index === 1 ? 84 : 83) + ending);
    occupied.add(path);
  }
});

it("keeps complete emoji and removes punctuation exposed by a byte cut", () => {
  const page = (title: string) =>
    nextPagePath("", pageFileStem(title, "win32"), new Set(), "win32");
  expect(page("😀".repeat(120))).toBe("😀".repeat(63) + ".md");
  const prefix = "界".repeat(82);
  expect(page(prefix + ". 👩‍💻")).toBe(prefix + ".md");
  expect(pageFileStem("a".repeat(121), "linux")).toBe("a".repeat(120));
});

it("still fits a deep path and validates the shortened name on Windows", () => {
  const folder = Array(4).fill("a".repeat(253)).join("/");
  const first = nextPagePath(folder, "CON😀", new Set(), "win32");
  expect(first).toBe(folder + "/Untit.md");
  expect(nextPagePath(folder, "Untitled", new Set([first.toLowerCase()]), "win32")).toBe(
    folder + "/Unt 2.md",
  );
  expect(pageFileStem("CON", "win32", "")).toBe("");
  expect(pageFileStem("CON", "linux")).toBe("CON");
});
