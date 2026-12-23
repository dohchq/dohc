import { describe, expect, it } from "vitest";
import { RelaySessionError } from "../mainChatIpcHandlers";
import { createRelayShareJson, relayShareErrorCopy } from "./relayShareJson";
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

describe("a canvas share the relay refuses", () => {
  const refused = (path: string, body: { code: string; error: string }, status: number) =>
    createRelayShareJson({
      fetch: async () => new Response(JSON.stringify({ ok: false, ...body }), { status }),
      unauthorized: async () => false,
      sessionEnded: () => false,
    })(credentials, path, { method: "POST", body: "{}" }).catch(
      (caught: unknown) => (caught as Error).message,
    );

  it("shows the relay's own words, as for a Room that hasn't synced or a second share", async () => {
    const room = {
      code: "invalid_chat",
      error: "The relay has not received this group yet. Try again after it syncs.",
    };
    const again = {
      code: "conflict",
      error: "This canvas is already shared with this person. Change its level instead.",
    };
    expect(await refused("/sync/w/canvas-shares", room, 400)).toBe(
      "The relay has not received this Room yet. Try again after it syncs.",
    );
    expect(await refused("/sync/w/canvas-shares", again, 409)).toBe(again.error);
    // A file share keeps its own words for the same code.
    expect(await refused("/sync/w/shares", room, 400)).toBe(
      "dohc cannot share this Group yet. Wait for it to sync, then try again.",
    );
  });

  it("says what a bare default means for a canvas, never the relay's code words", async () => {
    const canvas = "/sync/w/canvas-shares";
    expect(
      await refused(canvas, { code: "invalid_chat", error: "chat is not shareable" }, 400),
    ).toBe("This canvas's Room can't be shared.");
    expect(await refused(canvas, { code: "not_found", error: "not found" }, 404)).toBe(
      "Your server couldn't share this canvas. It may still be syncing, or the server may need an update.",
    );
    expect(await refused(canvas, { code: "not_found", error: " " }, 404)).toBe(
      "Your server couldn't share this canvas. It may still be syncing, or the server may need an update.",
    );
    const owned = {
      code: "not_found",
      error: "Only lists you own in this home can come with a canvas.",
    };
    expect(await refused(canvas, owned, 404)).toBe(owned.error);
    expect(await refused(canvas, { code: "conflict", error: "conflict" }, 409)).toBe(
      "dohc could not share this canvas. Try again.",
    );
  });
});

describe("a Resume the relay refuses for a document that moved", () => {
  it("says to check and try again, not to open a screen that is gone", () => {
    expect(relayShareErrorCopy(409, { error: "refused", movedTo: "Notes/plan.md" })).toBe(
      "Live editing could not resume for Notes/plan.md. Check where it stands now, then try again.",
    );
  });
});
