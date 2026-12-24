import { describe, expect, it } from "vitest";
import {
  collisionVariantPlan,
  entryCharBudget,
  fitWithinNameMax,
  NAME_MAX_UNITS,
  trashEntryPlan,
  WINDOWS_MAX_PATH_CHARS,
} from "./trashEntryName";

const PREFIX = "1785780488421-0ff532fe-1e3f-4c2b-9a77-5d1e6c8b3a10-";

const byteLength = (value: string) => new TextEncoder().encode(value).length;

const lastOf = (name: string, prefix: string, options = {}) => {
  const { candidates } = trashEntryPlan(name, prefix, options);
  return candidates[candidates.length - 1]!;
};

describe("the component limit, and its unit", () => {
  // The data-loss case. 70 CJK characters is 70 UTF-16 units and 210 UTF-8
  // bytes, so a byte rule on NTFS drops characters the filesystem would have
  // taken whole -- and the trash keeps no record of the original name, so
  // restoring cannot put them back.
  it("keeps a CJK name NTFS would accept, which a byte rule would truncate", () => {
    const name = `${"中".repeat(70)}.md`;
    expect(byteLength(`${PREFIX}${name}`)).toBeGreaterThan(NAME_MAX_UNITS);
    expect(`${PREFIX}${name}`.length).toBeLessThanOrEqual(NAME_MAX_UNITS);

    // Windows keeps every character...
    expect(lastOf(name, PREFIX, { unit: "utf16" })).toBe(`${PREFIX}${name}`);
    // ...and a byte-counting filesystem legitimately cannot.
    expect(lastOf(name, PREFIX, { unit: "utf8" })).not.toBe(`${PREFIX}${name}`);
    expect(byteLength(lastOf(name, PREFIX, { unit: "utf8" }))).toBeLessThanOrEqual(NAME_MAX_UNITS);
  });

  it("never leaves half a character behind when counting bytes", () => {
    const entry = lastOf("é".repeat(200), PREFIX, { unit: "utf8" });
    expect(byteLength(entry)).toBeLessThanOrEqual(NAME_MAX_UNITS);
    expect(entry).not.toMatch(/\uFFFD/);
  });

  it("never leaves half a surrogate pair", () => {
    const utf16 = lastOf("😀".repeat(200), PREFIX, { unit: "utf16" });
    expect(utf16).not.toMatch(/[\uD800-\uDBFF]$/);
    const budgeted = lastOf("😀".repeat(20), PREFIX, {
      unit: "utf16",
      maxEntryChars: PREFIX.length + 11,
    });
    expect(budgeted).toBe(`${PREFIX}${"😀".repeat(5)}`);
  });
});

// The rule offers candidates, and the caller asks the filesystem. It cannot
// predict which limit applies: the component limit is not the only one, and
// MAX_PATH does not always bind, because long paths work on some hosts and
// deep workspaces there must still be able to delete.
describe("the ladder, longest name first", () => {
  const TRASH_DIR =
    "C:\\Users\\ice\\AppData\\Local\\Temp\\dohc-mcp-test-bJMVxX\\ws\\.dohc\\local\\trash";

  it("starts from the untruncated name even when it cannot fit", () => {
    const name = `${"a".repeat(226)}.txt`;
    const plan = trashEntryPlan(name, PREFIX, {
      unit: "utf16",
      maxEntryChars: entryCharBudget(TRASH_DIR, "win32"),
    });
    expect(plan.candidates[0]).toBe(`${PREFIX}${name}`);
    // Then the component limit, then the composed-path limit: shorter each
    // time, and each reached only after the platform refused the last.
    expect(plan.candidates).toHaveLength(3);
    expect(plan.candidates[1]).toHaveLength(NAME_MAX_UNITS);
    expect(`${TRASH_DIR}\\${plan.candidates[2]}`.length).toBeLessThanOrEqual(
      WINDOWS_MAX_PATH_CHARS,
    );
  });
});

// This rule replaced a Buffer implementation with a TextDecoder one, and the
// two are equivalent everywhere except a leading U+FEFF: the default decoder
// eats it as a byte-order mark. For filename bytes that is data loss with no
// error attached.
describe("truncation decodes filename bytes, not a text stream", () => {
  it("keeps a leading U+FEFF instead of eating it as a byte-order mark", () => {
    const budget = NAME_MAX_UNITS - byteLength(PREFIX);
    const name = `\uFEFF${"a".repeat(budget)}`;
    const fitted = fitWithinNameMax(name, PREFIX, { unit: "utf8" });
    expect(fitted.startsWith("\uFEFF")).toBe(true);
    expect(fitted).toBe(`\uFEFF${"a".repeat(budget - 3)}`);
  });
});

// The collision path had the ladder's mechanism sitting right next to it and
// not wired in. Measuring the component in UTF-16 units is right for NTFS and
// leaves a multibyte name longer than the old byte rule did, so a colliding
// CJK name in a deep folder composed past MAX_PATH -- and copyFile answered
// ENOENT, the original symptom arriving through the import path.
describe("collision variants ride the same ladder", () => {
  // A real Windows-shaped depth, written without escapes so the length is
  // obvious: 190 characters, leaving 68 for the entry name.
  const DEEP = `C:${"/nested-folder".repeat(13)}/inbox`;

  it("adds a shorter candidate when the composed path would not fit", () => {
    const name = `${"中".repeat(84)}.md`;
    const budget = entryCharBudget(DEEP, "win32");
    const plan = collisionVariantPlan(name, 2, { unit: "utf16", maxEntryChars: budget });

    expect(plan).toHaveLength(2);
    expect(plan[0]).toBe(`${"中".repeat(84)} (2).md`);
    expect(`${DEEP}/${plan[0]}`.length).toBeGreaterThan(WINDOWS_MAX_PATH_CHARS);
    // Rung 2 is the one that fits, used only once the platform refuses rung 1.
    expect(`${DEEP}/${plan[1]}`.length).toBeLessThanOrEqual(WINDOWS_MAX_PATH_CHARS);
    expect(plan[1]!.endsWith(" (2).md")).toBe(true);
  });
});
