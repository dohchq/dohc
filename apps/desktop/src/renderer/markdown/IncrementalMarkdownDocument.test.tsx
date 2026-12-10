// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Components } from "react-markdown";
import { bridge } from "../bridge";
import { IncrementalMarkdownDocument } from "./IncrementalMarkdownDocument";

vi.mock("../bridge", () => ({ bridge: vi.fn() }));
vi.mock("react-markdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-markdown")>();
  return { ...actual, default: vi.fn(actual.default) };
});

const MULTI_SLICE_HEADING_COUNT = 240;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function multiSliceDocument(label: string) {
  return Array.from(
    { length: MULTI_SLICE_HEADING_COUNT },
    (_, index) => `# ${label} ${index + 1}\n\n${`${label.toLowerCase()} body `.repeat(70)}`,
  ).join("\n\n");
}

function stubIdleCallbacks() {
  let nextId = 1;
  const scheduled = new Map<number, IdleRequestCallback>();
  const pending = new Map<number, IdleRequestCallback>();
  const request = vi.fn((callback: IdleRequestCallback) => {
    const id = nextId++;
    scheduled.set(id, callback);
    pending.set(id, callback);
    return id;
  });
  const cancel = vi.fn((id: number) => {
    pending.delete(id);
  });
  const deadline: IdleDeadline = {
    didTimeout: false,
    timeRemaining: () => 50,
  };

  vi.stubGlobal("requestIdleCallback", request);
  vi.stubGlobal("cancelIdleCallback", cancel);

  return {
    request,
    cancel,
    scheduled,
    pending,
    async invoke(callback: IdleRequestCallback) {
      await act(async () => {
        callback(deadline);
      });
    },
    async finishBackfill() {
      let sliceCount = 0;
      while (pending.size > 0) {
        expect(sliceCount).toBeLessThan(MULTI_SLICE_HEADING_COUNT);
        const next = pending.entries().next().value;
        expect(next).toBeDefined();
        const [id, callback] = next!;
        pending.delete(id);
        await act(async () => {
          callback(deadline);
        });
        sliceCount += 1;
      }
      expect(sliceCount).toBeGreaterThan(1);
    },
  };
}

describe("IncrementalMarkdownDocument", () => {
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

  it("ignores a canceled callback after replacing an unfinished document", async () => {
    const idle = stubIdleCallbacks();
    const components: Components = {};
    const firstBody = multiSliceDocument("First");
    const secondBody = multiSliceDocument("Other");
    let commitCount = 0;
    const onRender = () => {
      commitCount += 1;
    };
    const document = (body: string) => (
      <Profiler id="document" onRender={onRender}>
        <IncrementalMarkdownDocument body={body} components={components} />
      </Profiler>
    );

    const view = render(document(firstBody));
    const firstOpeningCount = view.container.querySelectorAll("h1").length;
    const staleEntry = idle.scheduled.entries().next().value;
    expect(staleEntry).toBeDefined();
    const [staleId, staleCallback] = staleEntry!;

    view.rerender(document(secondBody));
    const replacementHeadings = Array.from(
      view.container.querySelectorAll("h1"),
      (heading) => heading.textContent,
    );
    expect(replacementHeadings).toHaveLength(firstOpeningCount);
    expect(replacementHeadings.every((heading) => heading?.startsWith("Other"))).toBe(true);
    expect(idle.cancel).toHaveBeenCalledWith(staleId);
    expect(idle.pending.has(staleId)).toBe(false);
    expect(idle.pending.size).toBeGreaterThan(0);

    const replacementCommitCount = commitCount;
    await idle.invoke(staleCallback);
    expect(commitCount).toBe(replacementCommitCount);
    expect(
      Array.from(view.container.querySelectorAll("h1"), (heading) => heading.textContent),
    ).toEqual(replacementHeadings);

    await idle.finishBackfill();
    expect(view.container.querySelectorAll("h1")).toHaveLength(MULTI_SLICE_HEADING_COUNT);
    expect(
      Array.from(view.container.querySelectorAll("h1")).every((heading) =>
        heading.textContent?.startsWith("Other"),
      ),
    ).toBe(true);
  });
});
