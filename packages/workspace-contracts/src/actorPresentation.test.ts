import { expect, it } from "vitest";
import { shownAgentName } from "./actorPresentation";
it("shows an agent's name only when no character in it can hide or reorder text", () => {
  for (const name of ["Nova", "Café 2", "Agent_1.v-2"]) expect(shownAgentName(name)).toBe(name);
  for (const name of ["‮avon", "No​va", "Nova⁦", "ㅤ", "Nova­", "Nova﻿", "No‍va", "Nova", "No va"]) {
    expect(shownAgentName(name), JSON.stringify(name)).toBeUndefined();
  }
  expect(shownAgentName(undefined)).toBeUndefined();
});
