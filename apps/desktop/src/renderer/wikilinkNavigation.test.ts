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

it.each([
  ["ambiguous", "notes/ambiguous.md", null],
  ["./guide.markdown", "notes/guide.markdown", null],
  ["./new%23plan.md", "notes/new#plan.md", null],
  ["./new%23release%231.md#decisions", "notes/new#release#1.md", "decisions"],
])("opens the engine creation path for %s", async (literal, create, fragment) => {
  vi.stubGlobal("dohcDesktop", {
    linksResolve: vi.fn().mockResolvedValue({ results: [{ path: null, create, fragment }] }),
  });
  expect(await resolveLinkNavigation("ws", "notes/source.md", literal, "markdown", 9)).toEqual({
    path: create,
    create: true,
    ...(fragment === null ? {} : { headingTarget: { anchor: fragment, nonce: 9 } }),
  });
});
