import { isShareablePathList } from "@dohc/security-contract/share-selector";
import { expect, it, vi } from "vitest";
import { parseStoredAnyShareSelectorJson } from "./shareFilter";

vi.mock("@dohc/security-contract/share-selector", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@dohc/security-contract/share-selector")>();
  return { ...actual, isShareablePathList: vi.fn(actual.isShareablePathList) };
});

it("checks a stored selector's paths once, and refuses a path the relay never issues every time", () => {
  const paths = Array.from({ length: 62 }, (_, index) => `notes/${index}.md`);
  const stored = JSON.stringify({ paths, versionId: null });
  for (let read = 0; read < 3; read++)
    expect(parseStoredAnyShareSelectorJson(stored)).toEqual({ paths, versionId: null });
  expect(isShareablePathList).toHaveBeenCalledTimes(1);

  const secret = JSON.stringify({ paths: ["notes/.env"], versionId: null });
  expect(parseStoredAnyShareSelectorJson(secret)).toBeNull();
  expect(parseStoredAnyShareSelectorJson(secret)).toBeNull();
  expect(isShareablePathList).toHaveBeenCalledTimes(3);
});
