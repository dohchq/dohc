// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { neutralPresentation, ownPresentation } from "./actorPresentation";
import { useArrivals } from "./JumpToLatest";

type Message = Parameters<typeof useArrivals>[1][number];

const at = (...times: number[]): Message[] =>
  times.map((createdAtMs) => ({
    id: `m${createdAtMs}`,
    threadId: "general",
    body: "Hello",
    createdAtMs,
    authorKind: "human",
    authorDisplayName: "Ada",
    presentation: neutralPresentation,
  }));

function arrivals(up: boolean, messages: Message[], key = "a") {
  const hook = renderHook((props) => useArrivals(props.up, props.messages, props.key), {
    initialProps: { up, messages, key },
  });
  return {
    count: () => hook.result.current.count,
    heard: () => hook.result.current.heard?.id ?? null,
    show: (next: { up: boolean; messages: Message[]; key?: string }) =>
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
      messages: [...at(1, 5), { ...at(5)[0]!, id: "same-ms" }, { ...at(4)[0]!, id: "slow-clock" }],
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

describe("arrivals at the end", () => {
  it("names each message someone else sends, not the first list or the reader's own", () => {
    const view = arrivals(false, []);
    view.show({ up: false, messages: at(1, 2) });
    expect(view.heard()).toBeNull();
    const mine = { ...at(3)[0]!, presentation: ownPresentation };
    view.show({ up: false, messages: [...at(1, 2), mine] });
    expect(view.heard()).toBeNull();
    view.show({ up: false, messages: [...at(1, 2), mine, ...at(4)] });
    expect(view.heard()).toBe("m4");
    view.show({ up: false, messages: [...at(1, 2), mine, ...at(4, 5)] });
    expect(view.heard()).toBe("m5");
    expect(view.count()).toBe(0);
  });
});
