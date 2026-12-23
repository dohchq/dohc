import { expect, it, vi } from "vitest";
import {
  filterOpForShare,
  pathVisibleThroughShare,
  type WorkspaceFileSelector,
} from "./shareFilter";
import { moment } from "./testing";

const checked = vi.hoisted(() => vi.fn<(path: string) => void>());
vi.mock("@dohc/workspace-core", async (original) => {
  const core = await original<typeof import("@dohc/workspace-core")>();
  return {
    ...core,
    validateUserWritePath: (...args: Parameters<typeof core.validateUserWritePath>) => {
      checked(args[0]);
      return core.validateUserWritePath(...args);
    },
  };
});

// A member's first sync filters every edit in the workspace, and checking paths was
// most of its time. An edit names its file up to four times.
it("checks an edit's path a few times for a member, not once per field and step", () => {
  const levelAt = () => "view" as const;
  const selector = {
    paths: [],
    versionId: null,
    wholeWorkspace: true,
    levelAt,
    reach: { levelAt, objectVisible: () => true },
  } as unknown as WorkspaceFileSelector;
  const { payload } = moment("docs/plan.md", "after", {
    beforeContent: "before",
    beforePath: "docs/plan.md",
    payload: { beforePath: "docs/plan.md" },
  });
  checked.mockClear();
  expect(filterOpForShare(selector, "moment.append", JSON.stringify(payload)).allowed).toBe(true);
  expect(checked.mock.calls.length).toBeGreaterThan(0);
  expect(checked.mock.calls.length).toBeLessThanOrEqual(4);
});

it("refuses a missing path", () => {
  const selector = { paths: ["docs"], versionId: null, access: "view" as const };
  expect(pathVisibleThroughShare(selector, "docs/plan.md")).toBe(true);
  expect(pathVisibleThroughShare(selector, null as unknown as string)).toBe(false);
});
