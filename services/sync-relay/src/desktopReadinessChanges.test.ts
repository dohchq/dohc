import { expect, it, vi } from "vitest";
import { notifyDesktopReadiness, observeDesktopReadiness } from "./desktopReadinessChanges";
import { notifyRelayWrite } from "./relayWriteChanges";

it("routes share and path changes without waking other waits or following global writes", async () => {
  const storage = {},
    first = vi.fn(),
    second = vi.fn(),
    otherStorage = vi.fn();
  const stops = [
    observeDesktopReadiness(
      storage,
      { shareId: "first", workspaceId: "workspace", path: "docs/a.md" },
      first,
    ),
    observeDesktopReadiness(
      storage,
      { shareId: "second", workspaceId: "workspace", path: "docs/b.md" },
      second,
    ),
    observeDesktopReadiness(
      {},
      { shareId: "first", workspaceId: "workspace", path: "docs/a.md" },
      otherStorage,
    ),
  ];
  notifyRelayWrite(storage);
  notifyDesktopReadiness(storage, { workspaceId: "workspace", path: "docs/a.md" });
  await new Promise<void>(queueMicrotask);
  expect(first).toHaveBeenCalledOnce();
  expect(second).not.toHaveBeenCalled();
  expect(otherStorage).not.toHaveBeenCalled();
  notifyDesktopReadiness(storage, { shareId: "second" });
  await new Promise<void>(queueMicrotask);
  expect(first).toHaveBeenCalledOnce();
  expect(second).toHaveBeenCalledOnce();
  notifyDesktopReadiness(storage, { shareId: "first" });
  stops.forEach((stop) => stop());
  await new Promise<void>(queueMicrotask);
  expect(first).toHaveBeenCalledOnce();
});
