import { expect, it } from "vitest";
import { liveOpenFailureWords, LiveTicketFailure } from "./liveOpenRefusalLog";

it("shows a fixed live host sentence whole, also once the mint has wrapped it, and of any other failure only its class, keeping no cause", () => {
  const known = new Error("Service document activation is incomplete.");
  expect(liveOpenFailureWords(known)).toBe("Service document activation is incomplete.");
  expect(liveOpenFailureWords(new LiveTicketFailure(known))).toBe(
    "Service document activation is incomplete.",
  );
  const other = new TypeError("Cannot read /srv/notes/private-plan.md with key K7tN9TMwIopGHUhP");
  expect(liveOpenFailureWords(other)).toBe("TypeError");
  const wrapped = new LiveTicketFailure(other);
  expect(liveOpenFailureWords(wrapped)).toBe("TypeError");
  expect(wrapped.cause).toBeUndefined();
  expect(
    JSON.stringify({ ...wrapped, message: wrapped.message, stack: wrapped.stack }),
  ).not.toContain("K7tN9TMwIopGHUhP");
});
