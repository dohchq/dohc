import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { linkResolver, type LinkKind } from "./linkResolution";

// The engine's own cases, read where the engine reads them, so a case added there runs here too.
const fixture = JSON.parse(
  readFileSync(
    new URL("../../../crates/dohc-engine-runtime/src/links/parity.json", import.meta.url),
    "utf8",
  ),
) as {
  resolve: {
    name?: string;
    source: string;
    literal: string;
    kind: LinkKind;
    target: string | null;
    paths?: string[];
  }[];
};

describe("linkResolver", () => {
  it("passes every resolve case the engine passes", () => {
    expect(fixture.resolve.length).toBeGreaterThan(0);
    for (const { name, source, literal, kind, target, paths } of fixture.resolve) {
      const listed = paths ?? (target === null ? [source] : [source, target]);
      expect(linkResolver(listed).resolve(source, literal, kind), name ?? literal).toBe(target);
    }
  });
});
