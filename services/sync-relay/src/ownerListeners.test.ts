import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ownerLogWaitGroup } from "./discussionActivity";
import { OwnerListeners } from "./ownerListeners";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function registry(caps?: ConstructorParameters<typeof OwnerListeners>[1]) {
  const wake = vi.fn();
  return { listeners: new OwnerListeners({ wake }, caps), wake };
}
const at = (sessionId: string, workspaceId = "a", ownerId = "owner") => ({
  workspaceId,
  ownerId,
  sessionId,
});

it("tells each computer about the other, never about itself", () => {
  const { listeners, wake } = registry();
  listeners.listen(at("laptop"));
  listeners.listen(at("laptop"));
  expect(listeners.anotherListens(at("laptop"))).toBe(false);
  expect(wake).not.toHaveBeenCalled();
  listeners.listen(at("desktop"));
  expect(listeners.anotherListens(at("laptop"))).toBe(true);
  expect(listeners.anotherListens(at("desktop"))).toBe(true);
  expect(listeners.anotherListens(at("laptop", "b"))).toBe(false);
  expect(wake).toHaveBeenCalledExactlyOnceWith(ownerLogWaitGroup("a"));
});

it("wakes waiting reads only when an answer changes", () => {
  const { listeners, wake } = registry();
  for (const id of ["one", "two", "three", "one", "two"]) listeners.listen(at(id));
  expect(wake).toHaveBeenCalledTimes(1);
  listeners.endSession("owner", "three");
  expect(wake).toHaveBeenCalledTimes(1);
  listeners.endSession("owner", "two");
  expect(wake).toHaveBeenCalledTimes(2);
  expect(listeners.anotherListens(at("one"))).toBe(false);
  listeners.endSession("owner", "one");
  expect(wake).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

it("counts a computer for 35 s after it last listened, and refreshes only one that counts", () => {
  const { listeners, wake } = registry();
  listeners.listen(at("laptop"));
  listeners.listen(at("desktop"));
  listeners.refresh(at("tablet"));
  expect(listeners.stats()).toEqual({ workspaces: 1, sessions: 2 });
  vi.advanceTimersByTime(20_000);
  listeners.refresh(at("laptop"));
  vi.advanceTimersByTime(14_999);
  expect(listeners.anotherListens(at("laptop"))).toBe(true);
  vi.advanceTimersByTime(1);
  expect(listeners.anotherListens(at("laptop"))).toBe(false);
  expect(wake).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(20_000);
  expect(listeners.stats()).toEqual({ workspaces: 0, sessions: 0 });
  expect(vi.getTimerCount()).toBe(0);
});

it("does not count a computer past a cap, and frees the room when one leaves", () => {
  const { listeners } = registry({
    maxWorkspaces: 2,
    maxWorkspacesPerOwner: 1,
    maxSessionsPerWorkspace: 2,
  });
  for (const id of ["one", "two", "three"]) listeners.listen(at(id));
  expect(listeners.anotherListens(at("three"))).toBe(false);
  expect(listeners.anotherListens(at("one"))).toBe(true);
  listeners.listen(at("one", "b"));
  listeners.listen(at("x", "c", "second"));
  listeners.listen(at("y", "d", "third"));
  expect(listeners.stats()).toEqual({ workspaces: 2, sessions: 3 });
  listeners.deleteAccount("owner");
  listeners.listen(at("y", "d", "third"));
  expect(listeners.stats()).toEqual({ workspaces: 2, sessions: 2 });
});

it("ends a sign-in or an account in every workspace it listens to", () => {
  const { listeners } = registry();
  for (const id of ["a", "b"]) {
    listeners.listen(at("laptop", id));
    listeners.listen(at("desktop", id));
  }
  listeners.listen(at("laptop", "c", "someone-else"));
  listeners.endSession("owner", "laptop");
  expect(listeners.stats()).toEqual({ workspaces: 3, sessions: 3 });
  listeners.deleteAccount("owner");
  expect(listeners.stats()).toEqual({ workspaces: 1, sessions: 1 });
});
