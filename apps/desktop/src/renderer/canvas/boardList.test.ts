import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { trackBoardList } from "./boardList";

const source = {
  kind: "table" as const,
  path: "Trip board/dataset.json",
  datasetId: "list",
  tableId: "cards",
  name: "Trip board",
};
const nowhere = async () => false;
// The engine's record of one list. Every change moves its review token, and an edit its revision too.
let revision = 1;
let generation = 1;
let archived = false;
let apps: unknown[] = [];
let fails: string | undefined;
const dataset = vi.fn(async ({ action }: { action: string }) => {
  if (action === fails) throw Error("offline");
  if (action === "deletePreview")
    return {
      kind: "delete-preview",
      cursor: { revision },
      reviewToken: `${revision}:${generation}`,
      archived,
      apps,
    };
  archived = action === "archive";
  generation++;
  return { kind: "lifecycle-updated" };
});
beforeEach(() => {
  revision = generation = 1;
  archived = false;
  apps = [];
  fails = undefined;
  vi.stubGlobal("window", { dohcDesktop: { dataset } });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
const track = async () => (await trackBoardList("home", source, "Trip board"))!;

it("archives an untouched list, and restores it as often as asked", async () => {
  const list = await track();
  for (let i = 0; i < 2; i++) {
    expect(await list.archive(nowhere)).toBe(true);
    expect(archived).toBe(true);
    await list.restore();
    expect(archived).toBe(false);
  }
  expect(dataset.mock.calls.map(([input]) => input.action)).not.toContain("delete");
});

it.each([
  ["edited", () => void revision++],
  ["shared or connected to an app", () => void generation++],
])("keeps a list someone %s", async (_, change) => {
  const list = await track();
  change();
  expect(await list.archive(nowhere)).toBe(false);
  expect(archived).toBe(false);
});

it("keeps a list another widget uses", async () => {
  const list = await track();
  expect(await list.archive(async () => true)).toBe(false);
  expect(archived).toBe(false);
});

it("keeps a list another window started using just before it was archived", async () => {
  const list = await track();
  expect(await list.archive(async () => archived)).toBe(false);
  expect(archived).toBe(false);
});

it.each([
  ["edited", () => void revision++],
  ["connected to an app", () => void (apps = [{ appId: "shop" }])],
])("restores a list %s just before it was archived", async (_, change) => {
  const list = await track();
  const answer = dataset.getMockImplementation()!;
  dataset.mockImplementationOnce(answer).mockImplementationOnce((input) => {
    change();
    return answer(input);
  });
  expect(await list.archive(nowhere)).toBe(false);
  expect(archived).toBe(false);
});

it("restores a list it archived without hearing back, then leaves it alone", async () => {
  const list = await track();
  const answer = dataset.getMockImplementation()!;
  dataset.mockImplementationOnce(answer).mockImplementationOnce(async (input) => {
    await answer(input);
    throw Error("offline");
  });
  await expect(list.archive(nowhere)).rejects.toThrow("offline");
  expect(archived).toBe(true);
  await list.restore();
  expect(archived).toBe(false);
  expect(await list.archive(nowhere)).toBe(false);
});

it("never archives an edited list after a failed restore", async () => {
  const list = await track();
  fails = "restore";
  let asked = 0;
  await expect(list.archive(async () => asked++ > 0)).rejects.toThrow("offline");
  fails = undefined;
  await list.restore();
  expect(archived).toBe(false);
  expect(await list.archive(nowhere)).toBe(false);
});

it("keeps a list that changed while it was archived", async () => {
  const list = await track();
  await list.archive(nowhere);
  generation++;
  await list.restore();
  expect(await list.archive(nowhere)).toBe(false);
  expect(archived).toBe(false);
});

it("runs a quick Undo and Redo in order, even after one fails", async () => {
  const list = await track();
  fails = "archive";
  await expect(list.archive(nowhere)).rejects.toThrow("offline");
  fails = undefined;
  const undo = list.archive(nowhere);
  const redo = list.restore();
  expect(await undo).toBe(true);
  await redo;
  expect(archived).toBe(false);
});

it("leaves the list alone when it could not be read at first", async () => {
  fails = "deletePreview";
  expect(await trackBoardList("home", source, "Trip board")).toBeUndefined();
});
