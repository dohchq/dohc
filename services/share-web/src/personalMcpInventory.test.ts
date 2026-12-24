import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const GUIDE_FILES = [
  "SKILL.md",
  "references/collections-and-datasets.md",
  "references/automations.md",
] as const;

it("keeps the inlined guides the same as skills/dohc", async () => {
  const skills = new URL("../../../skills/dohc/", import.meta.url);
  const current = Object.fromEntries(
    GUIDE_FILES.map((file) => [file, readFileSync(new URL(file, skills), "utf8")]),
  );
  await expect(`${JSON.stringify(current, null, 2)}\n`).toMatchFileSnapshot(
    "./personalMcpGuides.json",
  );
});
