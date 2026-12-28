// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Bounds, Move } from "./types";
import { hasUnsentSharedMoves } from "./unsentSharedMoves";
import { useSharedMoves } from "./useSharedMoves";

afterEach(cleanup);

const at = (x: number): Bounds => ({ x, y: 0, width: 400, height: 300 });
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

// The owner's canvas on the server, and the copy this computer last read.
function setup() {
  const server = new Map([
    ["note", at(0)],
    ["list", at(500)],
  ]);
  const copy = new Map(server);
  const send = vi.fn(async (moves: Move[]) => {
    if (moves.some(({ id, from }) => server.get(id)?.x !== from.x)) return false;
    for (const { id, to } of moves) server.set(id, to);
    return true;
  });
  const refresh = vi.fn(async () => {
    copy.clear();
    for (const [id, bounds] of server) copy.set(id, bounds);
  });
  const onChanged = vi.fn();
  const onFailed = vi.fn();
  const onDropped = vi.fn();
  const hook = renderHook(
    ({ enabled }: { enabled: boolean }) =>
      useSharedMoves({
        enabled,
        shownBounds: (id) => copy.get(id),
        savedBounds: (id) => copy.get(id),
        send,
        refresh,
        onChanged,
        onFailed,
        onDropped,
      }),
    { initialProps: { enabled: true } },
  );
  const moveAll = (moves: { id: string; to: Bounds }[]) =>
    act(() => hook.result.current.move(moves));
  const move = (id: string, to: Bounds) => moveAll([{ id, to }]);
  const held = (id: string) => hook.result.current.held.get(id)?.x;
  return { server, copy, send, refresh, onChanged, onFailed, onDropped, hook, move, moveAll, held };
}

it("shows a move at once and keeps it until a copy read after the server's answer", async () => {
  const h = setup();
  const answer = deferred<boolean>();
  const read = deferred<void>();
  h.send.mockImplementationOnce(() => answer.promise);
  h.refresh.mockImplementationOnce(() => read.promise);
  h.move("note", at(40));
  expect(h.held("note")).toBe(40);
  expect(h.send).toHaveBeenCalledExactlyOnceWith([{ id: "note", from: at(0), to: at(40) }]);
  await act(async () => answer.resolve(true));
  // The copy still has the old place, so letting go now would jump the widget back.
  expect(h.refresh).toHaveBeenCalledTimes(1);
  expect(h.held("note")).toBe(40);
  h.copy.set("note", at(40));
  await act(async () => read.resolve());
  expect(h.held("note")).toBeUndefined();
});

it("sends one request at a time, joins nudges and starts each from the last answer", async () => {
  const h = setup();
  const first = deferred<boolean>();
  h.send.mockImplementationOnce(() => first.promise);
  h.move("note", at(8));
  h.move("note", at(16));
  h.move("note", at(24));
  expect(h.send).toHaveBeenCalledTimes(1);
  h.server.set("note", at(8));
  await act(async () => first.resolve(true));
  await waitFor(() => expect(h.held("note")).toBeUndefined());
  expect(h.send.mock.calls).toEqual([
    [[{ id: "note", from: at(0), to: at(8) }]],
    [[{ id: "note", from: at(8), to: at(24) }]],
  ]);
  expect(h.copy.get("note")).toEqual(at(24));
  expect(h.onChanged).not.toHaveBeenCalled();
});

it("puts a widget back where its owner has it and says it changed", async () => {
  const h = setup();
  h.server.set("note", at(900));
  h.move("note", at(40));
  h.move("list", at(540));
  await waitFor(() => expect(h.held("list")).toBeUndefined());
  expect(h.held("note")).toBeUndefined();
  expect(h.copy).toEqual(
    new Map([
      ["note", at(900)],
      ["list", at(540)],
    ]),
  );
  expect(h.onChanged).toHaveBeenCalledExactlyOnceWith(["note"]);
  expect(h.onFailed).not.toHaveBeenCalled();
});

it("looks again after a lost answer before it says the move failed", async () => {
  const h = setup();
  h.send.mockImplementationOnce(async ([{ id, to }]) => {
    h.server.set(id, to);
    throw new Error("connection lost");
  });
  h.move("note", at(40));
  await waitFor(() => expect(h.held("note")).toBeUndefined());
  expect(h.copy.get("note")).toEqual(at(40));
  expect(h.onFailed).not.toHaveBeenCalled();

  // Offline, the move is undone here and nothing waits to be sent.
  const offline = new Error("offline");
  h.send.mockRejectedValueOnce(offline);
  h.refresh.mockRejectedValueOnce(offline);
  h.move("list", at(540));
  await waitFor(() => expect(h.onFailed).toHaveBeenCalledExactlyOnceWith(offline, ["list"]));
  await waitFor(() => expect(h.held("list")).toBeUndefined());
  expect(h.send).toHaveBeenCalledTimes(2);
});

it("drops waiting moves when access ends", async () => {
  const h = setup();
  const answer = deferred<boolean>();
  h.send.mockImplementationOnce(() => answer.promise);
  h.move("note", at(40));
  h.move("list", at(540));
  expect(hasUnsentSharedMoves()).toBe(true);
  h.hook.rerender({ enabled: false });
  expect(hasUnsentSharedMoves()).toBe(false);
  expect(h.hook.result.current.held.size).toBe(0);
  await act(async () => answer.resolve(true));
  h.move("list", at(560));
  expect(h.send).toHaveBeenCalledTimes(1);
  expect(h.hook.result.current.held.size).toBe(0);
  expect(h.onChanged).not.toHaveBeenCalled();
  // The server did make the note's move, so only the list went back.
  expect(h.onDropped).toHaveBeenCalledExactlyOnceWith(["list"]);
});

it("names a move the server refused once access has ended", async () => {
  const h = setup();
  const refused = new Error("refused");
  const read = deferred<void>();
  h.send.mockRejectedValueOnce(refused);
  h.refresh.mockImplementationOnce(() => read.promise);
  h.move("note", at(40));
  await waitFor(() => expect(h.refresh).toHaveBeenCalled());
  // The read that follows a refusal is often what brings the news.
  h.hook.rerender({ enabled: false });
  await act(async () => read.resolve());
  expect(h.onDropped).toHaveBeenCalledExactlyOnceWith(["note"], refused);
  expect(h.onFailed).not.toHaveBeenCalled();
});

it("sends widgets moved together in one request, and puts them all back when one changed", async () => {
  const h = setup();
  const both = (x: number) => [
    { id: "note", to: at(x) },
    { id: "list", to: at(500 + x) },
  ];
  h.moveAll(both(40));
  await waitFor(() => expect(h.held("list")).toBeUndefined());
  expect(h.send).toHaveBeenCalledExactlyOnceWith([
    { id: "note", from: at(0), to: at(40) },
    { id: "list", from: at(500), to: at(540) },
  ]);
  expect(h.copy.get("list")).toEqual(at(540));
  h.server.set("list", at(900));
  h.moveAll(both(80));
  await waitFor(() => expect(h.held("list")).toBeUndefined());
  expect(h.held("note")).toBeUndefined();
  expect(h.copy).toEqual(
    new Map([
      ["note", at(40)],
      ["list", at(900)],
    ]),
  );
  expect(h.onChanged).toHaveBeenCalledTimes(1);

  // An answer lost after the server made the moves still counts for all of them.
  h.send.mockImplementationOnce(async (moves) => {
    for (const { id, to } of moves) h.server.set(id, to);
    throw new Error("connection lost");
  });
  h.moveAll(both(120));
  await waitFor(() => expect(h.held("list")).toBeUndefined());
  expect(h.copy.get("note")).toEqual(at(120));
  expect(h.onFailed).not.toHaveBeenCalled();
});
