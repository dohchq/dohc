// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WindowAccountAnswer } from "../ipc/bridgeContract";
import { AccountGate } from "./AccountGate";
import {
  accountIsOpen,
  hearListAccount,
  holdAccountWork,
  listAccount,
  resetListAccountForTests,
  startListAccount,
  useListAccount,
} from "./listAccount";

let answers = 0;
const says = (
  account: string | null,
  changes: number,
  more: Partial<WindowAccountAnswer> = {},
): WindowAccountAnswer => ({
  account,
  expired: false,
  relay: null,
  changes,
  answer: ++answers,
  ...more,
});

let broadcast: (event: unknown) => void = () => {};
const onBridge = (cloudStatus?: () => Promise<unknown>) => {
  Object.defineProperty(window, "dohcDesktop", {
    configurable: true,
    value: {
      ...(cloudStatus ? { cloudStatus: vi.fn(cloudStatus) } : {}),
      onCloudSessionChanged: (listener: (event: unknown) => void) => {
        broadcast = listener;
        return () => {
          broadcast = () => {};
        };
      },
    },
  });
  return window.dohcDesktop.cloudStatus as unknown as ReturnType<typeof vi.fn>;
};
const settle = (account: WindowAccountAnswer) =>
  act(async () => broadcast({ sessionKey: null, phase: "ready", settled: true, account }));
const begin = (account: WindowAccountAnswer) =>
  act(async () => broadcast({ sessionKey: null, phase: "changing", settled: false, account }));

let log: string[] = [];
let stop: () => void = () => {};
function List() {
  const { account } = useListAccount();
  useEffect(() => {
    log.push(`open ${account}`);
    return () => {
      log.push(`close ${account} while ${listAccount().phase}`);
      queueMicrotask(() => log.push(`late ${account} while ${listAccount().phase}`));
    };
  }, []);
  return <p>list of {account ?? "nobody"}</p>;
}
const gate = () =>
  render(
    <AccountGate pending={<p>loading</p>}>
      <List />
    </AccountGate>,
  );

beforeEach(() => {
  answers = 0;
  log = [];
  stop = holdAccountWork({
    park: (account) => log.push(`park ${account}`),
    claim: (account) => log.push(`claim ${account}`),
  });
});
afterEach(() => {
  cleanup();
  stop();
  resetListAccountForTests();
  vi.useRealTimers();
  Reflect.deleteProperty(window, "dohcDesktop");
});

describe("the first answer", () => {
  it("opens no list until main has said whose it is", async () => {
    let answer: (status: unknown) => void = () => {};
    onBridge(() => new Promise((resolve) => (answer = resolve)));
    gate();
    expect(screen.queryByText("loading")).not.toBeNull();
    await act(async () => answer({ settled: true, account: says("a", 1) }));
    expect(screen.queryByText("list of a")).not.toBeNull();
    expect(log.filter((line) => !line.startsWith("claim"))).toEqual(["open a"]);
  });

  it("opens as nobody when the answer never comes, and gives what was typed to the account found later", async () => {
    vi.useFakeTimers();
    onBridge(() => new Promise(() => {}));
    gate();
    await act(async () => vi.advanceTimersByTimeAsync(2_900));
    expect(screen.queryByText("loading")).not.toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(screen.queryByText("list of nobody")).not.toBeNull();
    await settle(says("a", 1));
    expect(screen.queryByText("list of a")).not.toBeNull();
    expect(log.slice(-3)).toEqual(["park null", "claim a", "open a"]);
    expect(log).toContain("close null while closing");
  });

  it("asks again when the question fails, opens as nobody at the limit, and still hears a later answer", async () => {
    vi.useFakeTimers();
    let works = false;
    const asked = onBridge(async () => {
      if (!works) throw Error("The saved sign-in could not be read.");
      return { settled: true, account: says("a", 1) };
    });
    gate();
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(asked.mock.calls.length).toBeGreaterThan(1);
    expect(screen.queryByText("loading")).not.toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(2_100));
    expect(screen.queryByText("list of nobody")).not.toBeNull();
    const before = asked.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(asked.mock.calls.length - before).toBeLessThanOrEqual(1);
    works = true;
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(screen.queryByText("list of a")).not.toBeNull();
    const last = asked.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(asked.mock.calls.length).toBe(last);
  });

  it("reopens nothing when a late first answer says nobody too", async () => {
    vi.useFakeTimers();
    onBridge(() => new Promise(() => {}));
    gate();
    await act(async () => vi.advanceTimersByTimeAsync(3_100));
    await settle(says(null, 0));
    expect(log).toEqual(["open null"]);
  });

  it("is nobody at once where there is no account to ask about", () => {
    onBridge();
    gate();
    expect(screen.queryByText("list of nobody")).not.toBeNull();
  });

  it("asks main once for the whole window", async () => {
    const asked = onBridge(async () => ({ settled: true, account: says("a", 1) }));
    startListAccount();
    gate();
    gate();
    await act(async () => {});
    expect(asked).toHaveBeenCalledOnce();
  });
});

describe("another account", () => {
  const openAs = async (account: string | null, changes: number) => {
    onBridge(async () => ({ settled: true, account: says(account, changes) }));
    gate();
    await act(async () => {});
    log = [];
  };

  it("closes every list, then changes hands, then opens", async () => {
    await openAs("a", 1);
    await settle(says("b", 2));
    expect(log).toEqual([
      "close a while closing",
      "late a while closing",
      "park a",
      "claim b",
      "open b",
    ]);
    expect(accountIsOpen("b")).toBe(true);
    expect(accountIsOpen("a")).toBe(false);
  });

  it("takes the steps with no list open", async () => {
    await openAs("a", 1);
    cleanup();
    await act(async () => {});
    log = [];
    await settle(says(null, 2));
    expect(log).toEqual(["park a"]);
  });

  it("closes the lists of the same account when another was in between", async () => {
    await openAs("a", 1);
    await settle(says("a", 3));
    expect(log).toEqual([
      "close a while closing",
      "late a while closing",
      "park a",
      "claim a",
      "open a",
    ]);
  });

  it("finishes one change before the next, and never shows the one in between", async () => {
    await openAs("a", 1);
    await act(async () => {
      hearListAccount(says("b", 2), true);
      hearListAccount(says("a", 3), true);
    });
    expect(log.filter((line) => !line.startsWith("late"))).toEqual([
      "close a while closing",
      "park a",
      "claim b",
      "park b",
      "claim a",
      "open a",
    ]);
  });

  it("changes nothing until the sign-in has settled", async () => {
    await openAs("a", 1);
    await begin(says("b", 2));
    expect(log).toEqual([]);
    expect(listAccount()).toMatchObject({ account: "a", changing: true });
    await settle(says("a", 3));
    expect(listAccount()).toMatchObject({ account: "a", changing: false });
  });

  it("ignores an answer older than one it has heard, settled or not", async () => {
    await openAs("a", 1);
    const late = says("b", 2);
    await begin(says("a", 3));
    await settle(late);
    expect(listAccount()).toMatchObject({ account: "a", changing: true });
  });

  it("ignores a broadcast that names no account", async () => {
    await openAs("a", 1);
    await act(async () => broadcast({ sessionKey: "b", phase: "ready", settled: true }));
    expect(log).toEqual([]);
  });
});

describe("the same account", () => {
  it.each([
    ["signs in again", {}],
    ["runs out of its session", { expired: true }],
    ["has another relay address", { relay: "https://two.test" }],
  ])("closes nothing when it %s", async (_, more) => {
    onBridge(async () => ({ settled: true, account: says("a", 1) }));
    gate();
    await act(async () => {});
    log = [];
    const changed = vi.fn();
    const end = holdAccountWork({ changed });
    await settle(says("a", 1, more));
    expect(log).toEqual([]);
    expect(listAccount()).toMatchObject(more);
    if (Object.keys(more).length)
      expect(changed).toHaveBeenCalledWith(
        expect.objectContaining(more),
        expect.objectContaining({ expired: false, relay: null }),
      );
    end();
  });
});
