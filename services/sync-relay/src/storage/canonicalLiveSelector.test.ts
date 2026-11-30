import { validateUserWritePath } from "@dohc/workspace-core";
import { expect, it, vi } from "vitest";
import { canonicalLiveSelector } from "./liveDocumentAuthority";

vi.mock("@dohc/workspace-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@dohc/workspace-core")>();
  return { ...actual, validateUserWritePath: vi.fn(actual.validateUserWritePath) };
});

const share = (paths: string[]) => ({
  shareId: "share",
  workspaceId: "workspace",
  granterUserId: "owner",
  selectorJson: JSON.stringify({ paths, versionId: null }),
  createdAtMs: 0,
});

it("checks each live selector path once, and refuses a path that is not canonical every time", () => {
  const paths = Array.from({ length: 62 }, (_, index) => `notes/${index}.md`);
  for (let read = 0; read < 3; read++)
    expect(canonicalLiveSelector(share(paths), { paths, versionId: null, access: "edit" })).toBe(
      true,
    );
  expect(validateUserWritePath).toHaveBeenCalledTimes(62);

  const unnormalized = ["notes/./a.md"];
  for (let read = 0; read < 2; read++)
    expect(
      canonicalLiveSelector(share(unnormalized), {
        paths: unnormalized,
        versionId: null,
        access: "edit",
      }),
    ).toBe(false);
  expect(validateUserWritePath).toHaveBeenCalledTimes(64);
});
