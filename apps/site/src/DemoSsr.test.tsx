import { describe, expect, it } from "vitest";
import { extractBuildPageAssets } from "../pages";
import { renderDemoSsr } from "./DemoSsr";

describe("DemoSsr", () => {
  it("renders the seeded workspace, job ticket, and trip shortcuts without any loading indicator", () => {
    const ssr = renderDemoSsr();
    expect(ssr.shadowHtml).toContain("demo-window");
    expect(ssr.shadowHtml).toContain('data-ssr-path="Trip plan.md"');
    expect(ssr.shadowHtml).toContain("data-demo-task-text=");
    expect(ssr.shadowHtml).toContain("Five of us in Lisbon");
    expect(ssr.shadowHtml).not.toContain("Loading workspace");
    expect(ssr.shadowHtml.match(/type="checkbox"/g)?.length).toBeGreaterThanOrEqual(4);
    expect(ssr.jobHtml).toContain("Priya");
    expect(ssr.jobHtml).toContain("Open planner");
    expect(ssr.jobHtml).not.toContain('rel="preload"');
    expect(ssr.tripActionsHtml).toContain("data-demo-trip-path");
  });
});

describe("extractBuildPageAssets", () => {
  it("extracts inlined site styles alongside preloads and module scripts", () => {
    const privacy =
      '<html><head><style data-site-styles>body{color:#000}</style><script type="module" src="/assets/nav.js"></script></head></html>';
    const notFound =
      '<html><head><link rel="preload" href="/assets/inter.woff2" as="font" type="font/woff2" crossorigin></head></html>';
    const assets = extractBuildPageAssets(privacy, notFound);
    expect(assets.headTags).toContain("<style data-site-styles>body{color:#000}</style>");
    expect(assets.headTags).toContain('href="/assets/inter.woff2"');
    expect(assets.headTags).toContain('src="/assets/nav.js"');
  });
});
