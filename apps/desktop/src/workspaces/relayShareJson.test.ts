import { describe, expect, it } from "vitest";
import { RelaySessionError } from "../mainChatIpcHandlers";
import { createRelayShareJson } from "./relayShareJson";
import { SERVER_SESSION_ENDED } from "./relayShareResponses";

const credentials = {
  serverUrl: "https://account",
  relayUrl: "https://relay",
  userId: "old",
  token: "old-token",
};

async function refusal(session: { endedHere: boolean; endedBefore: boolean }) {
  const json = createRelayShareJson({
    fetch: async () => new Response(JSON.stringify({ ok: false }), { status: 401 }),
    unauthorized: async () => session.endedHere,
    sessionEnded: () => session.endedBefore,
  });
  const error = await json(credentials, "/sync/w/shares").catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(RelaySessionError);
  const { message, sessionWasCurrent } = error as RelaySessionError;
  return { message, sessionWasCurrent };
}

describe("a relay-share JSON call the relay refuses as signed out", () => {
  it("says to sign in again when it ended the session", async () => {
    expect(await refusal({ endedHere: true, endedBefore: false })).toEqual({
      message: SERVER_SESSION_ENDED,
      sessionWasCurrent: true,
    });
  });

  it("says to sign in again when the server already ended the session", async () => {
    expect(await refusal({ endedHere: false, endedBefore: true })).toEqual({
      message: SERVER_SESSION_ENDED,
      sessionWasCurrent: true,
    });
  });

  // After an account switch, the old account's request comes back refused, but
  // the person is signed in.
  it("says the session changed when another account is signed in", async () => {
    expect(await refusal({ endedHere: false, endedBefore: false })).toEqual({
      message: "Your server session changed. Try again.",
      sessionWasCurrent: false,
    });
  });
});
