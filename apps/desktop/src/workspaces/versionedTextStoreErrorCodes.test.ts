import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { VERSIONED_TEXT_STORE_ERROR_CODES } from "./workspaceEngineCaptureLiveStore";

const crates = fileURLToPath(new URL("../../../../crates/", import.meta.url));

/** Every lower-case quoted string in the engine crates' source, outside their test modules. */
function engineStrings(): ReadonlySet<string> {
  const strings = new Set<string>();
  for (const crate of readdirSync(crates)) {
    const src = join(crates, crate, "src");
    if (!existsSync(src)) continue;
    for (const entry of readdirSync(src, { recursive: true, encoding: "utf8" })) {
      if (!entry.endsWith(".rs") || /(^|[\\/])tests?([\\/]|\.rs$)/u.test(entry)) continue;
      for (const [, text] of readFileSync(join(src, entry), "utf8").matchAll(/"([a-z-]+)"/gu))
        strings.add(text!);
    }
  }
  return strings;
}

describe("the versioned text store's refusal codes", () => {
  it("lists only codes the engine can send", () => {
    const sent = engineStrings();
    expect(VERSIONED_TEXT_STORE_ERROR_CODES.filter((code) => !sent.has(code))).toEqual([]);
  });
});
