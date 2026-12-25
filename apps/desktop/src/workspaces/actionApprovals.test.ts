import { expect, it, vi } from "vitest";
import { createActionApprovals, type AskedAction } from "./actionApprovals";

function setup() {
  const changed = vi.fn();
  const show = vi.fn(async (_workspaceId: string) => {});
  const run = vi.fn<AskedAction["run"]>(async () => null);
  const asked = (idempotencyKey: string, more: Partial<AskedAction> = {}): AskedAction => ({
    ...{ workspaceId: "home", action: "Clear old orders", collection: "Orders", askedBy: "Codex" },
    ...{ datasetId: "orders", operationId: "clear", input: { days: 30 }, idempotencyKey, run },
    ...{ agentId: "codex", rulesSha256: "first", operation: "clearOld" },
    ...{ datasetPath: "orders/dataset.json", ...more },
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
  await approvals.ask(asked("a", { input: { days: 1 } }));
  expect(approvals.list("home")).toHaveLength(2);
  expect(approvals.list("elsewhere")).toEqual([]);

  expect(await answer("run")).toEqual({ refused: null });
  expect(run).toHaveBeenCalledOnce();
  expect(approvals.list("home")).toMatchObject([{ input: '{\n  "days": 1\n}' }]);
});

it("asks again under other rules or for another agent, so a yes only covers what the person saw", async () => {
  const { approvals, asked, answer, show, run } = setup();
  await approvals.ask(asked("a"));
  const [first] = approvals.list("home");
  const changed = vi.fn(async () => null);
  await approvals.ask(asked("a", { rulesSha256: "second", run: changed }));
  const [second, ...others] = approvals.list("home");
  expect([second!.requestId === first!.requestId, others]).toEqual([false, []]);
  expect(show).toHaveBeenCalledTimes(2);
  await approvals.ask(asked("a", { rulesSha256: "second", agentId: null, askedBy: null }));
  expect(approvals.list("home").map(({ askedBy }) => askedBy)).toEqual(["Codex", null]);
  await answer("run");
  expect([changed, run].map(({ mock }) => mock.calls.length)).toEqual([1, 0]);

  await approvals.ask(asked("b"));
  approvals.rulesChanged("home", "customers");
  expect(approvals.list("home")).toHaveLength(1);
  approvals.rulesChanged("home", "orders");
  expect(approvals.list("home")).toEqual([]);
  await approvals.ask(asked("b"));
  await answer("decline");
  approvals.rulesChanged("home", "orders");
  expect(approvals.declined(asked("b"))).toBeNull();
});

it("closes the same call from another agent once it has saved, declined or not", async () => {
  const { approvals, asked, answer } = setup();
  const from = (agentId: string | null, key: string) => asked(key, { agentId });
  await approvals.ask(from("codex", "a"));
  await approvals.ask(from(null, "a"));
  await answer("decline");
  expect(await answer("run")).toEqual({ refused: null });
  expect(approvals.declined(from("codex", "a"))).toBeNull();

  await approvals.ask(from("codex", "b"));
  await approvals.ask(from(null, "b"));
  await answer("run");
  expect(approvals.list("home")).toEqual([]);
  // One that was on its way from a third agent opens no new question.
  expect((await approvals.ask(from("claude", "b"))).message).toContain("just ran");
  expect(approvals.list("home")).toEqual([]);
});

it("runs the newest try, and passes on the action's own refusal in the same code", async () => {
  const { approvals, asked, answer, run } = setup();
  await approvals.ask(asked("a"));
  const own = { code: "needs_approval", message: "A manager has to review this." };
  const newest = vi.fn(async () => own);
  await approvals.ask(asked("a", { run: newest, datasetPath: "moved/dataset.json" }));
  expect(approvals.list("home")).toMatchObject([{ datasetPath: "moved/dataset.json" }]);
  expect(await answer("run")).toEqual({ refused: own.message });
  expect([run, newest].map(({ mock }) => mock.calls.length)).toEqual([0, 1]);
  expect(await approvals.ask(asked("a"))).toEqual(own);
  expect(approvals.list("home")).toEqual([]);
  // Later it may save, so the call after that asks.
  await approvals.ask(asked("a"));
  expect(approvals.list("home")).toHaveLength(1);
});

it("tells the caller a person declined, and says why an approved action did not run", async () => {
  const { approvals, asked, answer, run } = setup();
  await approvals.ask(asked("a"));
  expect(approvals.declined(asked("a"))).toBeNull();
  await answer("decline");
  expect(run).not.toHaveBeenCalled();
  expect(approvals.declined(asked("a"))).toMatchObject({ code: "declined" });
  expect(await approvals.ask(asked("a"))).toMatchObject({ code: "declined" });
  expect(approvals.list("home")).toEqual([]);

  await approvals.ask(asked("b"));
  run.mockResolvedValueOnce({ code: "none", message: "No orders are that old." });
  expect(await answer("run")).toEqual({ refused: "No orders are that old." });
});

it("never calls a run that may have saved declined, and closes the question once it has saved", async () => {
  const { approvals, asked, answer, run } = setup();
  const lost = async () => {
    run.mockRejectedValueOnce(new Error("The server did not answer"));
    await expect(answer("run")).rejects.toThrow(
      "The server did not answer. The action may have run anyway.",
    );
  };
  await approvals.ask(asked("a"));
  await lost();
  await answer("decline");
  expect(approvals.declined(asked("a"))).toBeNull();

  await approvals.ask(asked("b"));
  await lost();
  approvals.saved(asked("b"));
  expect(approvals.list("home")).toEqual([]);
  // Those already on their way when it saved don't ask about it again.
  for (const _late of [1, 2])
    expect((await approvals.ask(asked("b"))).message).toContain("just ran");
  expect(approvals.list("home")).toEqual([]);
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
