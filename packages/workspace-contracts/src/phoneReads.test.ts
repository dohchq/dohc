import { expect, it } from "vitest";
import { PHONE_READS, PhoneFilesKnown, PhoneThreadKnown } from "./phoneReads";

it("opens a record by its exact key and leaves unknown or incomplete destinations unavailable", () => {
  const address = { datasetId: "design", tableId: "decisions" };
  const table = { kind: "collection", ...address };
  const record = { kind: "record", ...address, name: "Design decisions" };
  const listRef = "L".repeat(43);
  const recordRef = "R".repeat(43);
  const read = (destination: unknown) =>
    PHONE_READS.workReferences.parse({
      ok: true,
      references: { [listRef]: table, [recordRef]: destination },
    }).references;
  for (const recordId of [0, 1, "1"]) {
    const destination = { ...record, recordId };
    expect(read(destination)).toEqual({ [listRef]: table, [recordRef]: destination });
  }
  for (const destination of [
    null,
    record,
    { ...record, recordId: null },
    { ...record, recordId: 1.5 },
    { kind: "record", ...address, recordId: 1 },
    { ...record, recordId: 1, kind: "future" },
  ])
    expect(read(destination)).toEqual({ [listRef]: table, [recordRef]: null });
});

it("refuses too many tags by their number alone, without checking each one", () => {
  const tags = Array(5_000).fill("not a tag");
  expect(PhoneThreadKnown.safeParse(tags).error?.issues).toHaveLength(1);
  expect(PhoneFilesKnown.safeParse({ size: 16, tags }).error?.issues).toHaveLength(1);
});
