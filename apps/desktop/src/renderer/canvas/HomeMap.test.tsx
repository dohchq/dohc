// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { deferred } from "../../testing/deferred";
import { stubDesktopBridge } from "../desktopBridge.fixture";
import { ResizeObserverStub } from "../layout.testSupport";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { newCanvas } from "./canvasStore";
import { HomeMap } from "./HomeMap";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("a late description cannot link a new home or send another batch for the old one", async () => {
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  const first = deferred<unknown>();
  const shared = "a".repeat(43);
  const describe = vi.fn(
    async ({ workspaceId, references }: { workspaceId: string; references: string[] }) => {
      if (workspaceId === "old") return first.promise;
      return {
        links: references.map((reference) => ({
          reference,
          open: { to: "file", path: reference === shared ? "Now.md" : reference + ".md" },
        })),
      };
    },
  );
  const read = vi.fn();
  stubDesktopBridge({ describeWorkReferences: describe, readWorkspaceText: read });
  const canvases = ["Garden", "Counter"].map((title, i) => {
    const layout = newCanvas(title);
    layout.cards = Array.from({ length: i ? 1 : 65 }, (_, n) => ({
      id: crypto.randomUUID(),
      z: n,
      bounds: { x: n * 400, y: 0, width: 320, height: 200 },
      reference: n === 0 ? shared : String(n).padStart(43, "b"),
    }));
    return {
      layout,
      style: "Paper",
      pinned: false,
      settled: false,
      drawing: false,
      activity: {
        room: title,
        canvas: layout.id,
        unread: i === 1,
        seen: undefined,
        watch: undefined,
      },
    };
  });
  const onWidget = vi.fn();
  const map = (workspaceId: string) => (
    <WorkspaceSessionProvider workspaceId={workspaceId}>
      <HomeMap
        workspaceId={workspaceId}
        current={canvases[0]!.layout.id}
        active={null}
        files={[]}
        revision={0}
        canvases={canvases}
        unavailable={0}
        refresh={vi.fn()}
        close={vi.fn()}
        onCanvas={vi.fn()}
        onWidget={onWidget}
      />
    </WorkspaceSessionProvider>
  );
  const { rerender } = render(map("old"));
  expect(describe).toHaveBeenCalledTimes(1);
  rerender(map("new"));
  await screen.findByRole("button", { name: "Trace Now on 2 canvases" });
  await act(async () => {
    first.resolve({ links: [{ reference: shared, open: { to: "file", path: "Old.md" } }] });
  });
  expect(
    describe.mock.calls.map(([input]) => [input.workspaceId, input.references.length]),
  ).toEqual([
    ["old", 64],
    ["new", 64],
    ["new", 1],
  ]);
  expect(screen.queryByText("Old")).toBeNull();
  expect(read).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Updates 1" }));
  expect(screen.getAllByRole("region")).toHaveLength(1);
  expect(screen.getByText("Unread in Room")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Now", exact: true }));
  expect(onWidget).toHaveBeenCalledWith(
    expect.objectContaining({ canvas: canvases[1]!.layout.id }),
  );
});
