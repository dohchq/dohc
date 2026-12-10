// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MermaidRenderScheduler,
  renderMermaidDiagram,
  type MermaidRenderFn,
  type MermaidRenderResult,
} from "./mermaidRender";

describe("MermaidRenderScheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("drops a stale render result superseded by a newer edit", async () => {
    let resolveFirst: (value: { svg: string }) => void = () => {};
    const first = new Promise<{ svg: string }>((resolve) => {
      resolveFirst = resolve;
    });
    const render = vi
      .fn<MermaidRenderFn>()
      .mockImplementationOnce(() => first)
      .mockImplementationOnce(async () => ({ svg: "<svg>second</svg>" }));
    const results: MermaidRenderResult[] = [];
    const scheduler = new MermaidRenderScheduler(render, (_key, r) => results.push(r));

    scheduler.schedule("a", "first-source");
    await vi.advanceTimersByTimeAsync(400); // fires the first (still in-flight) render
    scheduler.schedule("a", "second-source");
    await vi.advanceTimersByTimeAsync(400); // fires + resolves the second render

    resolveFirst({ svg: "<svg>first</svg>" }); // late resolution of the superseded call
    await Promise.resolve();
    await Promise.resolve();

    expect(results.filter((r) => r.status === "rendered")).toEqual([
      { status: "rendered", svg: "<svg>second</svg>" },
    ]);
  });
});

// --- `renderMermaidDiagram`: the lazy-import wrapper around the real
// `mermaid` package. mermaid can't run in jsdom, so the import is mocked;
// this only checks the wrapper's contract (strict security, render args). ---

vi.mock("mermaid", () => {
  const initialize = vi.fn();
  const render = vi.fn(async (id: string, text: string) => ({
    svg: `<svg data-id="${id}">${text.length}</svg>`,
  }));
  return { default: { initialize, render } };
});

describe("renderMermaidDiagram (mocked mermaid import)", () => {
  it("initializes with strict security and renders the given source", async () => {
    const mermaid = (await import("mermaid")).default as unknown as {
      initialize: ReturnType<typeof vi.fn>;
      render: ReturnType<typeof vi.fn>;
    };

    const { svg } = await renderMermaidDiagram("dohc-mermaid-1", "graph TD;\nA-->B");

    expect(mermaid.initialize).toHaveBeenCalledWith(
      expect.objectContaining({ startOnLoad: false, securityLevel: "strict" }),
    );
    expect(mermaid.render).toHaveBeenCalledWith("dohc-mermaid-1", "graph TD;\nA-->B");
    expect(svg).toContain("<svg");
  });
});

// --- integration: a real Editor + jsdom, mirroring calloutChrome.test.ts's
// pattern, with a directly-injected fake render fn (exercises the plugin's
// decoration + async DOM-sync wiring end to end). ---
