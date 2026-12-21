// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_USER_SETTINGS } from "../../settings/userSettings";
import type { CanvasContext } from "./types";
import { bridgeMock, channel } from "../workbench/chatBridgeMock.testHarness";
import { inMemoryChat } from "../workbench/chatThreadView.testHarness";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasRoom } from "./CanvasRoom";

const lane = vi.hoisted(() => ({ renders: 0, title: "" }));
vi.mock("../workbench/ChatLane", () => ({
  ChatLane: (props: { room: { title: string; emptyAction: React.ReactNode } }) => {
    lane.renders += 1;
    lane.title = props.room.title;
    return <div>{props.room.emptyAction}</div>;
  },
}));

// What the desk keeps the same from one of its renders to the next.
const kept = {
  workspaceId: "home",
  canvasTitles: new Map<string, string>(),
  folder: "Shop",
  channel: channel({ id: "Shop", type: "chat" }),
  files: [],
  folders: [],
  settings: { settings: DEFAULT_USER_SETTINGS, source: "default" as const },
  report: vi.fn(),
  notice: vi.fn(),
  openSettings: vi.fn(),
  open: vi.fn(),
  refresh: vi.fn(),
};
// The desk builds a new context and new handlers on each render.
const room = (title: string, onNewList: () => void) => (
  <WorkspaceSessionProvider workspaceId="home">
    <CanvasRoom
      ctx={{ ...kept, title, revision: 0 } as unknown as CanvasContext}
      onNewList={onNewList}
    />
  </WorkspaceSessionProvider>
);

beforeEach(() => {
  localStorage.clear();
  lane.renders = 0;
  vi.stubGlobal("dohcDesktop", { ...bridgeMock, ...inMemoryChat("home").port });
});

it("renders only when the desk's context changed, and calls the desk's latest handler", () => {
  const first = vi.fn();
  const latest = vi.fn();
  const view = render(room("Shop", first));
  const renders = lane.renders;
  view.rerender(room("Shop", latest));
  expect(lane.renders).toBe(renders);
  fireEvent.click(screen.getByRole("button", { name: "New list" }));
  expect(first).not.toHaveBeenCalled();
  expect(latest).toHaveBeenCalledOnce();
  // A renamed canvas is a change the Room shows.
  view.rerender(room("Shop floor", latest));
  expect(lane.renders).toBeGreaterThan(renders);
  expect(lane.title).toBe("Shop floor");
});
