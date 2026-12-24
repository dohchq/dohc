// @vitest-environment jsdom
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AppProvider,
  createAppClient,
  useDatasetPages,
  useDatasetQuery,
  type AppClient,
  type OutsideChanges,
} from "./app";
import { DataTable, Field, Input, playEffect } from "./ui";

type Played = {
  element: Element;
  frames: Keyframe[];
  options: KeyframeAnimationOptions;
  animation: {
    cancel: ReturnType<typeof vi.fn>;
    onfinish: (() => void) | null;
    oncancel: (() => void) | null;
  };
};
let played: Played[] = [];
let reduced = false;
let hidden = false;
// Elements that can't be seen, as in a closed tab or scrolled away.
let unseen: (element: Element) => boolean = () => false;
let watched = new Map<Element, (entries: unknown[]) => void>();
/** The browser reports what came into view. */
const look = () => {
  for (const [target, tell] of [...watched])
    if (!hidden && !unseen(target)) tell([{ target, isIntersecting: true, intersectionRatio: 1 }]);
};

beforeEach(() => {
  played = [];
  reduced = false;
  hidden = false;
  unseen = () => false;
  watched = new Map();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(private readonly tell: (entries: unknown[]) => void) {}
      observe(target: Element) {
        watched.set(target, this.tell);
        look();
      }
      unobserve(target: Element) {
        watched.delete(target);
      }
    },
  );
  Element.prototype.animate = function (frames, options) {
    const animation = { cancel: vi.fn(), onfinish: null, oncancel: null };
    played.push({
      element: this,
      frames: frames as Keyframe[],
      options: options as KeyframeAnimationOptions,
      animation,
    });
    return animation as unknown as Animation;
  };
  window.matchMedia = ((query: string) => ({
    matches: reduced && query.includes("prefers-reduced-motion"),
  })) as typeof window.matchMedia;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
});
afterEach(() => {
  cleanup();
  delete (Element.prototype as { animate?: unknown }).animate;
  vi.unstubAllGlobals();
});

const names = () => played.map(({ element }) => element.textContent);

describe("playEffect", () => {
  const box = () => {
    render(<div data-testid="box">Total</div>);
    return screen.getByTestId("box");
  };

  it("marks a change with one fading tint, and starts it again for the next change", () => {
    const element = box();
    playEffect(element, "changed");
    expect(played[0]!.options.pseudoElement).toBe("::after");
    expect(Object.keys(played[0]!.frames[0]!)).toEqual(["opacity"]);
    playEffect(element, "changed");
    expect(played).toHaveLength(2);
    expect(played[0]!.animation.cancel).toHaveBeenCalledOnce();
    // The first tint's own end must not take away the second.
    played[0]!.animation.oncancel!();
    expect(element.hasAttribute("data-kit-changed")).toBe(true);
    played[1]!.animation.onfinish!();
    expect(element.hasAttribute("data-kit-changed")).toBe(false);
  });

  it("can mark an element again after the browser cancelled its tint", () => {
    const element = box();
    playEffect(element, "changed");
    played[0]!.animation.oncancel!();
    expect(element.hasAttribute("data-kit-changed")).toBe(false);
    playEffect(element, "changed");
    expect(played).toHaveLength(2);
  });

  it("shakes once within 300 ms, and a new refusal starts it again", () => {
    const element = box();
    playEffect(element, "refused");
    playEffect(element, "refused");
    expect(played).toHaveLength(2);
    expect(played[0]!.animation.cancel).toHaveBeenCalledOnce();
    const { frames, options } = played[1]!;
    const steps = frames.map((frame) => parseFloat(frame.translate as string));
    expect(steps.at(-1)).toBe(0);
    expect(Math.max(...steps.map(Math.abs))).toBeLessThanOrEqual(4);
    expect(options.duration).toBeLessThan(300);
    // An element placed with its own `translate` shakes where it is.
    expect(options.composite).toBe("add");
  });

  it.each(["changed", "done", "refused"] as const)(
    "holds %s still under reduced motion",
    (effect) => {
      reduced = true;
      playEffect(box(), effect);
      const { frames, options } = played[0]!;
      expect(frames[0]).toEqual(frames.at(-1));
      expect(frames[0]).not.toHaveProperty("translate");
      expect(frames[0]).not.toHaveProperty("scale");
      expect(options.duration).toBe(1500);
      expect(options.composite).toBeUndefined();
      expect(options.pseudoElement).toBe(effect === "changed" ? "::after" : undefined);
      expect(Object.keys(frames[0]!)).toEqual([effect === "changed" ? "opacity" : "outline"]);
    },
  );

  it("settles a finished action into place, once", () => {
    playEffect(box(), "done");
    const { frames, options } = played[0]!;
    // Ends at the size and opacity the app gave the element. A lone frame is the last one unless
    // it says it is the first.
    expect(frames).toHaveLength(1);
    expect(frames[0]!.offset).toBe(0);
    expect(options.duration).toBeLessThan(300);
  });

  it("shows a change once when its element can be seen, not before", () => {
    const element = box();
    unseen = () => true;
    playEffect(element, "changed");
    playEffect(element, "changed");
    expect(played).toHaveLength(0);
    unseen = () => false;
    look();
    look();
    expect(played).toHaveLength(1);
  });

  it("shows a change that landed while the page was hidden once, when it is visible again", () => {
    const element = box();
    hidden = true;
    playEffect(element, "changed");
    const listeners = vi.spyOn(document, "addEventListener");
    // Some hosts report elements in a page that is still hidden.
    const report = () =>
      watched.get(element)!([{ target: element, isIntersecting: true, intersectionRatio: 1 }]);
    report();
    playEffect(element, "changed");
    report();
    expect(played).toHaveLength(0);
    expect(listeners).not.toHaveBeenCalled();
    hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    document.dispatchEvent(new Event("visibilitychange"));
    look();
    expect(played).toHaveLength(1);
  });

  it("drops a waiting mark when its element is gone, and never waits for one that is", () => {
    const element = box();
    hidden = true;
    playEffect(element, "changed");
    cleanup();
    playEffect(element, "changed");
    // The next mark clears what is left.
    playEffect(box(), "changed");
    expect([...watched.keys()]).toEqual([screen.getByTestId("box")]);
  });

  it("lets go of a waiting mark whose element left when the page shows again", () => {
    const element = box();
    hidden = true;
    playEffect(element, "changed");
    cleanup();
    hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    expect(watched.size).toBe(0);
    expect(played).toHaveLength(0);
  });

  it("does not count an element at the very edge of the view as seen", () => {
    const element = box();
    unseen = () => true;
    playEffect(element, "changed");
    watched.get(element)!([{ target: element, isIntersecting: true, intersectionRatio: 0 }]);
    expect(played).toHaveLength(0);
    unseen = () => false;
    look();
    expect(played).toHaveLength(1);
  });

  it("marks the box around an element that can't show a tint or move by itself", () => {
    render(
      <p data-testid="around">
        <span style={{ display: "inline" }}>12</span>
        <input aria-label="Amount" />
      </p>,
    );
    playEffect(screen.getByLabelText("Amount"), "changed");
    playEffect(screen.getByText("12"), "refused");
    expect(played.map(({ element }) => element)).toEqual([
      screen.getByTestId("around"),
      screen.getByTestId("around"),
    ]);
  });
});

describe("Field refusal", () => {
  it("shakes its control when refusal goes up, never for an error alone or on first show", () => {
    const field = (refusal: number, error?: string) => (
      <Field label="Amount" refusal={refusal} error={error}>
        <Input aria-label="Amount" />
      </Field>
    );
    const { rerender } = render(field(1));
    rerender(field(1, "Enter an amount."));
    expect(played).toHaveLength(0);
    rerender(field(2, "Enter an amount."));
    expect(played.map(({ element }) => element)).toEqual([screen.getByLabelText("Amount")]);
  });

  it("shakes the control its label names, not a button before it", () => {
    const field = (refusal: number) => (
      <Field label="Amount" htmlFor="amount" refusal={refusal}>
        <div>
          <button>Clear</button>
          <Input id="amount" />
        </div>
      </Field>
    );
    const { rerender } = render(field(0));
    rerender(field(1));
    expect(played.map(({ element }) => element.id)).toEqual(["amount"]);
  });

  it("shakes an input rather than a button before it when the label names neither", () => {
    const field = (refusal: number) => (
      <Field label="Amount" refusal={refusal}>
        <div>
          <button>Clear</button>
          <Input id="amount" />
        </div>
      </Field>
    );
    const { rerender } = render(field(0));
    rerender(field(1));
    expect(played.map(({ element }) => element.id)).toEqual(["amount"]);
  });
});

describe("DataTable outsideChanges", () => {
  type Row = { id: string; name: string; cost: number; note?: string };
  const start: Row[] = Array.from({ length: 9 }, (_, i) => ({
    id: `${i}`,
    name: `n${i}`,
    cost: i,
  }));
  const table = (
    rows: Row[],
    count?: number,
    {
      waiting = false,
      source,
      ...props
    }: { waiting?: boolean; source?: string; loading?: boolean; byIndex?: boolean } = {},
  ) => (
    <DataTable
      rows={rows}
      rowKey={(row, index) => (props.byIndex ? `${index}` : row.id)}
      outsideChanges={count === undefined ? undefined : { count, waiting, source }}
      loading={props.loading}
      searchable
      columns={[
        { key: "name", header: "Name", sortValue: (row) => row.name },
        { key: "cost", header: "Cost", render: (row) => `$${row.cost}` },
      ]}
    />
  );
  const frame = (container: Element) => container.querySelector(".kit-table-frame");
  const edit = (change: (row: Row, index: number) => Row) => start.map(change);

  it("marks the exact cell, and a row whose change no column shows", () => {
    const { rerender } = render(table(start, 0));
    rerender(
      table(
        edit((row, i) => (i === 2 ? { ...row, cost: 50 } : row)),
        1,
      ),
    );
    expect(names()).toEqual(["$50"]);
    rerender(
      table(
        edit((row, i) => (i === 2 ? { ...row, cost: 50, note: "x" } : { ...row })),
        2,
      ),
    );
    expect(names()).toEqual(["$50", "n2", "$50"]);
  });

  it("marks a new row, and the table for a removed row or a bulk change", () => {
    const { rerender } = render(table(start, 0));
    const added = [...start, { id: "new", name: "new", cost: 1 }];
    rerender(table(added, 1));
    // Safari can't tint a row, so its cells are.
    expect(names()).toEqual(["new", "$1"]);
    rerender(table(start, 2));
    expect(played[2]!.element.className).toBe("kit-table-frame");
    rerender(
      table(
        edit((row) => ({ ...row, cost: 99 })),
        3,
      ),
    );
    expect(played).toHaveLength(4);
    expect(played[3]!.element.className).toBe("kit-table-frame");
  });

  it("stays still for the app's own change, a first load, and without the prop", () => {
    const { rerender } = render(table(start, 0));
    rerender(
      table(
        edit((row) => ({ ...row, cost: 7 })),
        0,
      ),
    );
    rerender(table(start));
    rerender(table(edit((row) => ({ ...row, cost: 8 }))));
    expect(played).toHaveLength(0);
  });

  it("marks the list when its only row is removed", () => {
    const { container, rerender } = render(table(start.slice(0, 1), 0));
    rerender(table([], 1));
    expect(played.map(({ element }) => element)).toEqual([frame(container)]);
  });

  const costs = (...changed: number[]) =>
    edit((row, i) => (changed.includes(i) ? { ...row, cost: 50 + i } : { ...row }));

  it("marks nothing when an outside change left these rows as they were", () => {
    const { rerender } = render(table([], 0));
    rerender(table(start, 0));
    rerender(table(costs(), 1));
    // The app's own edit, then someone else's change to another table.
    rerender(table(costs(2), 1));
    rerender(table(costs(2), 2));
    expect(played).toHaveLength(0);
    // A real change is marked, and not again by the next unrelated one.
    rerender(table(costs(2, 3), 3));
    rerender(table(costs(2, 3), 4));
    expect(names()).toEqual(["$53"]);
  });

  it("compares with the rows from before the app started waiting for its own write", () => {
    const { rerender } = render(table(start, 0));
    rerender(table(costs(1), 0, { waiting: true }));
    rerender(table(costs(1), 0, { waiting: true }));
    expect(played).toHaveLength(0);
    rerender(table(costs(1), 1));
    expect(names()).toEqual(["$51"]);
    // The wait ends with the app's own write: nothing to mark, now or later.
    rerender(table(costs(1, 4), 1, { waiting: true }));
    rerender(table(costs(1, 4), 1));
    rerender(table(costs(1, 4), 2));
    expect(names()).toEqual(["$51"]);
  });

  it("marks a change that landed while the table was loading, once it shows", () => {
    const { rerender } = render(table(start, 0));
    rerender(table(costs(1), 1, { loading: true }));
    expect(played).toHaveLength(0);
    rerender(table(costs(1), 1));
    expect(names()).toEqual(["$51"]);
  });

  const search = (text: string) =>
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: text } });

  it("follows what a filtered and sorted table shows", () => {
    const { container, rerender } = render(table(start, 0));
    search("n3");
    // A row the filter hides went away. It has no cell to mark later, so the table is marked now.
    rerender(table(start.slice(0, 8), 1));
    expect(played.map(({ element }) => element)).toEqual([frame(container)]);
    // The only row shown no longer matches.
    rerender(table(edit((row, i) => (i === 3 ? { ...row, name: "x" } : row)).slice(0, 8), 2));
    expect(played.map(({ element }) => element)).toEqual([frame(container), frame(container)]);
  });

  it("marks a change to a row the search hides once the row shows", () => {
    const { rerender } = render(table(start, 0));
    search("n3");
    rerender(table(costs(1), 1));
    expect(played).toHaveLength(0);
    search("");
    expect(names()).toEqual(["$51"]);
  });

  it("drops the mark of a hidden row when the app's own edit replaces its value", () => {
    const { rerender } = render(table(start, 0));
    search("n3");
    rerender(table(costs(1), 1));
    rerender(table(start, 1));
    search("");
    expect(played).toHaveLength(0);
  });

  it("drops a waiting mark when someone else puts back what was last seen", () => {
    unseen = () => true;
    const { rerender } = render(table(start, 0));
    rerender(table(costs(1), 1));
    rerender(table(start, 2));
    // The same for the table's own mark.
    rerender(table(costs(1, 2, 3, 4, 5, 6, 7), 3));
    rerender(table(start, 4));
    unseen = () => false;
    look();
    expect(played).toHaveLength(0);
  });

  it("shows one mark for the table when a few changes at a time add up", () => {
    const { container, rerender } = render(table(start, 0));
    search("n0");
    rerender(table(costs(1, 2, 3, 4), 1));
    rerender(table(costs(1, 2, 3, 4, 5, 6, 7), 2));
    search("");
    expect(played.map(({ element }) => element)).toEqual([frame(container)]);
  });

  it("counts a new row once when someone edits it before it is seen", () => {
    const { rerender } = render(table(start, 0));
    const added = (cost: number) =>
      Array.from({ length: 6 }, (_, i) => ({ id: `x${i}`, name: `x${i}`, cost: i ? 100 : cost }));
    search("n0");
    rerender(table([...start, ...added(100)], 1));
    rerender(table([...start, ...added(101)], 2));
    search("");
    expect(names()).toHaveLength(12);
    expect(names()).toContain("$101");
  });

  it("keeps the mark of a row keyed by its place through a search", () => {
    const { rerender } = render(table(start, 0, { byIndex: true }));
    search("n3");
    rerender(table(costs(1), 1, { byIndex: true }));
    expect(played).toHaveLength(0);
    search("");
    expect(names()).toEqual(["$51"]);
  });

  it("remembers what was last seen until it knows whose the newest change is", () => {
    unseen = () => true;
    const { rerender } = render(table(start, 0));
    rerender(table(costs(1, 2), 1));
    // Someone puts one cell back while the app's own write is still out.
    rerender(table(costs(2), 1, { waiting: true }));
    rerender(table(costs(2), 2));
    unseen = () => false;
    look();
    expect(names()).toEqual(["$52"]);
  });

  it("shows one mark for the table when more changes follow a bulk one", () => {
    unseen = () => true;
    const { container, rerender } = render(table(start, 0));
    rerender(table(costs(1, 2, 3, 4, 5, 6, 7), 1));
    rerender(table(costs(1, 2, 3, 4, 5, 6, 7, 8), 2));
    unseen = () => false;
    look();
    expect(played.map(({ element }) => element)).toEqual([frame(container)]);
  });

  it("keeps the mark of a new row when a field in it is edited", () => {
    unseen = () => true;
    const { rerender } = render(table(start, 0));
    rerender(table([...start, { id: "new", name: "new", cost: 1 }], 1));
    rerender(table([...start, { id: "new", name: "new", cost: 2 }], 1));
    unseen = () => false;
    look();
    expect(names()).toEqual(["new", "$2"]);
  });

  it("matches rows keyed by position in the order shown", () => {
    const { rerender } = render(table(start, 0, { byIndex: true }));
    fireEvent.click(screen.getByRole("button", { name: "Name" }));
    fireEvent.click(screen.getByRole("button", { name: "Name" }));
    rerender(table(costs(1), 1, { byIndex: true }));
    expect(names()).toEqual(["$51"]);
  });

  it("keeps a waiting mark through a reload that redraws the table", () => {
    unseen = () => true;
    const { rerender } = render(table(start, 0));
    rerender(table(costs(1), 1));
    rerender(table([], 1, { loading: true }));
    unseen = () => false;
    look();
    expect(played).toHaveLength(0);
    rerender(table(costs(1), 1));
    expect(names()).toEqual(["$51"]);
    rerender(table(costs(1), 1));
    expect(played).toHaveLength(1);
  });

  it("keeps a waiting bulk mark through a reload", () => {
    unseen = () => true;
    const { container, rerender } = render(table(start, 0));
    rerender(table(costs(1, 2, 3, 4, 5, 6, 7), 1));
    rerender(table([], 1, { loading: true }));
    unseen = () => false;
    look();
    expect(played).toHaveLength(0);
    rerender(table(costs(1, 2, 3, 4, 5, 6, 7), 1));
    expect(played.map(({ element }) => element)).toEqual([frame(container)]);
  });

  it("drops a waiting mark when the app's own edit replaces the value", () => {
    unseen = () => true;
    const { rerender } = render(table(start, 0));
    rerender(table(costs(1, 2), 1));
    rerender(
      table(
        costs(1, 2).map((row, i) => (i === 1 ? { ...row, cost: 7 } : row)),
        1,
      ),
    );
    unseen = () => false;
    look();
    expect(names()).toEqual(["$52"]);
  });

  it("follows a waiting mark through a search, and drops it with its row", () => {
    unseen = () => true;
    const { rerender } = render(table(start, 0));
    rerender(table(costs(1, 2), 1));
    search("n5");
    unseen = () => false;
    look();
    expect(played).toHaveLength(0);
    // The app's own delete of a row the search hides.
    rerender(table(costs(1, 2).toSpliced(2, 1), 1));
    rerender(table(costs(1, 2), 1));
    search("");
    expect(names()).toEqual(["$51"]);
  });

  it("starts over when another query's rows take the table's place", () => {
    unseen = () => true;
    const { rerender } = render(table(start, 0, { source: "a" }));
    rerender(table(costs(1), 1, { source: "a" }));
    rerender(table(costs(2), 5, { source: "b" }));
    unseen = () => false;
    look();
    expect(played).toHaveLength(0);
    rerender(table(costs(2, 3), 6, { source: "b" }));
    expect(names()).toEqual(["$53"]);
  });

  it("tells values of different kinds apart", () => {
    type Loose = { id: string; v: unknown };
    const loose = (v: unknown, count: number) => (
      <DataTable<Loose>
        rows={[{ id: "a", v }]}
        rowKey={(row) => row.id}
        columns={[{ key: "v", header: "V", render: () => "v" }]}
        outsideChanges={{ count, waiting: false }}
      />
    );
    const values = [new Date(5), {}, [1], { 0: 1 }, { a: undefined }, { b: undefined }];
    const { rerender } = render(loose(values[0], 0));
    values.slice(1).forEach((value, index) => rerender(loose(value, index + 1)));
    expect(played).toHaveLength(values.length - 1);
  });
});

describe("useDatasetQuery outsideChanges", () => {
  const setup = (
    dataset?: string,
    {
      writeTo = dataset,
      pages = false,
      table = false,
    }: { writeTo?: string | null; pages?: boolean; table?: boolean } = {},
  ) => {
    const sent: Array<Record<string, unknown>> = [];
    let onMessage: ((event: MessageEvent) => void) | null = null;
    const port = {
      postMessage: (message: Record<string, unknown>) => sent.push(message),
      start: () => {},
      close: () => {},
      set onmessage(handler: ((event: MessageEvent) => void) | null) {
        onMessage = handler;
      },
    } as unknown as MessagePort;
    const client: AppClient = createAppClient({ port });
    let latest: OutsideChanges | undefined;
    const useRead = pages ? useDatasetPages : useDatasetQuery;
    function Page({ item }: { item: string }) {
      const query = useRead("list", { item }, { dataset });
      latest = query.outsideChanges;
      return (
        <>
          <button
            onClick={query.reload}
          >{`${query.revision}/${query.outsideChanges.count}`}</button>
          {table && (
            <DataTable
              rows={(query.data ?? []) as { id: string; cost: number }[]}
              rowKey={(row) => row.id}
              loading={query.loading}
              outsideChanges={query.outsideChanges}
              columns={[{ key: "cost", header: "Cost" }]}
            />
          )}
        </>
      );
    }
    const page = (item: string) => (
      <StrictMode>
        <AppProvider client={client}>
          <Page item={item} />
        </AppProvider>
      </StrictMode>
    );
    const { rerender } = render(page("a"));
    const show = (item: string) => rerender(page(item));
    const post = (data: Record<string, unknown>) =>
      act(async () => onMessage!({ data } as MessageEvent));
    /** Answers the newest read still out, or the write with this key. */
    const answered = new Set<unknown>();
    const reply = (message: Record<string, unknown>, revision: number, result: unknown = []) => {
      answered.add(message.id);
      return post({ id: message.id, ok: true, value: { result, revision, replayed: false } });
    };
    const out = (key?: string) =>
      sent.findLast(
        (message) =>
          !answered.has(message.id) &&
          message.op === "backend.invoke" &&
          (key ? message.idempotencyKey === key : message.readOnly === true),
      )!;
    const answer = (revision: number, result?: unknown) => reply(out(), revision, result);
    const confirm = (key: string, revision: number) => reply(out(key), revision);
    /** The write was already saved, and this is its first answer again. */
    const replay = (key: string, revision: number) => {
      const { id } = out(key);
      answered.add(id);
      return post({ id, ok: true, value: { result: [], revision, replayed: true } });
    };
    const fail = (key: string, status: number) => {
      const { id } = out(key);
      answered.add(id);
      return post({ id, ok: false, status });
    };
    const changed = (revision: number) =>
      post({ kind: "dataset.changed", dataset: "costs", revision });
    const write = (key?: string) => {
      const view = writeTo == null ? client : client.dataset(writeTo);
      void view.invoke("add", {}, key).catch(() => {});
      return sent.at(-1)!;
    };
    const shown = () => screen.getByRole("button").textContent;
    const waiting = () => latest!.waiting;
    return {
      sent,
      answer,
      confirm,
      replay,
      fail,
      reply,
      changed,
      write,
      show,
      shown,
      waiting,
    };
  };

  it("counts a change from elsewhere, not the first answer", async () => {
    const app = setup("costs");
    await app.answer(4);
    expect(app.shown()).toBe("4/0");
    await app.changed(5);
    await app.answer(5);
    expect(app.shown()).toBe("5/1");
  });

  // One Collection can be named or not, by the read and the write alike.
  it.each([
    ["costs", "costs"],
    ["costs", null],
    [undefined, "costs"],
    [undefined, null],
  ])("does not count the app's own write (read %s, write %s)", async (dataset, writeTo) => {
    const app = setup(dataset, { writeTo });
    await app.answer(4);
    app.write("k1");
    app.write("k2");
    // Confirmed out of order.
    await app.confirm("k2", 6);
    await app.confirm("k1", 5);
    await app.changed(6);
    await app.answer(6);
    expect(app.shown()).toBe("6/0");
  });

  it("counts an outside change that landed beside the app's own write", async () => {
    const app = setup("costs");
    await app.answer(4);
    app.write("k1");
    await app.confirm("k1", 6);
    await app.changed(6);
    await app.answer(6);
    expect(app.shown()).toBe("6/1");
  });

  it("waits for writes that are still out before it decides, across several answers", async () => {
    const app = setup("costs");
    await app.answer(4);
    app.write("k1");
    await app.changed(5);
    await app.answer(5);
    expect([app.shown(), app.waiting()]).toEqual(["5/0", true]);
    await app.confirm("k1", 5);
    expect([app.shown(), app.waiting()]).toEqual(["5/0", false]);

    // 6 is someone else's and 7 is the app's own, both read before the write's reply.
    app.write("k2");
    await app.changed(6);
    await app.answer(6);
    await app.changed(7);
    await app.answer(7);
    expect([app.shown(), app.waiting()]).toEqual(["7/0", true]);
    await app.confirm("k2", 7);
    expect([app.shown(), app.waiting()]).toEqual(["7/1", false]);

    app.write("k3");
    await app.changed(8);
    await app.answer(8);
    await app.fail("k3", 409);
    expect([app.shown(), app.waiting()]).toEqual(["8/2", false]);
  });

  it("keeps waiting through a reload that fails", async () => {
    const app = setup("costs");
    await app.answer(4);
    app.write("k1");
    await app.changed(5);
    await app.answer(5);
    fireEvent.click(screen.getByRole("button"));
    await app.fail(app.sent.at(-1)!.idempotencyKey as string, 409);
    await app.fail("k1", 409);
    expect([app.shown(), app.waiting()]).toEqual(["5/1", false]);
  });

  it("starts over when the page leaves an input and comes back", async () => {
    const app = setup("costs");
    await app.answer(4);
    app.write("k1");
    await app.changed(5);
    await app.answer(5);
    app.show("b");
    expect(app.waiting()).toBe(false);
    await app.answer(5);
    app.show("a");
    await app.answer(5);
    await app.fail("k1", 409);
    expect([app.shown(), app.waiting()]).toEqual(["5/0", false]);
  });

  it("does not count an older answer, or the same one again", async () => {
    const app = setup("costs");
    await app.answer(5);
    fireEvent.click(screen.getByRole("button"));
    await app.answer(4);
    expect(app.shown()).toBe("4/0");
    // The way back holds nothing new, and neither does the app's own next write.
    fireEvent.click(screen.getByRole("button"));
    await app.answer(5);
    expect(app.shown()).toBe("5/0");
    app.write("k1");
    await app.confirm("k1", 6);
    await app.changed(6);
    await app.answer(6);
    expect(app.shown()).toBe("6/0");
  });

  it("does not wait for a write sent after the answer arrived", async () => {
    const app = setup("costs");
    await app.answer(4);
    app.write("k1");
    await app.changed(5);
    await app.answer(5);
    app.write("k2");
    await app.fail("k1", 409);
    expect([app.shown(), app.waiting()]).toEqual(["5/1", false]);
  });

  it("keeps to the writes out at the first answer when the same one comes again", async () => {
    const app = setup("costs");
    await app.answer(4);
    app.write("k1");
    await app.changed(5);
    await app.answer(5);
    app.write("k2");
    fireEvent.click(screen.getByRole("button"));
    await app.answer(5);
    await app.fail("k1", 409);
    expect([app.shown(), app.waiting()]).toEqual(["5/1", false]);
  });

  it("knows its own write again when a retry says it was already saved", async () => {
    const app = setup("costs");
    await app.answer(4);
    app.write("k1");
    // Its first reply was lost, and the page has read the change by now.
    await app.changed(5);
    await app.answer(5);
    await app.replay("k1", 5);
    expect([app.shown(), app.waiting()]).toEqual(["5/0", false]);
  });

  it("does not take someone else's change for its own when a write changed nothing", async () => {
    const app = setup("costs");
    await app.answer(4);
    await app.changed(5);
    app.write("k1");
    // The newest revision, from someone else, is what a write that changed nothing answers with.
    await app.confirm("k1", 5);
    await app.answer(5);
    expect(app.shown()).toBe("5/1");
  });

  it("does not take a write to another Collection for its own", async () => {
    const app = setup("costs", { writeTo: "trips" });
    await app.answer(4);
    app.write("k1");
    await app.confirm("k1", 5);
    await app.changed(5);
    await app.answer(5);
    expect(app.shown()).toBe("5/1");
  });

  it.each(["read", "read:1"])("counts a write named or keyed %s as its own", async (key) => {
    const app = setup("costs");
    await app.answer(4);
    app.write(key);
    await app.confirm(key, 5);
    await app.changed(5);
    await app.answer(5);
    expect(app.shown()).toBe("5/0");
  });

  it("starts its count again for another input", async () => {
    const app = setup("costs");
    await app.answer(4);
    await app.changed(5);
    await app.answer(5);
    expect(app.shown()).toBe("5/1");
    app.show("b");
    expect(app.shown()).toBe("null/0");
    await app.answer(5);
    expect(app.shown()).toBe("5/0");
  });

  it.each(["costs", undefined])(
    "does not take a read's revision for the app's own write (%s)",
    async (dataset) => {
      const app = setup(dataset);
      await app.answer(4);
      // A read run as an ordinary invoke answers with someone else's change, before its notice.
      await app.reply(app.write(), 5);
      await app.changed(5);
      await app.answer(5);
      expect(app.shown()).toBe("5/1");
    },
  );

  it("counts a change on a later page when the pages never agree", async () => {
    const app = setup("costs", { pages: true });
    const first = { nextCursor: "p2" };
    const last = { nextCursor: null };
    await app.answer(6, first);
    await app.answer(6, last);
    expect(app.shown()).toBe("6/0");
    app.write("k1");
    await app.confirm("k1", 7);
    fireEvent.click(screen.getByRole("button"));
    for (let tries = 0; tries < 3; tries += 1) {
      await app.answer(7, first);
      await app.answer(8, last);
    }
    expect(app.shown()).toBe("7/1");
  });

  it("counts what a first load of pages that never agreed still showed the old way", async () => {
    const app = setup("costs", { pages: true });
    const first = { nextCursor: "p2" };
    const last = { nextCursor: null };
    for (let tries = 0; tries < 3; tries += 1) {
      await app.answer(7, first);
      await app.answer(8, last);
    }
    expect(app.shown()).toBe("7/0");
    await app.changed(8);
    await app.answer(8, first);
    await app.answer(8, last);
    expect(app.shown()).toBe("8/1");
  });

  it("marks someone else's cell in a table, and not the app's own edit", async () => {
    const app = setup("costs", { table: true });
    const rows = (...costs: number[]) => costs.map((cost, id) => ({ id: `${id}`, cost }));
    await app.answer(4, rows(1, 2));
    app.write("k1");
    await app.confirm("k1", 5);
    await app.changed(5);
    await app.answer(5, rows(10, 2));
    expect(played).toHaveLength(0);
    await app.changed(6);
    await app.answer(6, rows(10, 20));
    expect(names()).toEqual(["20"]);
    // Another input shows other rows, with nothing to mark in them.
    app.show("b");
    await app.answer(6, rows(3, 4));
    expect(played).toHaveLength(1);
  });
});
