// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useArrivals } from "./JumpToLatest";

const at = (...times: number[]) =>
  times.map((createdAtMs) => ({ id: `m${createdAtMs}`, createdAtMs }));

function arrivals(up: boolean, messages: { id: string; createdAtMs: number }[], key = "a") {
  const hook = renderHook((props) => useArrivals(props.up, props.messages, props.key), {
    initialProps: { up, messages, key },
  });
  return {
    count: () => hook.result.current,
    show: (next: { up: boolean; messages: { id: string; createdAtMs: number }[]; key?: string }) =>
      hook.rerender({ key: "a", ...next }),
  };
}

describe("arrivals while scrolled up", () => {
  it("counts messages that arrive while the reader is scrolled up, and starts again at the end", () => {
    const view = arrivals(false, at(1, 2));
    view.show({ up: true, messages: at(1, 2) });
    expect(view.count()).toBe(0);
    view.show({ up: true, messages: at(1, 2, 3, 4) });
    expect(view.count()).toBe(2);
    view.show({ up: false, messages: at(1, 2, 3, 4) });
    expect(view.count()).toBe(0);
    view.show({ up: true, messages: at(1, 2, 3, 4) });
    expect(view.count()).toBe(0);
  });

  it("counts a message that arrives with the time of one shown, or earlier", () => {
    const view = arrivals(false, at(1, 5));
    view.show({ up: true, messages: at(1, 5) });
    view.show({
      up: true,
      messages: [
        ...at(1, 5),
        { id: "same-ms", createdAtMs: 5 },
        { id: "slow-clock", createdAtMs: 4 },
      ],
    });
    expect(view.count()).toBe(2);
  });

  it("counts no earlier page and no page that replaced the list", () => {
    const view = arrivals(true, at(5, 6));
    view.show({ up: true, messages: at(1, 2, 3, 5, 6) });
    expect(view.count()).toBe(0);
    view.show({ up: true, messages: at(3, 4, 5, 6) });
    expect(view.count()).toBe(0);
    view.show({ up: true, messages: at(5, 6, 7) });
    expect(view.count()).toBe(1);
  });

  it("starts from the first list it shows after the key changes", () => {
    const view = arrivals(true, at(1, 2));
    view.show({ up: true, messages: at(1, 2, 3) });
    expect(view.count()).toBe(1);
    view.show({ up: true, messages: [], key: "b" });
    expect(view.count()).toBe(0);
    view.show({ up: true, messages: at(10, 11), key: "b" });
    expect(view.count()).toBe(0);
    view.show({ up: true, messages: at(10, 11, 12), key: "b" });
    expect(view.count()).toBe(1);
  });
});
