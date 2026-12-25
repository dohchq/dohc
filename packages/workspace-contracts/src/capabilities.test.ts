import { expect, it } from "vitest";
import { CAPABILITIES, CAPABILITY_ID_PATTERN, RETIRED_CAPABILITY_IDS } from "./capabilities";
import issuedIds from "./capabilityIds.issued.json";

it("accounts for every issued id as current or retired, and never reuses a retired one", () => {
  // Insert new ids in sorted order. Never delete an issued id.
  const current = Object.keys(CAPABILITIES);
  const retired: readonly string[] = RETIRED_CAPABILITY_IDS;
  expect(issuedIds).toEqual([...new Set([...current, ...retired])].sort());
  for (const id of issuedIds) expect(id).toMatch(CAPABILITY_ID_PATTERN);
  for (const id of retired) expect(current).not.toContain(id);
});
