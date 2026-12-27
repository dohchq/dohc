// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bridge } from "../bridge";
import { IncrementalMarkdownDocument } from "./IncrementalMarkdownDocument";

vi.mock("../bridge", () => ({ bridge: vi.fn() }));
vi.mock("react-markdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-markdown")>();
  return { ...actual, default: vi.fn(actual.default) };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("IncrementalMarkdownDocument", () => {
  it("updates a reused heading's source line when the previous chunk grows", () => {
    const components = {};
    const paragraph = "x".repeat(4300) + "\n\n";
    const body = paragraph + "## Plan\n\n" + paragraph.repeat(8);
    const view = render(<IncrementalMarkdownDocument body={body} components={components} />);
    const heading = () => view.getByRole("heading", { name: "Plan" }).dataset.headingLine;
    expect(heading()).toBe("3");
    view.rerender(
      <IncrementalMarkdownDocument body={"Intro\n\n" + body} components={components} />,
    );
    expect(heading()).toBe("5");
  });

  it("keeps root-relative, external, and unsafe link routing separate", async () => {
    // The external open waits on the confirm gate, so it lands a microtask
    // after the click. Await it before asserting either way.
    const flushExternalOpen = () => new Promise((resolve) => setTimeout(resolve, 0));
    const openWorkspaceLink = vi.fn();
    const openExternalUrl = vi.fn().mockResolvedValue(undefined);
    vi.mocked(bridge).mockReturnValue({
      openExternalUrl,
    } as any);
    const view = render(
      <IncrementalMarkdownDocument
        body={[
          "[Root](/plan.md?mode=preview#risks)",
          "[External](https://example.com/plan?mode=preview#risks)",
          "[Unsafe](javascript:alert(1)?mode=preview#risks)",
        ].join(" ")}
        components={{}}
        onOpenWorkspaceLink={openWorkspaceLink}
      />,
    );

    const root = view.getByRole("link", { name: "Root" });
    const rootClick = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      detail: 1,
    });
    expect(root.dispatchEvent(rootClick)).toBe(false);
    await flushExternalOpen();
    expect(openWorkspaceLink).toHaveBeenCalledWith({
      path: "/plan.md",
      rawFragment: "risks",
    });
    expect(openExternalUrl).not.toHaveBeenCalled();

    const external = view.getByRole("link", { name: "External" });
    const externalClick = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      detail: 1,
    });
    expect(external.dispatchEvent(externalClick)).toBe(false);
    await flushExternalOpen();
    expect(openExternalUrl).toHaveBeenCalledWith({
      url: "https://example.com/plan?mode=preview#risks",
    });
    expect(openWorkspaceLink).toHaveBeenCalledOnce();

    expect(view.queryByRole("link", { name: "Unsafe" })).toBeNull();
    expect(view.getByText("Unsafe")).toBeTruthy();
    expect(openExternalUrl).toHaveBeenCalledOnce();
  });
});
