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
});
