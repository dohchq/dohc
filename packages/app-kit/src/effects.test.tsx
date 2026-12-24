// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider, createAppClient, useDatasetQuery, type AppClient } from "./app";
import { DataTable, Field, Input, playEffect } from "./ui";

type Played = {
  element: Element;
  frames: Keyframe[];
  options: KeyframeAnimationOptions;
  animation: { cancel: ReturnType<typeof vi.fn>; onfinish: (() => void) | null };
};
let played: Played[] = [];
let reduced = false;
let hidden = false;

beforeEach(() => {
  played = [];
  reduced = false;
  hidden = false;
  Element.prototype.animate = function (frames, options) {
    const animation = { cancel: vi.fn(), onfinish: null };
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
});

const names = () => played.map(({ element }) => element.textContent);

describe("playEffect", () => {
  const box = () => {
    render(<div data-testid="box">Total</div>);
    return screen.getByTestId("box");
  };

  it("marks a change with one fading tint, and more changes meanwhile add nothing", () => {
    const element = box();
    playEffect(element, "changed");
    playEffect(element, "changed");
    expect(played).toHaveLength(1);
    expect(played[0]!.options.pseudoElement).toBe("::after");
    expect(Object.keys(played[0]!.frames[0]!)).toEqual(["opacity"]);
    expect(element.hasAttribute("data-kit-changed")).toBe(true);
    act(() => played[0]!.animation.onfinish!());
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
    expect(played[1]!.frames.every((frame) => "translate" in frame)).toBe(true);
    expect(played[1]!.options.duration).toBeLessThan(300);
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
    },
  );

  it("shows a change that landed while the page was hidden once, when it is visible again", () => {
    const element = box();
    hidden = true;
    playEffect(element, "changed");
    playEffect(element, "changed");
    expect(played).toHaveLength(0);
    hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    document.dispatchEvent(new Event("visibilitychange"));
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
});

describe("DataTable outsideChanges", () => {
  type Row = { id: string; name: string; cost: number; note?: string };
  const start: Row[] = Array.from({ length: 9 }, (_, i) => ({
    id: `${i}`,
    name: `n${i}`,
    cost: i,
  }));
  const table = (rows: Row[], outsideChanges?: number) => (
    <DataTable
      rows={rows}
      rowKey={(row) => row.id}
      outsideChanges={outsideChanges}
      columns={[
        { key: "name", header: "Name", sortValue: (row) => row.name },
        { key: "cost", header: "Cost", render: (row) => `$${row.cost}` },
      ]}
    />
  );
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
    expect(names()).toEqual(["$50", "n2$50"]);
  });

  it("marks a new row, and the table for a removed row or a bulk change", () => {
    const { rerender } = render(table(start, 0));
    const added = [...start, { id: "new", name: "new", cost: 1 }];
    rerender(table(added, 1));
    expect(names()).toEqual(["new$1"]);
    rerender(table(start, 2));
    expect(played[1]!.element.tagName).toBe("TABLE");
    played[1]!.animation.onfinish!();
    rerender(
      table(
        edit((row) => ({ ...row, cost: 99 })),
        3,
      ),
    );
    expect(played).toHaveLength(3);
    expect(played[2]!.element.tagName).toBe("TABLE");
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
    expect(played.map(({ element }) => element)).toEqual([container.firstElementChild]);
  });

  it("finds the cell when the same rows were read again before the count went up", () => {
    const changed = () => edit((row, i) => (i === 4 ? { ...row, name: "late" } : { ...row }));
    const { rerender } = render(table(start, 0));
    rerender(table(changed(), 0));
    rerender(table(changed(), 1));
    expect(names()).toEqual(["late"]);
  });

  it("still finds the cell when the count goes up after the rows", () => {
    const changed = edit((row, i) => (i === 4 ? { ...row, name: "late" } : row));
    const { rerender } = render(table(start, 0));
    rerender(table(changed, 0));
    rerender(table(changed, 1));
    expect(names()).toEqual(["late"]);
  });
});

describe("useDatasetQuery outsideChanges", () => {
  const setup = (dataset?: string) => {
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
    const counts: number[] = [];
    function Page() {
      const query = useDatasetQuery("list", undefined, { dataset });
      counts.push(query.outsideChanges);
      return <button onClick={query.reload}>{`${query.revision}/${query.outsideChanges}`}</button>;
    }
    render(
      <AppProvider client={client}>
        <Page />
      </AppProvider>,
    );
    const post = (data: Record<string, unknown>) =>
      act(async () => onMessage!({ data } as MessageEvent));
    const answer = (index: number, revision: number, replayed = false) =>
      post({ id: sent[index]!.id, ok: true, value: { result: [], revision, replayed } });
    const changed = (revision: number) =>
      post({ kind: "dataset.changed", dataset: "costs", revision });
    const write = (input: unknown = {}) => {
      void (dataset ? client.dataset(dataset) : client)
        .invoke("add", input, `k${sent.length}`)
        .catch(() => {});
    };
    const shown = () => screen.getByRole("button").textContent;
    return { sent, answer, changed, write, shown, post };
  };

  it("counts a change from elsewhere, not the first answer", async () => {
    const app = setup("costs");
    await app.answer(0, 4);
    expect(app.shown()).toBe("4/0");
    await app.changed(5);
    await app.answer(1, 5);
    expect(app.shown()).toBe("5/1");
  });

  it("does not count the app's own write", async () => {
    const app = setup("costs");
    await app.answer(0, 4);
    app.write();
    await app.answer(1, 5);
    await app.changed(5);
    await app.answer(2, 5);
    expect(app.shown()).toBe("5/0");
  });

  it("counts an outside change that landed beside the app's own write", async () => {
    const app = setup("costs");
    await app.answer(0, 4);
    app.write();
    await app.answer(1, 6);
    await app.changed(6);
    await app.answer(2, 6);
    expect(app.shown()).toBe("6/1");
  });

  it("waits for a write that is still out before it decides", async () => {
    const app = setup("costs");
    await app.answer(0, 4);
    app.write();
    await app.changed(5);
    await app.answer(2, 5);
    expect(app.shown()).toBe("5/0");
    await app.answer(1, 5);
    expect(app.shown()).toBe("5/0");

    app.write();
    await app.changed(6);
    await app.answer(4, 6);
    expect(app.shown()).toBe("6/0");
    await app.post({ id: app.sent[3]!.id, ok: false, status: 409 });
    expect(app.shown()).toBe("6/1");
  });

  it.each(["costs", undefined])(
    "does not take a read's revision for the app's own write (%s)",
    async (dataset) => {
      const app = setup(dataset);
      await app.answer(0, 4);
      await app.changed(5);
      // A read run as an ordinary invoke answers with the newest revision, here someone else's.
      app.write();
      await app.answer(2, 5);
      await app.answer(1, 5);
      expect(app.shown()).toBe("5/1");
    },
  );
});
