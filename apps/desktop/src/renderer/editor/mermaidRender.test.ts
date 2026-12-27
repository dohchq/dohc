// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { renderMermaidDiagram } from "./mermaidRender";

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

    const source = "graph TD;\nA-->B";
    const { svg } = await renderMermaidDiagram(source);
    const second = await renderMermaidDiagram(source);

    expect(mermaid.initialize).toHaveBeenCalledWith(
      expect.objectContaining({
        startOnLoad: false,
        securityLevel: "strict",
        suppressErrorRendering: true,
      }),
    );
    expect(mermaid.render).toHaveBeenCalledWith(expect.stringMatching(/^dohc-mermaid-/), source);
    expect(second.svg).not.toBe(svg);
    expect(svg).toContain("<svg");
  });
});
