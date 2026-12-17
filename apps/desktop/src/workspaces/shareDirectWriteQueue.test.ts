import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PushShareDirectWritesResult } from "../ipc/bridgeContract";
import { createShareDirectWriteQueue, DIRECT_WRITE_PUSH_DELAY_MS } from "./shareDirectWriteQueue";

const NOTHING: PushShareDirectWritesResult = { status: "pushed", writes: [] };
const REFUSED: PushShareDirectWritesResult = {
  status: "pushed",
  writes: [{ result: "refused", paths: ["trip/packing/automations.yaml"], reason: "" }],
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function fixture() {
  const push = vi.fn<(workspaceId: string) => Promise<PushShareDirectWritesResult>>(
    async () => REFUSED,
  );
  const report = vi.fn<(workspaceId: string, result: PushShareDirectWritesResult) => void>();
  return { push, report, queue: createShareDirectWriteQueue({ push, report }) };
}

it("pushes once per view after a burst of saves settles, and reports it", async () => {
  const f = fixture();
  f.queue.edited("a");
  f.queue.edited("b");
  f.queue.edited("a");
  await vi.advanceTimersByTimeAsync(DIRECT_WRITE_PUSH_DELAY_MS);
  expect(f.push.mock.calls).toEqual([["b"], ["a"]]);
  expect(f.report.mock.calls).toEqual([
    ["b", REFUSED],
    ["a", REFUSED],
  ]);
});

it("runs one push per view at a time, and one more after it for a request during it", async () => {
  const f = fixture();
  let finish!: (result: PushShareDirectWritesResult) => void;
  f.push.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const opened = f.queue.pushNow("a");
  f.queue.edited("a");
  await vi.advanceTimersByTimeAsync(DIRECT_WRITE_PUSH_DELAY_MS);
  expect(f.push).toHaveBeenCalledTimes(1);
  finish(NOTHING);
  await expect(opened).resolves.toBeUndefined();
  await vi.waitFor(() => expect(f.push).toHaveBeenCalledTimes(2));
});

it("asks again after an ended share's answer, and turns a thrown push into a failure", async () => {
  const f = fixture();
  f.push.mockRejectedValueOnce(new Error("offline"));
  await expect(f.queue.pushNow("a")).resolves.toBeUndefined();
  expect(f.report).toHaveBeenLastCalledWith("a", {
    status: "failed",
    writes: [],
    errorMessage: "offline",
    lasting: false,
    pagesWaiting: null,
  });
  f.push.mockResolvedValueOnce({ status: "unavailable" });
  await expect(f.queue.pushNow("a")).resolves.toBeUndefined();
  expect(f.report).toHaveBeenLastCalledWith("a", { status: "unavailable" });
  f.push.mockResolvedValueOnce(NOTHING);
  await expect(f.queue.pushNow("a")).resolves.toBeUndefined();
  expect(f.push).toHaveBeenCalledTimes(3);
  expect(f.report).toHaveBeenCalledTimes(2);
});
