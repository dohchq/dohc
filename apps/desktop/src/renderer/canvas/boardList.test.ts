import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { boardDiscard } from "./boardList";

const source = {
  kind: "table" as const,
  path: "Trip board/dataset.json",
  datasetId: "list",
  tableId: "cards",
  name: "Trip board",
};
const dataset = vi.fn();
const deleteWorkspacePath = vi.fn(async () => ({ trashed: true }));
const ctx = { workspaceId: "home", notice: vi.fn(), report: vi.fn(), refresh: vi.fn() };
let revision = 1;
let apps: unknown[] = [];
beforeEach(() => {
  revision = 1;
  apps = [];
  dataset.mockImplementation(async ({ action }: { action: string }) =>
    action === "deletePreview"
      ? { kind: "delete-preview", cursor: { revision }, reviewToken: "token", apps }
      : { kind: action === "delete" ? "deleted" : "lifecycle-updated" },
  );
  vi.stubGlobal("window", { dohcDesktop: { dataset, deleteWorkspacePath } });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
const discard = () => boardDiscard(ctx as never, source, "Trip board");
const actions = () => dataset.mock.calls.map(([input]) => input.action);

it("removes an untouched list and only its own files", async () => {
  await (
    await discard()
  )(false);
  expect(actions()).toEqual(["deletePreview", "archive", "deletePreview", "delete"]);
  expect(deleteWorkspacePath.mock.calls.map(([input]: any) => input)).toEqual([
    ...["operations.js", "schema.sql", "dataset.json"].map((file) => ({
      workspaceId: "home",
      relativePath: "Trip board/" + file,
      expectedVersionId: "main",
    })),
    { workspaceId: "home", relativePath: "Trip board", emptyFolderOnly: true },
  ]);
  expect(ctx.notice).not.toHaveBeenCalled();
});

it.each([
  ["someone edited", () => void revision++],
  ["an app uses", () => void apps.push({})],
])("restores a list that %s", async (_, change) => {
  const run = await discard();
  change();
  await run(false);
  expect(actions()).toEqual(["deletePreview", "archive", "deletePreview", "restore"]);
  expect(deleteWorkspacePath).not.toHaveBeenCalled();
  expect(ctx.notice).toHaveBeenCalledWith("Trip board is still in your Library.");
});

it("leaves a list shown elsewhere alone", async () => {
  await (
    await discard()
  )(true);
  expect(actions()).toEqual(["deletePreview"]);
  expect(ctx.notice).toHaveBeenCalledWith("Trip board is still in your Library.");
});

it("restores the list when its deletion fails", async () => {
  const run = await discard();
  const { getMockImplementation } = dataset;
  const answer = getMockImplementation()!;
  dataset.mockImplementation(async (input) => {
    if (input.action === "delete") throw Error("offline");
    return answer(input);
  });
  await run(false);
  expect(actions().at(-1)).toBe("restore");
  expect(deleteWorkspacePath).not.toHaveBeenCalled();
  expect(ctx.report).toHaveBeenCalledOnce();
});
