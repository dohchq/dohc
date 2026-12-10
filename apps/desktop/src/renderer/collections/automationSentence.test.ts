import { describe, expect, it } from "vitest";
import {
  automationSentence,
  httpAllowText,
  sentenceText,
  type Automation,
} from "./automationSentence";

const fetchStats: Automation = {
  id: "pull",
  name: "Pull stats",
  enabled: true,
  when: { kind: "schedule", every: "hour", at: ":00", timezone: "UTC" },
  if: null,
  do: [
    {
      kind: "http",
      url: { kind: "literal", url: "https://us.posthog.com/api/projects/1/query/" },
      method: "GET",
      headers: [],
      secretHeaders: [{ name: "Authorization", secret: "POSTHOG_KEY", prefix: "Bearer " }],
      body: null,
      as: "stats",
    },
    {
      kind: "add-record",
      values: [
        { field: "Pageviews", value: { kind: "formula", expression: "stats.results[0][0]" } },
        { field: "Source", value: { kind: "literal", value: "PostHog" } },
      ],
      collection: null,
      as: null,
      operation: null,
    },
    { kind: "run-file", file: "rows.js", as: null },
  ],
};

describe("http step copy", () => {
  it("says which website a fetch calls, which secret it attaches, and which fields it writes", () => {
    expect(httpAllowText(fetchStats, 0)).toBe(
      "This step fetches data from us.posthog.com with secret POSTHOG_KEY in its Authorization header, and saves the answer as stats. Later steps write Pageviews from it and run rows.js with it. Allow it before dohc sends requests there.",
    );
    expect(sentenceText(automationSentence(fetchStats))).toContain(
      "fetch data from us.posthog.com and save it as stats",
    );
  });
});
