// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { canvasContext } from "./canvasContext.testSupport";
import { UseWithList } from "./UseWithList";

const { copy } = vi.hoisted(() => ({ copy: vi.fn() }));
vi.mock("./listAppCopy", () => ({
  listAppChoices: async () => ({
    original: { name: "Night", datasetPath: "Night/dataset.json" },
    choices: ["Custom", "Rain"].map((name) => ({
      datasetId: name,
      name,
      datasetPath: name + "/dataset.json",
    })),
    operations: [],
  }),
  copyListApp: copy,
}));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it("can choose another board immediately after a refusal", async () => {
  const ctx = canvasContext({ folder: "Dinner" });
  vi.stubGlobal("dohcDesktop", {
    dataset: async () => ({ kind: "list", datasets: [], nextCursor: null }),
  });
  copy
    .mockRejectedValueOnce(Error("Custom rules"))
    .mockResolvedValueOnce({ root: "rain", title: "Draw" });
  const placed = vi.fn();
  render(
    <WorkspaceSessionProvider workspaceId={ctx.workspaceId}>
      <UseWithList ctx={ctx} appRoot="draw" title="Draw" onClose={vi.fn()} onCopy={placed} />
    </WorkspaceSessionProvider>,
  );
  const submit = () =>
    fireEvent.click(screen.getByRole("button", { name: "Copy and review access" }));
  fireEvent.click(await screen.findByRole("radio", { name: /Custom/ }));
  submit();
  await screen.findByRole("alert");
  fireEvent.click(screen.getByRole("radio", { name: /Rain/ }));
  submit();
  await vi.waitFor(() => expect(placed).toHaveBeenCalledOnce());
});
