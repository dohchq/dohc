// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatReadHeld, chatReadHolds } from "./chatReadHolds";

afterEach(() => vi.unstubAllGlobals());

function freshStore() {
  vi.stubGlobal("dohcDesktop", {});
  return chatReadHolds();
}

describe("chat read holds", () => {
  it("masks every read while in flight, then only reads taken before landing", () => {
    const store = freshStore();
    const before = store.nextRead();
    const read = store.hold("ws", "general");
    const during = store.nextRead();
    expect(chatReadHeld(store.snapshot(), "ws", "general", before)).toBe(true);
    expect(chatReadHeld(store.snapshot(), "ws", "general", during)).toBe(true);

    read.landed();
    const after = store.nextRead();
    expect(chatReadHeld(store.snapshot(), "ws", "general", before)).toBe(true);
    expect(chatReadHeld(store.snapshot(), "ws", "general", during)).toBe(true);
    expect(chatReadHeld(store.snapshot(), "ws", "general", after)).toBe(false);
    expect(chatReadHeld(store.snapshot(), "ws", "random", before)).toBe(false);
    expect(chatReadHeld(store.snapshot(), "other", "general", before)).toBe(false);
  });

  it("drops a failed press and keeps an overlapping one", () => {
    const store = freshStore();
    const first = store.hold("ws", "general");
    const second = store.hold("ws", "general");
    const read = store.nextRead();
    first.failed();
    expect(chatReadHeld(store.snapshot(), "ws", "general", read)).toBe(true);
    second.failed();
    expect(chatReadHeld(store.snapshot(), "ws", "general", read)).toBe(false);
    expect(store.snapshot()).toEqual([]);
  });

  it("tells only that workspace's readers when a press settles", () => {
    const store = freshStore();
    const ws = vi.fn();
    const other = vi.fn();
    const changed = vi.fn();
    const stops = [
      store.onSettled("ws", ws),
      store.onSettled("other", other),
      store.subscribe(changed),
    ];

    const landed = store.hold("ws", "general");
    expect(changed).toHaveBeenCalledTimes(1);
    expect(ws).not.toHaveBeenCalled();
    landed.landed();
    store.hold("ws", "random").failed();
    expect(ws).toHaveBeenCalledTimes(2);
    expect(other).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalledTimes(4);

    for (const stop of stops) stop();
    store.hold("ws", "general").landed();
    expect(ws).toHaveBeenCalledTimes(2);
  });

  it("keeps one store per bridge", () => {
    const store = freshStore();
    expect(chatReadHolds()).toBe(store);
    expect(freshStore()).not.toBe(store);
  });
});
