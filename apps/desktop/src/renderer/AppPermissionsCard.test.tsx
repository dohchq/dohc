// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseAppExternalDeclaration } from "@dohc/security-contract/app-external";
import { AppAccessSummary } from "./AppPermissionsCard";

describe("AppAccessSummary outside calls", () => {
  afterEach(() => {
    cleanup();
  });
  const [events, usage] = parseAppExternalDeclaration({
    events: {
      method: "POST",
      url: "https://us.posthog.com/api/projects/{{project}}/query/",
      body: { kind: "EventsQuery" },
      params: { project: { type: "integer", min: 1, max: 999 } },
      secret: { name: "POSTHOG_KEY", header: "Authorization", prefix: "Bearer " },
    },
    usage: {
      method: "GET",
      url: "https://api.example.com/usage",
      query: { period: "{{period}}" },
      params: { period: { type: "enum", values: ["month, week", "day"] } },
      headers: { "X-Version": "2" },
      secret: { name: "EXAMPLE_KEY", header: "X-Api-Key" },
    },
  });

  it("marks a call the approval does not have, or has in another form", () => {
    render(
      <AppAccessSummary
        capabilities={[]}
        approved={[]}
        external={[events!, usage!]}
        approvedExternal={[{ ...events!, path: "/api/projects/{{project}}/other/" }]}
        failed={false}
        onRetry={vi.fn()}
      />,
    );
    const [post, get] = screen.getAllByTestId("app-access-external");
    expect(post!.textContent).toContain("Changed");
    expect(get!.textContent).toContain("New");
  });
});
