import { expect, it } from "vitest";
import { readPageVersions, readVersionText, versionSittings } from "./pageVersions";

const answer = (result: unknown) => ({ ok: true, result });

it("reads a page's versions, and refuses a list it can't trust", () => {
  const versions = [{ momentId: "b", savedAtMs: 2 }];
  expect(readPageVersions(answer({ ok: true, headMomentId: "c", versions }))).toEqual({
    headMomentId: "c",
    scanLimited: false,
    versions,
  });
  expect(
    readPageVersions(answer({ ok: true, headMomentId: "c", versions: [], scanLimited: true })),
  ).toMatchObject({ scanLimited: true });
  expect(readPageVersions(answer({ ok: true, versions }))).toBeNull();
  expect(
    readPageVersions(answer({ ok: true, headMomentId: "c", versions: [{ momentId: "b" }] })),
  ).toBeNull();
  expect(readPageVersions({ ok: false })).toBeNull();
});

it("reads an empty version as text, and a refusal it doesn't know as unavailable", () => {
  expect(readVersionText(answer({ ok: true, text: "" }))).toEqual({ markdown: "" });
  expect(readVersionText(answer({ ok: true }))).toBeNull();
  expect(readVersionText(answer({ ok: false, refusal: "not-found" }))).toBe("not-found");
  expect(readVersionText(answer({ ok: false, refusal: "something-new" }))).toBe(
    "restore-unavailable",
  );
});

it("groups versions saved within five minutes of each other on one day", () => {
  const at = (day: number, hour: number, minute: number) =>
    new Date(2026, 0, day, hour, minute).getTime();
  const times = [
    at(2, 0, 1),
    at(1, 23, 59),
    at(1, 12, 9),
    at(1, 12, 5),
    at(1, 12, 0),
    at(1, 11, 54),
  ];
  const groups = versionSittings(
    times.map((savedAtMs, index) => ({ momentId: String(index), savedAtMs })),
  );
  expect(groups.map((group) => group.map((one) => one.momentId))).toEqual([
    ["0"],
    ["1"],
    ["2", "3", "4"],
    ["5"],
  ]);
});
