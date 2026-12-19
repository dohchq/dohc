// @vitest-environment jsdom
import { cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import type { DatasetDescription } from "@dohc/security-contract/dataset";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmailShareForm } from "../EmailShareForm";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { useCanvasShareLists } from "./CanvasShareLists";
import type { Source } from "./types";

const bridgeMock = {
  automationShareImpact: vi.fn(),
  createRelayShare: vi.fn(),
  dataset: vi.fn(),
};
vi.mock("../bridge", () => ({ bridge: () => bridgeMock }));
const store = vi.hoisted(() => ({ readLayout: vi.fn(), resolveCards: vi.fn() }));
vi.mock("./canvasStore", () => store);

const CANVAS = "11111111-2222-4333-8444-555555555555";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [READ, EDIT, TALLY] = [id(5), id(6), id(7)];
const stock: DatasetDescription = {
  datasetId: id(1),
  name: "Stock",
  revision: 3,
  revisionSha256: "a".repeat(64),
  tables: [],
  operations: [
    { operationId: READ, name: "read", label: "Read stock", readOnly: true, access: "helper" },
    { operationId: EDIT, name: "edit", label: "Edit stock", readOnly: false, access: "helper" },
    { operationId: TALLY, name: "tally", label: "Tally", readOnly: true, access: "owner" },
  ],
} as unknown as DatasetDescription;

beforeEach(() => {
  vi.resetAllMocks();
  bridgeMock.automationShareImpact.mockResolvedValue({ stops: [] });
  bridgeMock.createRelayShare.mockResolvedValue({
    shareId: "share-1",
    grantId: "grant-1",
    shareCode: "dohc-share:share-1:http://relay.test",
    recipientEmail: "ben@dohc.test",
    invitationEmail: "sent",
  });
});
afterEach(cleanup);

describe("the lists a canvas share offers", () => {
  it("are only this home's Data Collections with a widget on the canvas", async () => {
    const table = (path: string, datasetId: string): Source => ({
      kind: "table",
      path,
      datasetId,
      tableId: id(9),
    });
    store.readLayout.mockResolvedValue({ layout: { cards: [] }, hash: "h" });
    store.resolveCards.mockResolvedValue(
      new Map<string, Source>([
        ["a", table("Library/Stock/dataset.json", stock.datasetId)],
        // Another owner's list, received into this home.
        ["b", table("shared-with-me/ana/Prices/dataset.json", id(2))],
        ["c", { kind: "file", path: "Library/Notes/collection.yaml" }],
        ["d", { kind: "app", path: "Library/Shop" }],
        ["e", { kind: "room" }],
        // A second widget of the same list.
        ["f", table("Library/Stock/dataset.json", stock.datasetId)],
      ]),
    );
    bridgeMock.dataset.mockResolvedValue({ kind: "description", dataset: stock });
    const { result } = renderHook(() => useCanvasShareLists("ws-1", CANVAS), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <WorkspaceSessionProvider workspaceId="ws-1">{children}</WorkspaceSessionProvider>
      ),
    });
    await waitFor(() => expect(result.current.lists).toEqual([stock]));
    expect(result.current.missed).toBe(false);
    expect(bridgeMock.dataset).toHaveBeenCalledTimes(1);
    expect(bridgeMock.dataset).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      datasetPath: "Library/Stock/dataset.json",
      action: "describe",
    });
  });
});

describe("Share canvas", () => {
  const user = () => userEvent.setup();
  const sheet = () =>
    render(
      <EmailShareForm
        workspaceId="ws-1"
        target={{
          kind: "paths",
          paths: [`canvas-${CANVAS}`],
          label: "Print fair",
          canvas: { id: CANVAS, room: "room-wire" },
        }}
        canvasLists={{ lists: [stock], missed: false, retry: () => undefined }}
      />,
    );
  async function choose(u: ReturnType<typeof user>, level: "view" | "comment" | "edit") {
    await u.click(screen.getByTestId("share-access"));
    await u.click(await screen.findByTestId(`share-access-${level}`));
  }
  const box = (name: string) => screen.queryByRole("checkbox", { name: new RegExp(name) });

  it("includes nothing at first, and says what comes along as plain lines", () => {
    sheet();
    expect(screen.getByTestId(`canvas-share-list-${stock.datasetId}`).textContent).toContain(
      "Not shared",
    );
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    expect(screen.getByTestId("canvas-share-terms").textContent).toContain(
      "The person sees the Room's whole history",
    );
  });

  it("offers write actions only at Edit, and lowering the level drops them", async () => {
    const u = user();
    sheet();
    await u.click(screen.getByRole("button", { name: "Include Stock" }));
    expect((box("Read stock") as HTMLInputElement).checked).toBe(true);
    expect(box("Edit stock")).toBeNull();
    expect(box("Tally")).toBeNull();

    await choose(u, "edit");
    await u.click(box("Edit stock")!);
    expect((box("Edit stock") as HTMLInputElement).checked).toBe(true);
    await choose(u, "comment");
    expect(box("Edit stock")).toBeNull();
    await choose(u, "edit");
    expect((box("Edit stock") as HTMLInputElement).checked).toBe(false);

    await choose(u, "view");
    await u.type(screen.getByTestId("share-email"), "ben@dohc.test");
    await u.click(screen.getByTestId("share-create"));
    expect(bridgeMock.createRelayShare.mock.calls[0]![0].canvas.lists).toEqual([
      {
        datasetId: stock.datasetId,
        operationIds: [READ],
        revision: 3,
        revisionSha256: "a".repeat(64),
      },
    ]);
  });

  it("makes one share named by the canvas title, with its Room", async () => {
    const u = user();
    sheet();
    await u.type(screen.getByTestId("share-email"), "ben@dohc.test");
    expect(screen.getByTestId("share-create").textContent).toBe("Share");
    await u.click(screen.getByTestId("share-create"));
    expect(bridgeMock.createRelayShare).toHaveBeenCalledTimes(1);
    expect(bridgeMock.createRelayShare).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      recipientEmail: "ben@dohc.test",
      access: "view",
      paths: [`canvas-${CANVAS}`],
      canvas: { channelWireId: "room-wire", subjectName: "Print fair", lists: [] },
    });
  });

  it("shows the relay's refusal as it is", async () => {
    const u = user();
    const words = "This canvas is already shared with this person. Change its level instead.";
    bridgeMock.createRelayShare.mockRejectedValue(new Error(words));
    sheet();
    await u.type(screen.getByTestId("share-email"), "ben@dohc.test");
    await u.click(screen.getByTestId("share-create"));
    expect((await screen.findByTestId("share-error")).textContent).toBe(words);
  });
});
