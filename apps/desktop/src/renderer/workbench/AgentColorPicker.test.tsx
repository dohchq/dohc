// @vitest-environment jsdom
import "../../testing/legendListMock";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { ActorPresentation } from "../../ipc/bridgeContract";
import type { IdentityHue } from "@dohc/workspace-contracts/agent-hues";
import {
  AgentColorAvatar,
  AgentColorContext,
  AgentColorName,
  AgentColorScope,
  saveAgentColor,
} from "./AgentColorPicker";
import { clearAgentColorOverrides } from "./actorPresentation";
import { ChatAvatar } from "./ChatAvatar";

afterEach(() => {
  clearAgentColorOverrides();
  cleanup();
});

const ORBIT: ActorPresentation = { group: "7", hue: "plum", self: false };

function Row(props: {
  save?: (group: string, hue: IdentityHue | null) => void;
  presentation?: ActorPresentation;
  kind?: "human" | "agent" | "automation";
}) {
  const presentation = props.presentation ?? ORBIT;
  const kind = props.kind ?? "agent";
  const row = (
    <AgentColorScope name="Orbit" kind={kind} presentation={presentation}>
      <AgentColorAvatar>
        <ChatAvatar name="Orbit" kind={kind} presentation={presentation} />
      </AgentColorAvatar>
      <span data-testid="author">
        <AgentColorName>Orbit</AgentColorName>
      </span>
      <button type="button">After</button>
    </AgentColorScope>
  );
  return props.save === undefined ? (
    row
  ) : (
    <AgentColorContext.Provider value={props.save}>{row}</AgentColorContext.Provider>
  );
}

// jsdom has no top layer, so an open popover reads as hidden to role and
// name queries. Its roles and names are read as attributes.
const dialog = () => screen.queryByTestId("agent-color-popover");
const radios = () => [
  ...dialog()!.querySelectorAll<HTMLElement>('[role="radiogroup"] [role="radio"]'),
];
const swatch = (name: string) => {
  const found = radios().find((radio) => radio.getAttribute("aria-label") === name);
  if (!found) throw new Error(`no ${name} swatch`);
  return found;
};

it("saves a pick under the token's group, closes, and returns focus; Olive clears the choice", async () => {
  const user = userEvent.setup();
  const save = vi.fn();
  render(<Row save={save} />);
  const trigger = screen.getByRole("button", { name: "Color for Orbit" });
  await user.click(trigger);
  await user.click(swatch("Teal"));
  expect(save).toHaveBeenLastCalledWith("7", "teal");
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(trigger);
  await user.click(trigger);
  await user.click(swatch("Olive"));
  expect(save).toHaveBeenLastCalledWith("7", null);
});

it("reports a refused save with Try again, which saves the same choice again", async () => {
  const api = {
    setAgentColor: vi
      .fn()
      .mockRejectedValueOnce(new Error("Choose an agent shown in this workspace."))
      .mockResolvedValue(undefined),
  };
  const report = vi.fn();
  saveAgentColor(api, "workspace-a", report)("7", null);
  await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
  expect(report.mock.calls[0]![0]).toBe("dohc could not save this agent's color.");
  expect((report.mock.calls[0]![1] as Error).message).toContain(
    "Choose an agent shown in this workspace.",
  );
  (report.mock.calls[0]![2] as () => void)();
  expect(api.setAgentColor).toHaveBeenLastCalledWith({
    workspaceId: "workspace-a",
    group: "7",
    hue: null,
  });
  expect(api.setAgentColor).toHaveBeenCalledTimes(2);
});
