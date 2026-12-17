// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { resolveLinkNavigation } from "./wikilinkNavigation";
afterEach(() => vi.unstubAllGlobals());
it("uses the resolved engine path and fragment", async () => {
  const linksResolve = vi
    .fn()
    .mockResolvedValueOnce({ results: [{ path: "actual.md", fragment: "part" }] });
  vi.stubGlobal("dohcDesktop", { linksResolve });
  expect(await resolveLinkNavigation("ws", "source.md", "actual#part", "wikilink", 8)).toEqual({
    path: "actual.md",
    create: false,
    headingTarget: { anchor: "part", nonce: 8 },
  });
  expect(linksResolve).toHaveBeenCalledWith({
    workspaceId: "ws",
    source: "source.md",
    literals: [{ kind: "wikilink", literal: "actual#part" }],
  });
});
