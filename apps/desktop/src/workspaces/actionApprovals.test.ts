import { expect, it, vi } from "vitest";
import { createActionApprovals, type AskedAction } from "./actionApprovals";

function setup() {
  const changed = vi.fn();
  const show = vi.fn(async (_workspaceId: string) => {});
  const run = vi.fn<AskedAction["run"]>(async () => null);
  const asked = (idempotencyKey: string, input = { days: 30 }): AskedAction => ({
    ...{ workspaceId: "home", action: "Clear old orders", collection: "Orders", askedBy: "Codex" },
    ...{ datasetId: "orders", operationId: "clear", input, idempotencyKey, run },
  });
  const approvals = createActionApprovals({ changed, show });
  const answer = async (decision: "run" | "decline") =>
    approvals.settle({
      ...{ workspaceId: "home", decision },
      requestId: approvals.list("home")[0]!.requestId,
    });
  return { approvals, asked, answer, show, run };
}

it("asks once for one call, however often it is sent, and runs it only on a yes", async () => {
  const { approvals, asked, answer, show, run } = setup();
  const [first, again] = [await approvals.ask(asked("a")), await approvals.ask(asked("a"))];
  expect([first.code, again.code]).toEqual(["needs_approval", "needs_approval"]);
  expect(approvals.list("home")).toMatchObject([
    { action: "Clear old orders", askedBy: "Codex", input: '{\n  "days": 30\n}' },
  ]);
  // A repeat never takes the person away from their work again.
  expect(show).toHaveBeenCalledOnce();
  expect(run).not.toHaveBeenCalled();
  // The same key with another input is another question.
  await approvals.ask(asked("a", { days: 1 }));
  expect(approvals.list("home")).toHaveLength(2);
  expect(approvals.list("elsewhere")).toEqual([]);

  expect(await answer("run")).toEqual({ refused: null });
  expect(run).toHaveBeenCalledOnce();
  expect(approvals.list("home")).toMatchObject([{ input: '{\n  "days": 1\n}' }]);
});

it("tells the caller a person declined, and says why an approved action did not run", async () => {
  const { approvals, asked, answer, run } = setup();
  await approvals.ask(asked("a"));
  await answer("decline");
  expect(run).not.toHaveBeenCalled();
  expect(await approvals.ask(asked("a"))).toMatchObject({ code: "declined" });
  expect(approvals.list("home")).toEqual([]);

  await approvals.ask(asked("b"));
  run.mockResolvedValueOnce({ code: "none", message: "No orders are that old." });
  expect(await answer("run")).toEqual({ refused: "No orders are that old." });
});

it("keeps the question when the run fails, and drops it when no window can show it", async () => {
  const { approvals, asked, answer, show, run } = setup();
  await approvals.ask(asked("a"));
  run.mockRejectedValueOnce(new Error("The server did not answer."));
  await expect(answer("run")).rejects.toThrow("The server did not answer.");
  expect(await answer("run")).toEqual({ refused: null });

  show.mockRejectedValueOnce(new Error("no window"));
  await expect(approvals.ask(asked("b"))).rejects.toThrow("could not open a window");
  expect(approvals.list("home")).toEqual([]);
});
