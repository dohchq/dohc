import { describe, expect, it } from "vitest";
import type { ShareAccess } from "@dohc/security-contract/share-selector";
import {
  joinedByAccount,
  ReceivedByAnotherAccountError,
  receivedShareSignIn,
  shareViewTakesPosts,
  shareViewWriteLevel,
  shareViewWriteScopeOf,
  workspaceCreateOffers,
  workspaceWriteRefusal,
} from "./shareWriteGate";

function marker(access: ShareAccess | "unreadable", ended = false) {
  return {
    shareId: "share-1",
    granterEmail: "granter@dohc.test",
    relayUrl: "https://relay.test",
    ended,
    grantedSelector:
      access === "unreadable" ? { paths: ["docs"] } : { paths: ["docs"], versionId: null, access },
  };
}

it("gives a relay action only the sign-in of the account that received the share", () => {
  const view = { relayUrl: "https://relay.test", recipientUserId: "user-1" };
  const mine = { userId: "user-1", relayUrl: "https://relay.test/", token: "mine" };
  expect(receivedShareSignIn(view, mine)).toEqual(mine);
  for (const none of [null, { userId: "user-1", token: "mine" }])
    expect(() => receivedShareSignIn(view, none)).toThrow("Sign in to your server first.");
  for (const [other, words] of [
    [{ ...mine, userId: "user-2" }, "signed in to a different account"],
    [{ ...mine, relayUrl: "https://other.test" }, "Sign in to the server this share came from."],
  ] as const) {
    expect(() => receivedShareSignIn(view, other)).toThrow(words);
    expect(() => receivedShareSignIn(view, other)).toThrow(ReceivedByAnotherAccountError);
  }
});

// The rule every local write gate asks: file changes, capture, sending,
// Collection buttons, chat and the CLI. Each fails in a direction that costs
// something, so every input is stated.
describe("shareViewWriteLevel", () => {
  const PLACES = [
    { path: "docs/a.md" },
    { folder: "docs" },
    { group: "wire-team" },
    "somewhere",
  ] as const;

  it("gives a path share's level at every place", () => {
    for (const access of ["view", "comment", "edit"] as const) {
      for (const place of PLACES)
        expect(shareViewWriteLevel({ access, ended: false }, place)).toBe(access);
    }
  });

  it("gives an ended share no level at any place", () => {
    for (const access of ["view", "comment", "edit"] as const) {
      for (const place of PLACES) {
        expect(
          shareViewWriteLevel({ access, ended: true }, place),
          `${access}: an ended share takes a write nothing will ever send`,
        ).toBeNull();
      }
    }
  });
});

// The other rule, and the one 27 handlers sit behind. It is deliberately not
// the rule above: those handlers write the workspace FOLDER, and a share
// view's folder is a projection of its engine store — so a raw-disk write
// there leaves a projection stating content no moment does, which nothing can
// ever send and the next pull silently overwrites.
//
// The level cannot widen it, and this is the property that matters: an edit
// share view is refused here exactly as a view share is. The one write a
// share view admits is routed to the engine through `ShareViewFiles.change`,
// which asks `shareViewWriteLevel` at each path instead.
describe("workspaceWriteRefusal", () => {
  it("refuses every share view, at every level, including edit", () => {
    for (const access of ["view", "comment", "edit", "unreadable"] as const) {
      expect(
        workspaceWriteRefusal(marker(access)),
        `${access}: a level-aware ordinary-write gate opens every raw-disk writer on a share view`,
      ).toBe("This is a shared view. Ask granter@dohc.test for changes.");
    }
  });

  it("refuses a marker whose value was lost", () => {
    expect(
      workspaceWriteRefusal(null),
      "`?? null` reads a damaged marker as an ordinary workspace",
    ).toBe("This is a shared view. Ask the person who shared it for changes.");
  });
});

// A received share belongs to the account that opened it. Signed out, a local
// change waits for that account, and nothing goes to the relay. Another
// account gets neither. Each row fails if its writer reads as another.
describe("the receiving-account rule", () => {
  const received = { ...marker("edit"), recipientUserId: "recipient-a" };
  const recipient = { userId: "recipient-a", relayUrl: "https://relay.test" };
  const PLACES = [
    { path: "docs/a.md" },
    { folder: "docs" },
    { group: "wire-team" },
    "somewhere",
  ] as const;

  it.each([
    ["the account that received it", recipient, "joined", true, true],
    [
      "another account",
      { userId: "someone-else", relayUrl: "https://relay.test" },
      "other",
      false,
      false,
    ],
    [
      "the same user id on another relay",
      { userId: "recipient-a", relayUrl: "https://other-relay.test" },
      "other",
      false,
      false,
    ],
    ["nobody", null, "signed-out", true, false],
  ] as const)(
    "with %s signed in, takes local writes and relay actions as the writer allows",
    (_name, credentials, writer, local, relay) => {
      const scope = shareViewWriteScopeOf(received, credentials)!;
      expect(scope.writer).toBe(writer);
      for (const place of PLACES) {
        expect(shareViewWriteLevel(scope, place), JSON.stringify(place)).toBe(
          local ? "edit" : null,
        );
      }
      expect(shareViewTakesPosts(scope)).toBe(local);
      expect(workspaceCreateOffers(scope)).toEqual({
        write: local,
        folder: false,
        collection: local,
      });
      expect(joinedByAccount(received, credentials)).toBe(relay);
    },
  );

  it("checks a copy that does not record its relay by account alone", () => {
    const { relayUrl: _relayUrl, ...older } = received;
    expect(shareViewWriteScopeOf(older, recipient)?.writer).toBe("joined");
    expect(shareViewWriteScopeOf(older, { ...recipient, userId: "someone-else" })?.writer).toBe(
      "other",
    );
  });

  it("applies to a copy opened from a link, which records its account", () => {
    const linked = { ...received, fromLink: true };
    expect(shareViewWriteScopeOf(linked, recipient)?.writer).toBe("joined");
    expect(shareViewWriteScopeOf(linked, { ...recipient, userId: "someone-else" })?.writer).toBe(
      "other",
    );
  });

  it("names no writer for a copy that ended or records no account", () => {
    expect(shareViewWriteScopeOf({ ...received, ended: true }, recipient)?.writer).toBeUndefined();
    expect(shareViewWriteScopeOf(marker("edit"), recipient)?.writer).toBeUndefined();
  });

  it("gives a copy left from a membership no level, whoever is signed in", () => {
    const left = {
      ...received,
      grantedSelector: { paths: [], versionId: null, access: "edit", wholeWorkspace: true },
    };
    for (const credentials of [recipient, { ...recipient, userId: "someone-else" }, null]) {
      const scope = shareViewWriteScopeOf(left, credentials)!;
      for (const place of PLACES) expect(shareViewWriteLevel(scope, place)).toBeNull();
      expect(shareViewTakesPosts(scope)).toBe(false);
      expect(workspaceCreateOffers(scope).write).toBe(false);
    }
  });
});
