import { describe, expect, it, vi } from "vitest";
import { createEditorPool } from "./editorPool";

const URI = "file:///editor/page.html";
const STARTED = '{"kind":"started"}';
const owner = () => ({ message: vi.fn<(raw: string) => void>(), lost: vi.fn<() => void>() });

describe("the page web views", () => {
  it("gives the loaded spare to one page only, and never uses it again", () => {
    const pool = createEditorPool();
    pool.prepare(URI);
    const spareId = pool.state().editors[0]!.id;
    pool.message(spareId, STARTED);

    const first = pool.take(URI, owner());
    const second = pool.take(URI, owner());
    expect(first).toMatchObject({ id: spareId, spare: true, started: true });
    expect(second).toMatchObject({ spare: false, started: false });
    expect(second.id).not.toBe(spareId);

    first.release();
    second.release();
    expect(pool.state().editors).toEqual([]);
    pool.prepare(URI);
    expect([first.id, second.id]).not.toContain(pool.state().editors[0]!.id);
  });

  it("says a spare can take a page only once its script runs, not when its HTML loads", () => {
    const pool = createEditorPool();
    pool.prepare(URI);
    const { id } = pool.state().editors[0]!;
    pool.message(id, '{"kind":"head"}');
    expect(pool.state().editors[0]!.started).toBe(false);
    pool.message(id, STARTED);
    expect(pool.take(URI, owner()).started).toBe(true);
  });

  it("keeps each page's messages and scripts to its own web view, and ends both at release", () => {
    const pool = createEditorPool();
    const [a, b] = [owner(), owner()];
    const [pageA, pageB] = [pool.take(URI, a), pool.take(URI, b)];
    const [intoA, intoB] = [vi.fn(), vi.fn()];
    pool.attach(pageA.id, intoA);
    pool.attach(pageB.id, intoB);

    pool.message(pageA.id, "from A");
    pageB.injectJavaScript("to B");
    expect(a.message.mock.calls).toEqual([["from A"]]);
    expect(b.message).not.toHaveBeenCalled();
    expect(intoB.mock.calls).toEqual([["to B"]]);
    expect(intoA).not.toHaveBeenCalled();

    // A's web view is still going away.
    pageA.release();
    pool.message(pageA.id, "late");
    pool.lost(pageA.id);
    pageA.injectJavaScript("late");
    expect(a.message).toHaveBeenCalledTimes(1);
    expect(a.lost).not.toHaveBeenCalled();
    expect(intoA).not.toHaveBeenCalled();
  });

  it("holds one spare at most, and wants the next once the opening page has drawn or gone", () => {
    const pool = createEditorPool();
    pool.prepare(URI);
    pool.prepare(URI);
    expect(pool.state()).toMatchObject({ editors: [{}], wanted: false });

    const drawn = pool.take(URI, owner());
    pool.prepare(URI);
    expect(pool.state()).toMatchObject({ editors: [{ id: drawn.id }], wanted: false });
    drawn.painted();
    expect(pool.state().wanted).toBe(true);

    const left = pool.take(URI, owner());
    expect(pool.state().wanted).toBe(false);
    left.release();
    expect(pool.state()).toMatchObject({ editors: [{ id: drawn.id }], wanted: true });
  });

  it("drops the spare when the account ends, and leaves an open page's web view", () => {
    const pool = createEditorPool();
    const page = pool.take(URI, owner());
    page.painted();
    pool.prepare(URI);
    pool.discard();
    expect(pool.state().editors.map(({ id }) => id)).toEqual([page.id]);
  });

  it("replaces a lost spare once the app returns to the front or a page has opened", () => {
    const pool = createEditorPool();
    const loseSpare = () => {
      pool.prepare(URI);
      pool.lost(pool.state().editors[0]!.id);
      expect(pool.state()).toEqual({ editors: [], wanted: false, inUse: false });
    };
    loseSpare();
    pool.resume();
    expect(pool.state().wanted).toBe(true);

    loseSpare();
    pool.take(URI, owner()).release();
    expect(pool.state().wanted).toBe(true);
  });

  it("tells the page its web view is lost, and leaves what to do to the page", () => {
    const pool = createEditorPool();
    const page = owner();
    const taken = pool.take(URI, page);
    pool.lost(taken.id);
    expect(page.lost).toHaveBeenCalledTimes(1);
    expect(pool.state().editors).toHaveLength(1);
  });

  it("keeps a sketch's spare only while a screen lists one, and never beside an open sketch", () => {
    const pool = createEditorPool({ onDemand: true });
    pool.prepare(URI);
    expect(pool.state()).toEqual({ editors: [], wanted: false, inUse: false });

    const canvas = pool.expect();
    const home = pool.expect();
    pool.prepare(URI);
    const { id } = pool.state().editors[0]!;
    home();
    expect(pool.state().editors.map((each) => each.id)).toEqual([id]);

    const open = pool.take(URI, owner());
    expect(open.id).toBe(id);
    open.painted();
    expect(pool.state()).toMatchObject({ wanted: false, inUse: true });
    open.release();
    expect(pool.state()).toMatchObject({ wanted: true, inUse: false });

    pool.prepare(URI);
    canvas();
    expect(pool.state()).toEqual({ editors: [], wanted: false, inUse: false });
  });
});
