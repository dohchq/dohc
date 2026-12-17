import { describe, expect, it, vi } from "vitest";
import { createWorkspaceFileOpens } from "./workspaceFileOpens";

const notes = { workspaceId: "ws-notes" };

function harness() {
  const shown = new Map<object, string>();
  const send = vi.fn();
  const opens = createWorkspaceFileOpens<object, typeof notes>({
    shownWorkspaceId: (contents) => shown.get(contents),
    send,
  });
  return { shown, send, opens };
}

describe("createWorkspaceFileOpens", () => {
  it("holds a file until its window opens that workspace", () => {
    const h = harness();
    const loading = {};
    h.opens.request(loading, notes, "a.md");
    expect(h.send).not.toHaveBeenCalled();
    h.opens.shown(loading, "ws-notes");
    expect(h.send).toHaveBeenCalledWith(loading, notes, "a.md");
    h.opens.shown(loading, "ws-notes");
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  it("drops a held file when its window opens another workspace first", () => {
    const h = harness();
    const window = {};
    h.opens.request(window, notes, "a.md");
    h.opens.shown(window, "ws-trip");
    h.opens.shown(window, "ws-notes");
    expect(h.send).not.toHaveBeenCalled();
  });
});
