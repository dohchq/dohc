import { expect, it } from "vitest";
import { evictKeptAppTabs } from "./keptAppTabs";

const apps = ["a", "b", "c", "d", "e"].map((name) => `site://apps/${name}`);

it("lets go of the least recently shown apps past the cap, in place", () => {
  // Shown in the order a, c, b, d, e; e is on screen.
  const order = [apps[0], apps[2], apps[1], apps[3], apps[4]];
  expect(evictKeptAppTabs(apps, order, new Set([apps[4]]), 2)).toEqual({
    kept: [apps[3], apps[4]],
    order: [apps[3], apps[4]],
  });
  expect(evictKeptAppTabs(apps, order, new Set([apps[4]]), 4).kept).toEqual([
    apps[1],
    apps[2],
    apps[3],
    apps[4],
  ]);
});

it("never lets go of an app on screen, even past the cap", () => {
  const shown = new Set([apps[0], apps[1], apps[2]]);
  const result = evictKeptAppTabs(apps, apps, shown, 2);
  expect(result.kept).toEqual([apps[0], apps[1], apps[2]]);
});

it("keeps everything at or under the cap", () => {
  expect(evictKeptAppTabs(apps, apps, new Set(), 8).kept).toEqual(apps);
});
