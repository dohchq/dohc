import { describe, expect, it } from "vitest";
import { generateAppSource, planNewApp } from "./appSource";
import { discoverSites } from "./sites";

const options = { title: "Ledger", appRoot: "finance/ledger" };

describe("app source generation", () => {
  it("matches the starter fixture", () => {
    expect(generateAppSource(options)).toMatchSnapshot();
  });

  it("is found as a configured app by site detection", () => {
    const paths = generateAppSource(options).map((file) => `finance/ledger/${file.path}`);
    expect(discoverSites(paths)).toEqual([
      expect.objectContaining({
        root: "finance/ledger",
        kind: "configured",
        confidence: "high",
        diagnostics: [],
      }),
    ]);
  });
});

describe("new app plan", () => {
  it.each([
    ["", "missing", "appRoot must name a folder"],
    ["app", "file", "appRoot is not a directory: app"],
    ["app", { entryCount: 1 }, "app folder already exists and is not empty: app"],
  ] as const)("refuses %j in a %j folder", (appRoot, folder, reason) => {
    expect(planNewApp({ appRoot, folder })).toEqual({ ok: false, reason });
  });
});
