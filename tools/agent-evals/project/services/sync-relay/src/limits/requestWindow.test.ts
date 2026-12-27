import { expect, it } from "vitest";
import { allowRequest, REQUESTS_PER_WINDOW } from "./requestWindow";

it("refuses a request over the limit and says how many were made", () => {
  const window = { startedAt: 0, count: REQUESTS_PER_WINDOW };
  const answer = allowRequest(window, 10);
  expect(answer.allowed).toBe(false);
  expect(answer.message).toContain("601 of 600");
});
it("starts a new window after a minute", () => {
  expect(allowRequest({ startedAt: 0, count: 900 }, 60_000).allowed).toBe(true);
});
