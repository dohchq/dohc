// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SIDEBAR_SETTINGS } from "../../settings/userSettings";
import { SidebarViewsControl } from "./SidebarViewsControl";

afterEach(cleanup);

describe("SidebarViewsControl", () => {
  it("hides Graph by default, moves a view, and hides or shows views", () => {
    const onChange = vi.fn();
    render(<SidebarViewsControl sidebar={DEFAULT_SIDEBAR_SETTINGS} onChange={onChange} />);

    expect(screen.getAllByTestId("sidebar-view").map((row) => row.dataset.view)).toEqual([
      "explorer",
      "chats",
      "search",
      "graph",
      "history",
    ]);
    for (const label of ["Show Explorer", "Show Chats", "Show Search", "Show History"]) {
      expect(screen.getByRole("switch", { name: label }).getAttribute("aria-checked")).toBe("true");
    }
    expect(screen.getByRole("button", { name: "Move Explorer up" }).hasAttribute("disabled")).toBe(
      true,
    );
    expect(screen.getByRole("button", { name: "Move History down" }).hasAttribute("disabled")).toBe(
      true,
    );

    expect(screen.queryByRole("button", { name: "Move Apps up" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Move History up" }));
    expect(onChange).toHaveBeenLastCalledWith({
      ...DEFAULT_SIDEBAR_SETTINGS,
      order: ["explorer", "chats", "search", "history", "graph"],
    });

    const graph = screen.getByRole("switch", { name: "Show Graph" });
    expect(graph.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(graph);
    expect(onChange).toHaveBeenLastCalledWith({ ...DEFAULT_SIDEBAR_SETTINGS, hidden: [] });
    fireEvent.click(screen.getByRole("switch", { name: "Show Search" }));
    expect(onChange).toHaveBeenLastCalledWith({
      ...DEFAULT_SIDEBAR_SETTINGS,
      hidden: ["graph", "search"],
    });
  });
});
