import { expect, it } from "vitest";
import {
  prepareSharePath,
  sharedCollectionFolders,
  sharedCollectionLevel,
  visibleSharePath,
} from "./shareSelector";

it("prepared paths preserve validation and recheck each selector", () => {
  const prepared = prepareSharePath("Trip/Plans/day.md")!;
  expect(Object.isFrozen(prepared)).toBe(true);
  expect(visibleSharePath({ paths: ["Trip"], versionId: null }, prepared)).toBe(
    "Trip/Plans/day.md",
  );
  expect(visibleSharePath({ paths: ["Budget"], versionId: null }, prepared)).toBeNull();
  for (const path of [
    ".dohc/private",
    "Trip/.git/config",
    "Trip/../secret",
    "Trip/node_modules/a",
    "Trip/NODE_M~1/a",
  ]) {
    expect(prepareSharePath(path)).toBeNull();
  }
});

it("rejects a forged prepared-path object", () => {
  const prepared = prepareSharePath("Trip/a.md")!;
  const forged = Reflect.construct(prepared.constructor, ["Trip/../Secret.md"]);
  expect(forged).toBeInstanceOf(prepared.constructor);
  expect(visibleSharePath({ paths: ["Trip"], versionId: null }, forged as never)).toBeNull();
});

it("matches exact paths and slash ancestors, including overlapping scopes", () => {
  const scope = { paths: ["Trip", "Trip/Plans"], versionId: null };
  for (const path of ["Trip", "Trip/Plans", "Trip/Plans/day.md"])
    expect(visibleSharePath(scope, path)).toBe(path);
  for (const path of ["Trips/day.md", "Trip-old", "Budget/Trip"])
    expect(visibleSharePath(scope, path)).toBeNull();
});

it("selects a whole tracked version only when the selector has a version", () => {
  expect(visibleSharePath({ paths: [], versionId: "version" }, "Notes/a.md")).toBe("Notes/a.md");
  expect(visibleSharePath({ paths: [], versionId: null }, "Notes/a.md")).toBeNull();
});

it.each([
  ".env",
  "Trip/.env",
  "Trip/.env.local",
  "Trip/config.env",
  "Trip/.dohc/token",
  "../Trip/a.md",
  "/Trip/a.md",
  "node_modules/file",
])("excludes secret, ignored or invalid path %s", (path) => {
  expect(visibleSharePath({ paths: [], versionId: "version" }, path)).toBeNull();
});

it.each(["Trip/.dohc-access", "Trip/.DOHC-access", ".dohc-access"])(
  "hides the folder marker %s from every scope",
  (path) => {
    for (const scope of [
      { paths: ["Trip"], versionId: null },
      { paths: [], versionId: "version" },
      { paths: [], versionId: null, wholeWorkspace: true },
    ]) {
      expect(visibleSharePath(scope, path)).toBeNull();
    }
    expect(
      visibleSharePath({ paths: [], versionId: null, wholeWorkspace: true }, "Trip/access.yaml"),
    ).toBe("Trip/access.yaml");
  },
);

it("returns the normalized spelling that the relay previously served", () => {
  expect(visibleSharePath({ paths: ["Trip"], versionId: null }, "Trip\\a.md")).toBe("Trip/a.md");
});

it("selects every tracked path on main for a whole-workspace scope, and nothing for a malformed one", () => {
  const whole = { paths: [], versionId: null, wholeWorkspace: true };
  expect(visibleSharePath(whole, "Notes/new.md")).toBe("Notes/new.md");
  for (const path of [".env", "Trip/.dohc/token", "../a.md"])
    expect(visibleSharePath(whole, path)).toBeNull();
  expect(visibleSharePath({ ...whole, versionId: "version" }, "Notes/a.md")).toBeNull();
  expect(visibleSharePath({ ...whole, paths: ["Trip"] }, "Trip/a.md")).toBeNull();
});

it("reaches an included list's records and definition, and nothing else in or beside its folder", () => {
  const scope = { paths: ["canvas"], versionId: null, collectionFolders: ["Work/Tasks"] };
  for (const path of ["canvas/Plan.md", "Work/Tasks/collection.yaml", "Work/Tasks/A.MD"])
    expect(visibleSharePath(scope, path), path).toBe(path);
  for (const path of [
    "Work/Tasks",
    "Work/Tasks/automations.yaml",
    "Work/Tasks/photo.png",
    "Work/Tasks/Done/a.md",
    "Work/Tasks/Done/collection.yaml",
    "Work/Tasks-old/a.md",
    "Work/a.md",
    "work/tasks/a.md",
  ])
    expect(visibleSharePath(scope, path), path).toBeNull();
  // Included folders alone are no scope of their own for a saved version.
  expect(
    visibleSharePath({ paths: [], versionId: null, collectionFolders: [] }, "Work/Tasks/a.md"),
  ).toBeNull();
});

it("gives a list's records the share's level, and its definition only View", () => {
  for (const access of ["view", "comment", "edit"] as const) {
    expect(sharedCollectionLevel(["Tasks"], "Tasks/a.md", access)).toBe(access);
    expect(sharedCollectionLevel(["Tasks"], "Tasks/collection.yaml", access)).toBe("view");
    expect(sharedCollectionLevel(["Tasks"], "Tasks/automations.yaml", access)).toBeNull();
  }
});

it("counts only the lists that still sit in their folder as shared", () => {
  const selector = { paths: ["canvas"], versionId: null, collections: ["Tasks", "Contacts"] };
  expect(sharedCollectionFolders({ selector })).toEqual(["Tasks", "Contacts"]);
  expect(sharedCollectionFolders({ selector, endedCollections: ["Tasks"] })).toEqual(["Contacts"]);
  expect(sharedCollectionFolders({ selector: null })).toEqual([]);
});
