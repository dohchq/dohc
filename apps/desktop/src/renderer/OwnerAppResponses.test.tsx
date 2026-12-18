// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OwnerAppResponses } from "./OwnerAppResponses";

const accepted = {
  kind: "accepted",
  acceptanceId: "accepted-1",
  objectId: "object-1",
  momentId: "moment-1",
  publicPrincipalId: "public-person-1",
  versionId: "main",
  collectionPath: "trip/responses",
  path: "trip/responses/vote.md",
  acceptedAtMs: 1,
};
const page = { action: "list", acceptances: [accepted], nextAcceptanceId: null };
const api = { ownerAppResponses: vi.fn() };
beforeEach(() => {
  vi.stubGlobal("dohcDesktop", api);
  api.ownerAppResponses.mockResolvedValue(page);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

async function load() {
  fireEvent.click(screen.getByRole("button", { name: "Load responses" }));
  await screen.findByText(accepted.path);
}

it("shows response provenance and requires confirmation before removing a holder's responses", async () => {
  render(<OwnerAppResponses workspaceId="workspace" grantId="grant" />);
  await load();
  expect(api.ownerAppResponses).toHaveBeenCalledWith({
    action: "list",
    workspaceId: "workspace",
    grantId: "grant",
    limit: 100,
  });
  const trigger = screen.getByRole("button", { name: /Remove this holder.s responses/ });
  trigger.focus();
  fireEvent.click(trigger);
  expect(screen.getByRole("dialog").textContent).toContain("including responses outside this page");
  expect(api.ownerAppResponses).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(document.activeElement).toBe(trigger);
  expect(screen.queryByRole("dialog")).toBeNull();
});
