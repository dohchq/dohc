import { readFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { canonicalContent, normalize, undeclaredRoots } from "./canonical.js";
import { DOHC_SCHEMA } from "./rustPeer.js";

const GOLDEN = new URL("../fixtures/canonical-format-two.json", import.meta.url);

it("a format-2 note reads as the canonical golden the Rust harness also reads", () => {
  const doc = markdownToYDoc("- [ ] a\n  - b\n", { bodySequence: true, clientID: 1 });
  const content = normalize(canonicalContent(doc, DOHC_SCHEMA) as never);
  const made = {
    update: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64"),
    content,
  };
  if (process.env.YRS_INTEROP_WRITE_FIXTURES === "1")
    writeFileSync(GOLDEN, `${JSON.stringify(made, null, 2)}\n`);
  expect(JSON.parse(readFileSync(GOLDEN, "utf8"))).toEqual(made);
  expect(undeclaredRoots(content)).toEqual([]);
  const roots = content as Record<string, { delta?: { insert: { tag?: string } }[]; value?: object }>;
  expect(roots.sequence?.delta?.some(({ insert }) => insert.tag === "block")).toBe(true);
  expect(Object.keys(roots.containers?.value ?? {}).length).toBeGreaterThan(0);
});
