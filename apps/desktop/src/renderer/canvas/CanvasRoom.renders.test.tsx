// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_USER_SETTINGS } from "../../settings/userSettings";
import type { CanvasContext } from "./types";
import { bridgeMock, channel } from "../workbench/chatBridgeMock.testHarness";
import { emptyChatThreadReads } from "../workbench/chatThreadView";
import { inMemoryChat } from "../workbench/chatThreadView.testHarness";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasRoom } from "./CanvasRoom";

const lane = vi.hoisted(() => ({ renders: 0, title: "" }));
vi.mock("../workbench/ChatLane", () => ({
  ChatLane: (props: { room: { title: string } }) => {
    lane.renders += 1;
    lane.title = props.room.title;
    return null;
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
const reads = emptyChatThreadReads();
// The desk builds a new context and new handlers on each render.
const room = (title: string) => (
  <WorkspaceSessionProvider workspaceId="home">
    <CanvasRoom ctx={{ ...kept, title, revision: 0 } as unknown as CanvasContext} reads={reads} />
  </WorkspaceSessionProvider>
);

beforeEach(() => {
  localStorage.clear();
  lane.renders = 0;
  vi.stubGlobal("dohcDesktop", { ...bridgeMock, ...inMemoryChat("home").port });
});

it("renders only when the desk's context changed", () => {
  const view = render(room("Shop"));
  const renders = lane.renders;
  view.rerender(room("Shop"));
  expect(lane.renders).toBe(renders);
  // A renamed canvas is a change the Room shows.
  view.rerender(room("Shop floor"));
  expect(lane.renders).toBeGreaterThan(renders);
  expect(lane.title).toBe("Shop floor");
});
