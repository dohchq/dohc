import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import type { LINKS_DECLARATIONS } from "./linksDeclarations";

type Declarations = typeof LINKS_DECLARATIONS;

function changeLinks(change: (declarations: Declarations) => object) {
  vi.resetModules();
  vi.doMock("./linksDeclarations", async (importOriginal) => {
    const { LINKS_DECLARATIONS: declarations } = await importOriginal<{
      LINKS_DECLARATIONS: Declarations;
    }>();
    return { LINKS_DECLARATIONS: change(declarations) };
  });
}

afterEach(() => {
  vi.doUnmock("./linksDeclarations");
  vi.resetModules();
});

// The type refuses these too, unless the input is widened to z.ZodObject.
it.each(["actor", "workspaceId"] as const)(
  "refuses a declared input that names %s",
  async (field) => {
    changeLinks((declarations) => ({
      ...declarations,
      linksEdges: {
        ...declarations.linksEdges,
        input: declarations.linksEdges.input.extend({ [field]: z.string() }) as z.ZodObject,
      },
    }));
    await expect(import("./capabilities")).rejects.toThrow(
      `linksEdges input names ${field}, which its doors set.`,
    );
  },
);

it.each(["receivedShare", "readOnlyWorkspace"] as const)(
  "refuses a declared read with no %s rule",
  async (rule) => {
    changeLinks((declarations) => {
      const { [rule]: _removed, ...admission } = declarations.linksEdges.admission;
      return { ...declarations, linksEdges: { ...declarations.linksEdges, admission } };
    });
    await expect(import("./capabilities")).rejects.toThrow(
      `linksEdges has no listed ${rule} rule.`,
    );
  },
);
