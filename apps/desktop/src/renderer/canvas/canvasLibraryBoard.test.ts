// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  window.dispatchEvent(new Event("pagehide"));
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it("reads new stock after a change, including changes during the previous read", async () => {
  document.body.innerHTML = '<div id="root"></div>';
  const host = {};
  vi.stubGlobal("parent", host);
  const reads: { id: string; operation: string }[] = [];
  const port = {
    postMessage: (request: (typeof reads)[number]) => reads.push(request),
    start() {},
    close() {},
    onmessage: (_message: { data: unknown }) => {},
  };
  await import("../../../../../examples/stock-orders/board.ts");
  window.dispatchEvent(
    new MessageEvent("message", {
      source: host as Window,
      ports: [port as unknown as MessagePort],
      data: { kind: "dohc-app-channel", version: 1 },
    }),
  );
  const changed = (revision: number) =>
    port.onmessage({ data: { kind: "dataset.changed", dataset: "main", revision } });
  const reply = async (read: number, remaining: number) => {
    expect(reads[read].operation).toBe("listItems");
    port.onmessage({
      data: {
        id: reads[read].id,
        ok: true,
        value: { result: [{ id: "p", name: "Print", remaining }] },
      },
    });
    await vi.waitFor(() =>
      expect(document.querySelector("#stock")?.textContent).toContain(`${remaining} available`),
    );
  };
  await reply(0, 5);
  changed(1);
  changed(2);
  changed(3);
  expect(reads).toHaveLength(2);
  await reply(1, 4);
  expect(reads).toHaveLength(3);
  await reply(2, 2);
});
