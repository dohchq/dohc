import { describe, expect, it } from "vitest";
import { momentProperties } from "./momentProperties";

const id = "rec_abcdefghijklmnopqrstuvwxyz";

describe("momentProperties", () => {
  it("counts a body-only record gaining its id, and the blank line after it, as no change", () => {
    const result = momentProperties(
      "Trips/Lisbon.md",
      "Deer park.\n",
      `---\nid: ${id}\n---\n\nDeer park.\n`,
    );
    expect(result).toMatchObject({ changes: [], unchanged: true, onlyRecordId: true });
    expect(result.after.lines).toBe(4);
  });

  it("tells a list from the same words in one string", () => {
    expect(
      momentProperties(
        "Trips/Lisbon.md",
        "---\ntags: [work, home]\n---\n\nNotes\n",
        '---\ntags: "work, home"\n---\n\nNotes\n',
      ),
    ).toMatchObject({
      changes: [{ key: "tags", before: '["work","home"]', after: '"work, home"' }],
      unchanged: false,
    });
  });

  it("reads only Markdown files for properties", () => {
    const before = "---\nstatus: draft\n---\nbody\n";
    const after = "---\nstatus: done\n---\nbody\n";
    const result = momentProperties("notes/front.txt", before, after);
    expect(result.changes).toEqual([]);
    expect(result.before.body).toBe(before);
    expect(result.after.body).toBe(after);
    expect(result.unchanged).toBe(false);
  });
});
