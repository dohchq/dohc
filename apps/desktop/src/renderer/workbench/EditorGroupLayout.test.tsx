// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useFocusSurface } from "../ui/focusReturn";
import { EditorGroupLayout } from "./EditorGroupLayout";
import { EditorTabs } from "./EditorTabs";

afterEach(cleanup);

const noop = () => {};

// Groups with real tab strips, closed the way the shell closes them: a group
// in a split that loses its last tab collapses, and its right neighbour, or
// else its left one, becomes active.
function Workbench(props: { groups: { id: string; tabs: string[] }[]; active: string }) {
  const [groups, setGroups] = useState(props.groups);
  const [active, setActive] = useState(props.active);
  const root = useRef<HTMLDivElement>(null);
  useFocusSurface(root, () => null);
  const close = (groupId: string, path: string) => {
    const index = groups.findIndex((group) => group.id === groupId);
    const next = groups.map((group) =>
      group.id === groupId ? { ...group, tabs: group.tabs.filter((tab) => tab !== path) } : group,
    );
    if (next[index].tabs.length > 0 || next.length === 1) return setGroups(next);
    const remaining = next.filter((group) => group.id !== groupId);
    setGroups(remaining);
    if (active === groupId) setActive((remaining[index] ?? remaining[index - 1]).id);
  };
  return (
    <div ref={root} data-focus-surface="workspace" tabIndex={-1}>
      <EditorGroupLayout
        groups={groups.map((group, index) => ({
          id: group.id,
          size: 1,
          content: (
            <EditorTabs
              groupId={group.id}
              groupNumber={index + 1}
              tabs={group.tabs.map((path) => ({ path }))}
              activeTab={group.tabs[0] ?? null}
              activeTabDirty={false}
              recoveryPaths={new Set<string>()}
              onActivate={noop}
              onClose={close}
              onContextMenu={noop}
              onMove={noop}
              onMoveToGroup={noop}
              onCreateGroupRight={noop}
            />
          ),
        }))}
        activeGroupId={active}
        onFocusGroup={setActive}
        onResizeGroups={noop}
      />
    </div>
  );
}

function renderLayout(onResizeGroups = vi.fn()) {
  const onFocusGroup = vi.fn();
  render(
    <EditorGroupLayout
      groups={[
        { id: "left", size: 1, content: <button type="button">Left editor</button> },
        { id: "right", size: 1, content: <button type="button">Right editor</button> },
      ]}
      activeGroupId="left"
      onFocusGroup={onFocusGroup}
      onResizeGroups={onResizeGroups}
    />,
  );
  return { onFocusGroup, onResizeGroups };
}

describe("EditorGroupLayout", () => {
  it("hands focus and the active mark to the empty group a keyboard close leaves in a split", async () => {
    render(
      <Workbench
        groups={[
          { id: "left", tabs: ["a.md"] },
          { id: "middle", tabs: [] },
          { id: "right", tabs: ["b.md"] },
        ]}
        active="right"
      />,
    );
    screen.getByTestId("tab-b.md").focus();
    fireEvent.keyDown(document.activeElement!, { key: "Delete" });
    const left = screen.getByRole("region", { name: "Editor group 1" });
    const middle = screen.getByRole("region", { name: "Editor group 2" });
    await waitFor(() => expect(document.activeElement).toBe(middle));
    expect(screen.queryByRole("region", { name: "Editor group 3" })).toBeNull();
    expect(screen.getByTestId("editor-group-layout").dataset.split).toBe("true");
    expect(middle.getAttribute("aria-current")).toBe("true");
    expect(left.getAttribute("aria-current")).toBeNull();
    expect(middle.querySelector('[data-testid="editor-tabs-active-group"]')).not.toBeNull();
  });

  it("previews pointer moves locally and commits adjacent groups once on release", () => {
    const { onResizeGroups } = renderLayout();
    const layout = screen.getByTestId("editor-group-layout");
    Object.defineProperty(layout, "getBoundingClientRect", {
      configurable: true,
      value: () => ({ width: 1000 }),
    });
    const separator = screen.getByRole("separator", { name: "Resize editor groups" });
    Object.defineProperty(separator, "setPointerCapture", {
      configurable: true,
      value: vi.fn(),
    });

    fireEvent.pointerDown(separator, { button: 0, pointerId: 4, clientX: 500 });
    fireEvent.pointerMove(separator, {
      pointerId: 4,
      buttons: 1,
      clientX: 600,
    });
    expect(screen.getByTestId("editor-group-left").style.flexGrow).toBe("1.2");
    expect(screen.getByTestId("editor-group-right").style.flexGrow).toBe("0.8");
    fireEvent.pointerMove(separator, {
      pointerId: 4,
      buttons: 1,
      clientX: 700,
    });
    expect(screen.getByTestId("editor-group-left").style.flexGrow).toBe("1.4");
    expect(onResizeGroups).not.toHaveBeenCalled();

    fireEvent.pointerUp(separator, { pointerId: 4 });
    expect(onResizeGroups).toHaveBeenCalledOnce();
    expect(onResizeGroups).toHaveBeenCalledWith("left", "right", 1.4);
  });
});
