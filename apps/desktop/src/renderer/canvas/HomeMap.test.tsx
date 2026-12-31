// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { newCanvas, type WorkCard } from "@dohc/workspace-contracts/canvas";
import type { ComponentProps } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { deferred } from "../../testing/deferred";
import { stubDesktopBridge } from "../desktopBridge.fixture";
import { ResizeObserverStub } from "../layout.testSupport";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { HomeMap } from "./HomeMap";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function canvas(title: string, ...references: string[]) {
  const cards: WorkCard[] = references.map((reference, z) => ({
    id: crypto.randomUUID(),
    z,
    bounds: { x: z * 400, y: 0, width: 320, height: 200 },
    reference,
  }));
  return {
    layout: { ...newCanvas(title), cards },
    style: "Paper",
    pinned: false,
    settled: false,
    drawing: false,
    activity: undefined,
  };
}

function showMap(...canvases: ComponentProps<typeof HomeMap>["canvases"]) {
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  const onWidget = vi.fn();
  const onCanvas = vi.fn();
  const bubble = vi.fn();
  const files = [] as const;
  const map = (revision: number, workspaceId = "home") => (
    <WorkspaceSessionProvider workspaceId={workspaceId}>
      <div onKeyDown={bubble}>
        <HomeMap
          workspaceId={workspaceId}
          current={canvases[0]!.layout.id}
          active={null}
          files={files}
          revision={revision}
          canvases={canvases}
          unavailable={0}
          refresh={vi.fn()}
          close={vi.fn()}
          onCanvas={onCanvas}
          onWidget={onWidget}
        />
      </div>
    </WorkspaceSessionProvider>
  );
  const view = render(map(0));
  return {
    onWidget,
    onCanvas,
    bubble,
    refresh: (revision: number, home?: string) => view.rerender(map(revision, home)),
  };
}

const a = "a".repeat(43);
const b = "b".repeat(43);
const c = "c".repeat(43);
const file = (reference: string, path: string) => ({ reference, open: { to: "file", path } });
const button = (name: string) => screen.getByRole("button", { name });

test("keeps the route through a failed refresh, but retires it when the engine confirms a missing source", async () => {
  const describe = vi
    .fn()
    .mockResolvedValueOnce({ links: [file(a, "Ink.md")] })
    .mockRejectedValueOnce(Error("restarting"))
    .mockResolvedValueOnce({ links: [{ reference: a, kind: null, open: null }] });
  stubDesktopBridge({ describeWorkReferences: describe });
  const { refresh } = showMap(canvas("Print shop", a), canvas("Stall", a));
  const follow = await screen.findByRole("button", { name: "Show route to Stall" });
  follow.focus();
  fireEvent.click(follow);
  expect(document.activeElement).toBe(button("Open canvas Print shop"));
  refresh(1);
  await screen.findByText(/couldn’t load/);
  expect(screen.queryByText(/no longer available/)).toBeNull();
  expect(button("Open Ink on Print shop")).toBeTruthy();
  fireEvent.click(button("Try again"));
  await screen.findByText(/no longer available/);
  expect(screen.queryByText(/couldn’t load/)).toBeNull();
  expect(screen.getAllByText("Source unavailable")).toHaveLength(2);
});

test("finishes a slow read, combines activity, and preserves just the unread batch in this home", async () => {
  const first = deferred<unknown>();
  const rest = Array.from({ length: 64 }, (_, n) => String(n).padStart(43, "b")).sort();
  const links = [file(a, "Ink.md"), ...rest.map((ref) => file(ref, ref + ".md"))];
  const describe = vi
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce({ links: links.slice(64) })
    .mockRejectedValueOnce(Error("one batch failed"))
    .mockResolvedValueOnce({ links: [file(rest.at(-1)!, "New.md")] })
    .mockRejectedValue(Error("unreachable"));
  stubDesktopBridge({ describeWorkReferences: describe });
  const { refresh } = showMap(canvas("Print shop", a, ...rest), canvas("Stall", a));
  refresh(1);
  refresh(2);
  expect(describe).toHaveBeenCalledTimes(1);
  await act(async () => first.resolve({ links: links.slice(0, 64) }));
  await screen.findByText(/couldn’t load/);
  expect(describe).toHaveBeenCalledTimes(4);
  expect(button("Trace Ink on 2 canvases")).toBeTruthy();
  fireEvent.click(button("List widgets on Print shop"));
  fireEvent.click(button("Show more"));
  expect(screen.getByText("New")).toBeTruthy();
  refresh(3, "another");
  await screen.findByText(/couldn’t load/);
  expect(screen.queryByText("Ink")).toBeNull();
  expect(screen.getAllByText("Couldn’t load").length).toBeGreaterThan(0);
});

test("a merged file traces across distinct references, keeping each jump and keyboard focus on its stop", async () => {
  stubDesktopBridge({
    describeWorkReferences: async () => ({
      links: [file(a, "Q1/Tickets.md"), file(b, "Q1/Tickets.md"), file(c, "Q2/Tickets.md")],
    }),
  });
  const { onWidget } = showMap(canvas("Draft", a, c), canvas("Main", b, c));
  await screen.findByRole("button", { name: "Trace Tickets · Q2 on 2 canvases" });
  fireEvent.click(button("Trace Tickets · Q1 on 2 canvases"));
  fireEvent.click(
    within(screen.getByRole("region", { name: "Main" })).getByRole("button", {
      name: "Tickets · Q1",
    }),
  );
  expect(onWidget).toHaveBeenCalledWith(expect.objectContaining({ reference: b }));
  const reset = button("Show all");
  reset.focus();
  fireEvent.click(reset);
  expect(document.activeElement).toBe(screen.getByRole("searchbox"));
  const follow = button("Show route to Main");
  follow.focus();
  fireEvent.click(follow);
  expect(document.activeElement).toBe(button("Open canvas Draft"));
  fireEvent.click(button("Open Tickets · Q1 on Draft"));
  expect(onWidget).toHaveBeenLastCalledWith(expect.objectContaining({ reference: a }));
});

test("Enter follows full titles first, accepts separate words, and never reaches the opener", async () => {
  stubDesktopBridge({
    describeWorkReferences: async () => ({
      links: [file(a, "Stall notes archive.md"), file(b, "Stall.md"), file(c, "Stall notes.md")],
    }),
  });
  const stall = canvas("Stall");
  const fair = canvas("Spring Print Fair");
  const { onWidget, onCanvas, bubble } = showMap(
    canvas("Here", a),
    canvas("Workshop", b),
    stall,
    fair,
    { ...canvas("Last market", c), settled: true },
  );
  await screen.findByText("Stall notes");
  const search = screen.getByRole("searchbox");
  const enter = (value: string) => {
    fireEvent.change(search, { target: { value } });
    expect(fireEvent.keyDown(search, { key: "Enter" })).toBe(false);
  };
  enter("stall");
  expect(onCanvas).toHaveBeenLastCalledWith(stall.layout.id);
  enter("spring   fair");
  expect(onCanvas).toHaveBeenLastCalledWith(fair.layout.id);
  enter("stall notes");
  expect(onWidget).toHaveBeenLastCalledWith(expect.objectContaining({ reference: c }));
  expect(bubble).not.toHaveBeenCalled();
  fireEvent.keyDown(search, { key: "Enter", isComposing: true });
  expect(onWidget).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(search, { key: "ArrowDown" });
  expect(document.activeElement).toBe(button("Stall notes"));
});

test("the caption and Enter pick the same frontmost List view, and shared records name the List", async () => {
  const open = {
    to: "data",
    datasetPath: "orders/dataset.json",
    datasetId: "orders",
    tableId: "items",
  };
  stubDesktopBridge({
    describeWorkReferences: async () => ({
      links: [
        { reference: a, open },
        { reference: b, open: { ...open, recordId: 7 } },
      ],
    }),
    dataset: async () => ({
      kind: "list",
      nextCursor: null,
      datasets: [
        {
          ...open,
          tables: [{ tableId: "items", name: "Orders", fields: [] }],
          operations: [{ tableId: "items", kind: "read", readOnly: true, fieldIds: [] }],
        },
      ],
    }),
  });
  const dispatch = canvas("Dispatch", a, a, b);
  const board = dispatch.layout.cards[1]!;
  board.view = { kind: "board" };
  const { onWidget } = showMap(dispatch, canvas("Stall", a, b));
  await screen.findByRole("button", { name: "Trace Orders on 2 canvases" });
  const search = screen.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "orders" } });
  expect(screen.getByTitle("Orders · Board")).toBeTruthy();
  fireEvent.keyDown(search, { key: "Enter" });
  expect(onWidget).toHaveBeenCalledWith(expect.objectContaining({ card: board.id }));
  fireEvent.change(search, { target: { value: "dispatch orders table" } });
  fireEvent.keyDown(search, { key: "Enter" });
  expect(onWidget).toHaveBeenLastCalledWith(
    expect.objectContaining({ card: dispatch.layout.cards[0]!.id }),
  );
  fireEvent.change(search, { target: { value: "" } });
  fireEvent.click(button("Trace Record · Orders on 2 canvases"));
  expect(screen.getAllByText("Record")).toHaveLength(2);
});

test("a late description cannot link a new home or send another batch for the old one", async () => {
  const first = deferred<unknown>();
  const shared = "a".repeat(43);
  const describe = vi.fn(
    async ({ workspaceId, references }: { workspaceId: string; references: string[] }) => {
      if (workspaceId === "home") return first.promise;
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
    const tile = canvas(
      title,
      shared,
      ...Array.from({ length: i ? 0 : 64 }, (_, n) => String(n).padStart(43, "b")),
    );
    return {
      ...tile,
      activity: {
        room: title,
        canvas: tile.layout.id,
        unread: i === 1,
        seen: undefined,
        watch: undefined,
      },
    };
  });
  const { onWidget, refresh } = showMap(...canvases);
  expect(describe).toHaveBeenCalledTimes(1);
  refresh(0, "new");
  await screen.findByRole("button", { name: "Trace Now on 2 canvases" });
  await act(async () => {
    first.resolve({ links: [{ reference: shared, open: { to: "file", path: "Old.md" } }] });
  });
  expect(
    describe.mock.calls.map(([input]) => [input.workspaceId, input.references.length]),
  ).toEqual([
    ["home", 64],
    ["new", 64],
    ["new", 1],
  ]);
  expect(screen.queryByText("Old")).toBeNull();
  expect(read).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Updates 1" }));
  expect(screen.getAllByRole("region")).toHaveLength(1);
  expect(screen.getByText("Unread in Room")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Now" }));
  expect(onWidget).toHaveBeenCalledWith(
    expect.objectContaining({ canvas: canvases[1]!.layout.id }),
  );
});
