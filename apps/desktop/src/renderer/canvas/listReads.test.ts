import type { AppBackendJson } from "@dohc/security-contract/app-backend";
import { expect, it } from "vitest";
import { listRead, ListReads, listWrote, noReads } from "./listReads";

const row = (id: number, name: string, version = 1) => ({ id, version, values: { name } });
const read = (
  list: ListReads,
  revision: number,
  rows: AppBackendJson[],
  input: { search?: string } = {},
  nextCursor: { id: number } | null = null,
) => listRead(list, { operationId: "read", input }, { result: { rows, nextCursor }, revision });
/** What a restart keeps. */
const restart = (list: ListReads) => ListReads.parse(JSON.parse(JSON.stringify(list)));

it("marks a record that something else edited, added or deleted, once", () => {
  let list = noReads();
  expect(read(list, 4, [row(1, "a"), row(2, "b")])).toBe(false);
  expect(read(list, 5, [row(1, "a"), row(2, "c", 2)])).toBe(true);
  expect(read(list, 5, [row(1, "a"), row(2, "c", 2)])).toBe(false);
  list = restart(list);
  expect(read(list, 6, [row(1, "a"), row(2, "c", 2), row(3, "d")])).toBe(true);
  expect(read(list, 7, [row(2, "c", 2), row(3, "d")])).toBe(true);
  expect(read(list, 7, [row(2, "c", 2), row(3, "d")])).toBe(false);
});

it("says nothing when the list looks the same, whatever else its Collection saved", () => {
  const list = noReads();
  read(list, 4, [row(1, "a")]);
  expect(read(list, 9, [row(1, "a")])).toBe(false);
});

it("says nothing when only time or the widget's own sorting changed what shows", () => {
  const list = noReads();
  read(list, 4, [row(1, "a"), row(2, "b")]);
  expect(read(list, 4, [row(1, "a")])).toBe(false);
  expect(read(list, 4, [row(2, "b")], { search: "b" })).toBe(false);
});

it("marks a record edited elsewhere even when the search changed with it", () => {
  const list = noReads();
  read(list, 4, [row(1, "a"), row(2, "b")]);
  expect(read(list, 5, [row(2, "bb", 2)], { search: "b" })).toBe(true);
});

it("takes this widget's own edits, new records and deletions quietly", () => {
  const list = noReads();
  read(list, 4, [row(1, "a"), row(2, "b")]);
  listWrote(list, [{ result: { id: 1, version: 2 }, revision: 5 }]);
  expect(read(list, 5, [row(1, "x", 2), row(2, "b")])).toBe(false);
  listWrote(list, [{ result: { id: 3, version: 1 }, revision: 6 }]);
  expect(read(list, 6, [row(1, "x", 2), row(2, "b"), row(3, "c")])).toBe(false);
  listWrote(list, [{ result: { id: 2, version: 1, deleted: true }, revision: 7 }]);
  expect(read(list, 7, [row(1, "x", 2), row(3, "c")])).toBe(false);
});

it("tells its own edit from someone else's when one read shows both", () => {
  const start = () => {
    const list = noReads();
    read(list, 4, [row(1, "a"), row(2, "b")]);
    // Someone else saved revision 5 first.
    listWrote(list, [{ result: { id: 1, version: 2 }, revision: 6 }]);
    return list;
  };
  // What they changed is not in this list.
  expect(read(start(), 6, [row(1, "x", 2), row(2, "b")])).toBe(false);
  expect(read(start(), 6, [row(1, "x", 2), row(2, "c", 2)])).toBe(true);
  // They changed the same record after this widget did.
  expect(read(start(), 7, [row(1, "y", 3), row(2, "b")])).toBe(true);
});

it("marks a record this widget once edited when someone else deletes it", () => {
  const list = noReads();
  read(list, 4, [row(1, "a"), row(2, "b")]);
  listWrote(list, [{ result: { id: 1, version: 2 }, revision: 5 }]);
  read(list, 5, [row(1, "x", 2), row(2, "b")]);
  expect(read(list, 6, [row(2, "b")])).toBe(true);
});

it("takes a large import made here quietly, and the next outside change not", () => {
  const list = noReads();
  read(list, 4, [row(0, "a")]);
  const saved = Array.from({ length: 500 }, (_, i) => ({
    result: { id: i + 1, version: 1 },
    revision: i + 5,
  }));
  listWrote(list, saved);
  const rows = [row(0, "a"), ...saved.slice(0, 49).map((_, i) => row(i + 1, "new"))];
  expect(read(list, 504, rows, {}, { id: 49 })).toBe(false);
  expect(read(list, 505, [row(0, "b", 2), ...rows.slice(1)], {}, { id: 49 })).toBe(true);
});

it("ignores an answer from before the one it shows", () => {
  const list = noReads();
  read(list, 5, [row(1, "b", 2)]);
  expect(read(list, 4, [row(1, "a")])).toBe(false);
  expect(read(list, 5, [row(1, "b", 2)])).toBe(false);
});

it("marks a new group on a board", () => {
  const list = noReads();
  const groups = (revision: number, ...names: string[]) =>
    listRead(
      list,
      { operationId: "read", input: { groupBy: "f" } },
      { result: { groupBy: "f", groups: names, nextGroupCursor: null }, revision },
    );
  expect(groups(4, "Todo")).toBe(false);
  expect(groups(5, "Todo", "Done")).toBe(true);
});

it("marks a related record's new name, and not which names are needed", () => {
  const list = noReads();
  const names = (revision: number, ...rows: { id: string; name: string }[]) =>
    listRead(list, { operationId: "names" }, { result: { rows }, revision });
  expect(names(4, { id: "1", name: "Ada" })).toBe(false);
  expect(names(5, { id: "1", name: "Ada" }, { id: "2", name: "Bo" })).toBe(false);
  expect(names(6, { id: "1", name: "Ada L" })).toBe(true);
});

it("keeps no name, value or id a person would recognise", () => {
  const list = noReads();
  read(list, 4, [row(1, "Secret plan")], { search: "Secret" });
  listWrote(list, [{ result: { id: "Secret key", version: 2 }, revision: 5 }]);
  expect(JSON.stringify(list)).not.toContain("Secret");
});

it("marks a record edited elsewhere after a long list pushed it out", () => {
  const list = noReads();
  read(list, 4, [row(1, "a")]);
  for (let page = 0; page < 11; page += 1)
    read(
      list,
      4,
      Array.from({ length: 50 }, (_, i) => row(100 + page * 50 + i, "x")),
      { search: `${page}` },
    );
  expect(read(restart(list), 5, [row(1, "b", 2)])).toBe(true);
});

it("marks one edit once, though two views of the list show it", () => {
  const list = noReads();
  read(list, 4, [row(1, "a"), row(2, "b")]);
  read(list, 4, [row(1, "a")], { search: "a" });
  expect(read(list, 5, [row(1, "aa", 2)], { search: "a" })).toBe(true);
  expect(read(list, 5, [row(1, "aa", 2), row(2, "b")])).toBe(false);
  expect(read(list, 6, [row(1, "aa", 2), row(2, "b"), row(3, "c")])).toBe(true);
});

it("marks a record moved in or out of a filter once, though both views show it", () => {
  const start = () => {
    const list = noReads();
    read(list, 4, [row(1, "a"), row(2, "b")]);
    read(list, 4, [row(1, "a")], { search: "a" });
    return list;
  };
  // Record 2 now fits the search, and record 1 no longer does.
  const rows = [row(1, "z", 2), row(2, "ab", 2)];
  let list = start();
  expect(read(list, 6, rows)).toBe(true);
  expect(read(restart(list), 6, [row(2, "ab", 2)], { search: "a" })).toBe(false);
  list = start();
  expect(read(list, 6, [row(2, "ab", 2)], { search: "a" })).toBe(true);
  expect(read(restart(list), 6, rows)).toBe(false);
  expect(read(list, 7, rows)).toBe(true);
  // Something else changed since, so why it left is not known.
  list = start();
  read(list, 6, rows);
  expect(read(list, 7, [row(2, "ab", 2)], { search: "a" })).toBe(true);
});

it("marks a deleted record once, though two views showed it", () => {
  const list = noReads();
  read(list, 4, [row(1, "a"), row(2, "b")]);
  read(list, 4, [row(1, "a")], { search: "a" });
  expect(read(list, 5, [row(2, "b")])).toBe(true);
  expect(read(list, 5, [], { search: "a" })).toBe(false);
  expect(read(list, 5, [row(2, "b")])).toBe(false);
});

it("marks what a restored Collection changed, and what changes after it", () => {
  const back = (list: ListReads, revision: number, rows: AppBackendJson[], restored: boolean) =>
    listRead(
      list,
      { operationId: "read", input: {} },
      { result: { rows, nextCursor: null }, revision },
      restored,
    );
  const list = noReads();
  back(list, 9, [row(1, "b", 2)], true);
  // Asked for before the answer above came.
  expect(back(list, 4, [row(1, "a")], false)).toBe(false);
  expect(back(list, 4, [row(1, "a")], true)).toBe(true);
  expect(back(list, 4, [row(1, "a")], true)).toBe(false);
  expect(back(list, 5, [row(1, "c", 2)], true)).toBe(true);
  expect(back(list, 0, [], true)).toBe(true);
  expect(back(restart(list), 0, [], true)).toBe(false);
});
