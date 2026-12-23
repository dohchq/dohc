import { expect, it, vi } from "vitest";
import { onNetworkReturn } from "./networkReturn";

type State = { isConnected?: boolean };

function phone(initial: Promise<State>) {
  let report: (state: State) => void = () => {};
  const remove = vi.fn();
  const returned = vi.fn();
  const stop = onNetworkReturn(
    {
      getNetworkStateAsync: () => initial,
      addNetworkStateListener(listener) {
        report = listener;
        return { remove };
      },
    },
    returned,
  );
  return { report: (isConnected?: boolean) => report({ isConnected }), returned, remove, stop };
}

it("says once that the network is back, however often the phone reports it", async () => {
  const { report, returned, remove, stop } = phone(Promise.resolve({ isConnected: true }));
  await Promise.resolve();
  report(true);
  expect(returned).not.toHaveBeenCalled();
  report(false);
  report(false);
  expect(returned).not.toHaveBeenCalled();
  report(true);
  report(true);
  expect(returned).toHaveBeenCalledOnce();
  report(false);
  report(undefined);
  report(true);
  expect(returned).toHaveBeenCalledTimes(2);
  stop();
  expect(remove).toHaveBeenCalledOnce();
});

it("notices the first network of a phone that started without one", async () => {
  const { report, returned } = phone(Promise.resolve({ isConnected: false }));
  await Promise.resolve();
  report(true);
  expect(returned).toHaveBeenCalledOnce();
});

it("keeps what was reported over a slower or failed first answer", async () => {
  let answer: (state: State) => void = () => {};
  const slow = phone(new Promise((resolve) => (answer = resolve)));
  slow.report(true);
  answer({ isConnected: false });
  await Promise.resolve();
  slow.report(true);
  expect(slow.returned).not.toHaveBeenCalled();
  const failed = phone(Promise.reject(new Error("no answer")));
  await Promise.resolve();
  failed.report(false);
  failed.report(true);
  expect(failed.returned).toHaveBeenCalledOnce();
});
