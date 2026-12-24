import { expect, it } from "vitest";
import { planNewApp } from "./appSource";

it("refuses an app folder that already has files in it", () => {
  expect(planNewApp({ appRoot: "app", folder: { entryCount: 1 } })).toEqual({
    ok: false,
    reason: "app folder already exists and is not empty: app",
  });
});
