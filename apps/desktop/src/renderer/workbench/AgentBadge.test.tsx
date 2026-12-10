// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AgentBadge, AgentSettingsProvider } from "./AgentBadge";
import { DEFAULT_USER_SETTINGS } from "../../settings/userSettings";
import { settingsWithAgent } from "../../testing/agentSettings";

const mine = { group: "agent-mine", hue: null, self: true } as const;
const theirs = { group: "agent-theirs", hue: null, self: false } as const;
const ada = { ...DEFAULT_USER_SETTINGS, profile: { preferredName: "Ada" } };

function tooltipFor(
  author: { authorDisplayName: string; authorOwnerDisplayName?: string; authorAgentId?: string },
  presentation: typeof mine | typeof theirs,
  settings = settingsWithAgent(
    { name: "Nova", launch: { command: "local-tool --private-path" } },
    ada,
  ),
) {
  render(
    <AgentSettingsProvider settings={settings}>
      <AgentBadge testIdPrefix="chats-post" author={author} presentation={presentation} />
    </AgentSettingsProvider>,
  );
  fireEvent.focus(screen.getByTestId("chats-post-agent-badge"));
  return screen.getByRole("tooltip", { hidden: true }).textContent ?? "";
}

afterEach(cleanup);
describe("agent badge", () => {
  it("finds your agent only by the id its run's message carries", () => {
    expect(tooltipFor({ authorDisplayName: "Atlas", authorAgentId: "default" }, mine)).toContain(
      "Your runner command",
    );
    cleanup();
    for (const name of ["Agent", "Nova"]) {
      expect(
        tooltipFor(
          { authorDisplayName: name },
          mine,
          settingsWithAgent({ name, launch: { command: "local-tool" } }, ada),
        ),
      ).not.toContain("Your runner command");
      cleanup();
    }
    expect(tooltipFor({ authorDisplayName: "Nova", authorAgentId: "codex" }, mine)).not.toContain(
      "Your runner command",
    );
  });
});
