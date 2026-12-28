import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAgentChanges } from "./agentChanges";
import { FRESH_MS } from "./agentLights";

const SOON = 250;
const agent = { kind: "agent" };
const human = { kind: "human" };
const listEngineMoments = vi.fn();
const dataset = vi.fn();
const onFile = vi.fn();
const onList = vi.fn();
let changes: ReturnType<typeof createAgentChanges>;

const moment = (id: string, path: string, by = agent, recordedAtMs = Date.now()) => ({
  id,
  path,
  authors: [by],
  recordedAtMs,
});
const files = (moments: object[], nextCursor: unknown = null) => ({ moments, nextCursor });
const entry = (revision: number, by: object = agent, rest = {}) => ({
  revision,
  recordedAtMs: Date.now(),
  by,
  changesetBytes: 100,
  ...rest,
});
function lists(entries: { revision: number }[], tables = ["t1"]) {
  dataset.mockImplementation(async (input) => {
    if (input.action === "describe")
      return { kind: "description", dataset: { tables: tables.map((tableId) => ({ tableId })) } };
    const from = input.beforeRevision ?? Infinity;
    const page = entries.filter(({ revision }) => revision < from).slice(0, 2);
    const last = page.at(-1)?.revision ?? 1;
    return {
      kind: "history",
      headRevision: entries[0]?.revision ?? 0,
      entries: page,
      nextBeforeRevision: last > 1 ? last : null,
    };
  });
}
const placed = new Set(["l"]);
const reads = () => dataset.mock.calls.filter(([input]) => input.action === "history").length;

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  changes = createAgentChanges({
    api: { listEngineMoments, dataset } as never,
    workspaceId: "w",
    listPath: (id) => (placed.has(id) ? `${id}.dataset` : undefined),
    onFile,
    onList,
  });
});
afterEach(() => {
  changes.stop();
  vi.useRealTimers();
});

it("reports a file an agent changed, once, and not one a person changed", async () => {
  listEngineMoments.mockResolvedValue(files([moment("1", "a.md"), moment("2", "b.md", human)]));
  changes.changed({ workspaceId: "w" });
  changes.changed({ workspaceId: "w" });
  await vi.advanceTimersByTimeAsync(SOON);
  changes.changed({ workspaceId: "w" });
  await vi.advanceTimersByTimeAsync(SOON);
  expect(listEngineMoments).toHaveBeenCalledTimes(2);
  expect(onFile.mock.calls).toEqual([["a.md", false]]);
});

it("says when an agent's change deleted the file", async () => {
  listEngineMoments.mockResolvedValue(
    files([{ ...moment("1", "a.md"), operation: "delete" }, moment("2", "b.md")]),
  );
  changes.changed({});
  await vi.advanceTimersByTimeAsync(SOON);
  expect(onFile.mock.calls).toEqual([
    ["a.md", true],
    ["b.md", false],
  ]);
});

it("does not report changes from before it began, or ones that arrive late", async () => {
  listEngineMoments.mockResolvedValue(files([moment("1", "a.md", agent, Date.now() - 1)]));
  changes.changed({});
  await vi.advanceTimersByTimeAsync(SOON);
  listEngineMoments.mockResolvedValue(files([moment("2", "b.md")]));
  await vi.advanceTimersByTimeAsync(FRESH_MS + 1);
  changes.changed({});
  await vi.advanceTimersByTimeAsync(SOON);
  expect(onFile).not.toHaveBeenCalled();
});

it("reads on through a burst longer than one page", async () => {
  listEngineMoments
    .mockResolvedValueOnce(files([moment("2", "b.md", human)], "next"))
    .mockResolvedValueOnce(files([moment("1", "a.md")]));
  changes.changed({});
  await vi.advanceTimersByTimeAsync(SOON);
  expect(listEngineMoments.mock.calls[1]![0]).toMatchObject({ cursor: "next" });
  expect(onFile.mock.calls).toEqual([["a.md", false]]);
});

it("reads again after a failed read, and stops once nothing it could find is fresh", async () => {
  listEngineMoments.mockRejectedValueOnce(new Error("no"));
  listEngineMoments.mockResolvedValueOnce({ status: "updating" });
  listEngineMoments.mockResolvedValueOnce(files([moment("1", "a.md")]));
  changes.changed({});
  await vi.advanceTimersByTimeAsync(SOON + 3_000);
  expect(onFile.mock.calls).toEqual([["a.md", false]]);
  listEngineMoments.mockReset().mockRejectedValue(new Error("no"));
  changes.changed({});
  await vi.advanceTimersByTimeAsync(FRESH_MS * 10);
  expect(listEngineMoments).toHaveBeenCalledTimes(10);
});

it("leaves chat and other workspaces alone", async () => {
  changes.changed({ workspaceId: "other" });
  changes.changed({ workspaceId: "w", chatChanged: true, paths: [] });
  await vi.advanceTimersByTimeAsync(SOON);
  expect(listEngineMoments).not.toHaveBeenCalled();
});

it("reads when a chat change was joined with a change that names no files", async () => {
  listEngineMoments.mockResolvedValue(files([moment("1", "a.md")]));
  changes.changed({ workspaceId: "w", chatChanged: true });
  await vi.advanceTimersByTimeAsync(SOON);
  expect(onFile.mock.calls).toEqual([["a.md", false]]);
});

it("finds a list change made while it read an earlier one's pages", async () => {
  lists([entry(1, human)]);
  changes.listChanged("l");
  await vi.advanceTimersByTimeAsync(SOON);
  const page = (headRevision: number, entries: object[], nextBeforeRevision: number | null) =>
    dataset.mockResolvedValueOnce({ kind: "history", headRevision, entries, nextBeforeRevision });
  page(4, [entry(4, human), entry(3, human)], 3);
  page(5, [entry(2, human)], null);
  changes.listChanged("l");
  await vi.advanceTimersByTimeAsync(SOON);
  expect(onList).not.toHaveBeenCalled();
  lists([entry(5), entry(4, human)]);
  changes.listChanged("l");
  await vi.advanceTimersByTimeAsync(SOON);
  expect(onList.mock.calls).toEqual([["l", "t1"]]);
});

it("replays no older change of a list when its canvas is opened", async () => {
  lists([entry(1)]);
  changes.listChanged("later");
  await vi.advanceTimersByTimeAsync(30_000);
  placed.add("later");
  changes.placed();
  await vi.advanceTimersByTimeAsync(SOON);
  expect(reads()).toBe(0);
});

it.each([
  ["a change it left alone", 30_000, 0],
  ["a person's change just before", 28_000, 2_000],
])("lights no older agent change of a list after %s", async (_, first, then) => {
  const old = entry(1);
  lists([old]);
  changes.listChanged("placed later");
  await vi.advanceTimersByTimeAsync(first);
  if (then) changes.listChanged("placed later");
  await vi.advanceTimersByTimeAsync(then);
  placed.add("placed later");
  changes.placed();
  lists([entry(2, human), old]);
  changes.listChanged("placed later");
  await vi.advanceTimersByTimeAsync(SOON);
  expect(reads()).toBe(1);
  expect(onList).not.toHaveBeenCalled();
  lists([entry(3), entry(2, human), old]);
  changes.listChanged("placed later");
  await vi.advanceTimersByTimeAsync(SOON);
  expect(onList).toHaveBeenCalledOnce();
  placed.delete("placed later");
});

it("reports the table of a list an agent changed, back to the last revision it read", async () => {
  lists([entry(2, human), entry(1, human)]);
  changes.listChanged("l");
  await vi.advanceTimersByTimeAsync(SOON);
  expect(onList).not.toHaveBeenCalled();
  lists([entry(5, human), entry(4, human), entry(3), entry(2), entry(1)]);
  changes.listChanged("l");
  await vi.advanceTimersByTimeAsync(SOON);
  expect(onList.mock.calls).toEqual([["l", "t1"]]);
  changes.listChanged("l");
  await vi.advanceTimersByTimeAsync(SOON);
  expect(onList).toHaveBeenCalledTimes(1);
});

it("counts a change a person approved for an agent, and not one an automation made", async () => {
  lists([entry(1, agent, { automation: { name: "x" } })]);
  changes.listChanged("l");
  await vi.advanceTimersByTimeAsync(SOON);
  expect(onList).not.toHaveBeenCalled();
  lists([entry(2, human, { approvalAgent: "Claude" }), entry(1)]);
  changes.listChanged("l");
  await vi.advanceTimersByTimeAsync(SOON);
  expect(onList.mock.calls).toEqual([["l", "t1"]]);
});

it("reports every table an agent changed in a list with several, and none it left alone", async () => {
  lists(
    [
      entry(5, agent, { tableIds: ["t1"] }),
      entry(4, human, { tableIds: ["t3"] }),
      entry(3, agent, { tableIds: [] }),
      entry(2, agent, { tableIds: ["t2", "t1"] }),
    ],
    ["t1", "t2", "t3"],
  );
  changes.listChanged("l");
  await vi.advanceTimersByTimeAsync(SOON);
  expect(onList.mock.calls).toEqual([
    ["l", "t1"],
    ["l", "t2"],
  ]);
  expect(dataset).toHaveBeenCalledWith(expect.objectContaining({ tables: true }));
});

it("reports no table when the list has several and it can't be told, and asks again once its fields change", async () => {
  lists([entry(1)], ["t1", "t2"]);
  changes.listChanged("l");
  await vi.advanceTimersByTimeAsync(SOON);
  expect(onList).not.toHaveBeenCalled();
  lists([entry(2), entry(1)]);
  changes.listChanged("l", true);
  await vi.advanceTimersByTimeAsync(SOON);
  expect(onList.mock.calls).toEqual([["l", "t1"]]);
});

it("lights no list for a server's write that changed nothing", async () => {
  lists([entry(1, agent, { changesetBytes: 0 })]);
  changes.listChanged("l");
  await vi.advanceTimersByTimeAsync(SOON);
  expect(reads()).toBe(1);
  expect(onList).not.toHaveBeenCalled();
});

it("replays no older change of a list that left its canvas before it was read", async () => {
  const old = entry(1);
  lists([old]);
  placed.add("moved");
  changes.listChanged("moved");
  placed.delete("moved");
  await vi.advanceTimersByTimeAsync(30_000);
  placed.add("moved");
  changes.placed();
  lists([entry(2, human), old]);
  changes.listChanged("moved");
  await vi.advanceTimersByTimeAsync(SOON);
  expect(reads()).toBe(1);
  expect(onList).not.toHaveBeenCalled();
});

it("reads a list's change again when it could not be read, and no list that is on no canvas", async () => {
  dataset.mockRejectedValueOnce(new Error("busy"));
  changes.listChanged("gone");
  changes.listChanged("l");
  await vi.advanceTimersByTimeAsync(SOON);
  lists([entry(1)]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(onList.mock.calls).toEqual([["l", "t1"]]);
  expect(reads()).toBe(2);
});

it("reports a list an agent filled before it placed it", async () => {
  lists([entry(1)]);
  changes.listChanged("new");
  await vi.advanceTimersByTimeAsync(SOON);
  expect(reads()).toBe(0);
  placed.add("new");
  changes.placed();
  await vi.advanceTimersByTimeAsync(SOON);
  expect(onList.mock.calls).toEqual([["new", "t1"]]);
  changes.placed();
  await vi.advanceTimersByTimeAsync(SOON);
  expect(reads()).toBe(1);
});

it("does nothing more once stopped", async () => {
  listEngineMoments.mockResolvedValue(files([moment("1", "a.md")]));
  changes.changed({});
  changes.stop();
  await vi.advanceTimersByTimeAsync(SOON * 4);
  expect(listEngineMoments).not.toHaveBeenCalled();
});
