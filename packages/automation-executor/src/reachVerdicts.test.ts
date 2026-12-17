import { describe, expect, it } from "vitest";
import { mergedReachVerdict, nextReachVerdict, parseReachHandover } from "./reachVerdicts";

const allowed = { allowed: true } as const;
const stoppedByBob = {
  allowed: false,
  reason: "bob@dohc.test cannot edit Budget.",
  person: "bob@dohc.test",
} as const;

describe("reach verdicts", () => {
  it("allows a step first seen allowed, and stops one first seen stopped", () => {
    expect(nextReachVerdict(undefined, allowed, true)).toEqual({
      verdict: "allowed",
      stoppedFor: null,
    });
    expect(nextReachVerdict(undefined, stoppedByBob, true)).toEqual({
      verdict: "stopped",
      stoppedFor: "bob@dohc.test",
    });
  });

  it("holds an allowed step once for each link that could have written it and stopped editing", () => {
    const trip = { evidence: "g-trip#1", name: "Anyone who had your share link to Trip" };
    const notes = { evidence: "g-notes#1", name: "Anyone who had your share link to Notes" };
    const former = { allowed: true, formerStops: [trip] } as const;
    const held = { verdict: "held", stoppedFor: trip.name, accountedLinks: ["g-trip#1"] };
    expect(nextReachVerdict(undefined, former, true)).toEqual(held);
    // Allowed before the link ended: the link may have switched it on since.
    expect(nextReachVerdict({ verdict: "allowed", stoppedFor: null }, former, true)).toEqual(held);
    const confirmed = {
      verdict: "allowed",
      stoppedFor: null,
      accountedLinks: ["g-trip#1"],
    } as const;
    expect(nextReachVerdict(confirmed, former, true)).toEqual(confirmed);
    expect(
      nextReachVerdict(confirmed, { allowed: true, formerStops: [trip, notes] }, true),
    ).toEqual({
      verdict: "held",
      stoppedFor: notes.name,
      accountedLinks: ["g-notes#1", "g-trip#1"],
    });
    expect(nextReachVerdict(confirmed, stoppedByBob, true)).toEqual({
      verdict: "stopped",
      stoppedFor: "bob@dohc.test",
      narrowed: true,
      accountedLinks: ["g-trip#1"],
    });
    expect(
      nextReachVerdict({ verdict: "held", stoppedFor: "ana@dohc.test" }, former, true),
    ).toEqual({ verdict: "held", stoppedFor: "ana@dohc.test", accountedLinks: ["g-trip#1"] });
    // The same link, after an editing period under a newer generation, is new evidence.
    expect(
      nextReachVerdict(
        confirmed,
        { allowed: true, formerStops: [{ ...trip, evidence: "g-trip#2" }] },
        true,
      ),
    ).toEqual({ verdict: "held", stoppedFor: trip.name, accountedLinks: ["g-trip#1", "g-trip#2"] });
  });

  it("holds a stopped step that becomes allowed, and keeps holding it until someone confirms", () => {
    const held = nextReachVerdict(
      { verdict: "stopped", stoppedFor: "bob@dohc.test" },
      allowed,
      true,
    );
    expect(held).toEqual({ verdict: "held", stoppedFor: "bob@dohc.test" });
    expect(nextReachVerdict(held, allowed, true)).toEqual(held);
  });

  it("stops a held or allowed step whose reach narrows again", () => {
    expect(
      nextReachVerdict({ verdict: "held", stoppedFor: "bob@dohc.test" }, stoppedByBob, true)
        .verdict,
    ).toBe("stopped");
    expect(
      nextReachVerdict({ verdict: "allowed", stoppedFor: null }, stoppedByBob, true).verdict,
    ).toBe("stopped");
    expect(nextReachVerdict({ verdict: "allowed", stoppedFor: null }, allowed, true).verdict).toBe(
      "allowed",
    );
  });

  it("marks a switched-on step that could run and now cannot, until it is dismissed or reach comes back", () => {
    const narrowed = nextReachVerdict({ verdict: "allowed", stoppedFor: null }, stoppedByBob, true);
    expect(narrowed).toEqual({ verdict: "stopped", stoppedFor: "bob@dohc.test", narrowed: true });
    expect(nextReachVerdict(narrowed, stoppedByBob, true)).toEqual(narrowed);
    // Dismissed: it stays stopped and is not announced again.
    expect(
      nextReachVerdict({ verdict: "stopped", stoppedFor: "bob@dohc.test" }, stoppedByBob, true),
    ).toEqual({ verdict: "stopped", stoppedFor: "bob@dohc.test" });
    expect(nextReachVerdict(narrowed, allowed, true)).toEqual({
      verdict: "held",
      stoppedFor: "bob@dohc.test",
    });
    expect(
      nextReachVerdict({ verdict: "allowed", stoppedFor: null }, stoppedByBob, false).narrowed,
    ).toBeUndefined();
    expect(nextReachVerdict(narrowed, stoppedByBob, false)).toEqual({
      verdict: "stopped",
      stoppedFor: "bob@dohc.test",
    });
    expect(
      nextReachVerdict({ verdict: "held", stoppedFor: "bob@dohc.test" }, stoppedByBob, true)
        .narrowed,
    ).toBeUndefined();
  });

  it("auto-resumes a previously allowed step only when allowedCodeDigest was recorded while allowed and code files are unchanged", () => {
    const allowedWithCode = nextReachVerdict(undefined, allowed, true, "code-hash-1");
    expect(allowedWithCode).toEqual({
      verdict: "allowed",
      stoppedFor: null,
      allowedCodeDigest: "code-hash-1",
    });
    // Even if an editor edited code to code-hash-2 before the first stopped check,
    // the stopped verdict carries ONLY the digest observed while allowed (code-hash-1).
    const narrowed = nextReachVerdict(allowedWithCode, stoppedByBob, true, "code-hash-2");
    expect(narrowed).toEqual({
      verdict: "stopped",
      stoppedFor: "bob@dohc.test",
      narrowed: true,
      wasAllowed: true,
      allowedCodeDigest: "code-hash-1",
    });
    // Removing the editor while code is still code-hash-2 MUST hold, never auto-resume!
    expect(nextReachVerdict(narrowed, allowed, true, "code-hash-2")).toEqual({
      verdict: "held",
      stoppedFor: "bob@dohc.test",
    });
    // When code was unchanged (code-hash-1), auto-resumes even after the narrowed notice was dismissed.
    const dismissed = { ...narrowed, narrowed: undefined };
    expect(nextReachVerdict(dismissed, allowed, true, "code-hash-1")).toEqual({
      verdict: "allowed",
      stoppedFor: null,
      allowedCodeDigest: "code-hash-1",
    });
    // Missing prior allowedCodeDigest prevents auto-resume.
    const noPriorProof = nextReachVerdict(
      { verdict: "allowed", stoppedFor: null },
      stoppedByBob,
      true,
      "code-hash-1",
    );
    expect(noPriorProof.wasAllowed).toBeUndefined();
    expect(nextReachVerdict(noPriorProof, allowed, true, "code-hash-1")).toEqual({
      verdict: "held",
      stoppedFor: "bob@dohc.test",
    });
    // If code files could not be read (codeDigest undefined), hold safely.
    expect(nextReachVerdict(narrowed, allowed, true, undefined)).toEqual({
      verdict: "held",
      stoppedFor: "bob@dohc.test",
    });
    // A disabled automation never records or carries auto-resume proof (an editor cannot enable it and auto-resume).
    const disabledAllowed = nextReachVerdict(undefined, allowed, false, "code-hash-1");
    expect(disabledAllowed).toEqual({ verdict: "allowed", stoppedFor: null });
    const enabledByEditor = nextReachVerdict(disabledAllowed, stoppedByBob, true, "code-hash-1");
    expect(enabledByEditor.wasAllowed).toBeUndefined();
    expect(nextReachVerdict(enabledByEditor, allowed, true, "code-hash-1")).toEqual({
      verdict: "held",
      stoppedFor: "bob@dohc.test",
    });
    // Disabling while stopped clears auto-resume proof so re-enabling holds.
    const disabledWhileStopped = nextReachVerdict(narrowed, stoppedByBob, false, "code-hash-1");
    expect(disabledWhileStopped.wasAllowed).toBeUndefined();
    // Cached-roster checks (allowUpdateCodeDigest=false) preserve an existing digest without trusting new code.
    expect(nextReachVerdict(allowedWithCode, allowed, true, "code-hash-2", false)).toEqual({
      verdict: "allowed",
      stoppedFor: null,
      allowedCodeDigest: "code-hash-1",
    });
    // Cached-roster checks on an unseen step never stamp an unproven allowedCodeDigest.
    expect(nextReachVerdict(undefined, allowed, true, "code-hash-1", false)).toEqual({
      verdict: "allowed",
      stoppedFor: null,
    });
  });
});

describe("verdicts taken from the last host", () => {
  const base = {
    automationId: "collection:Tasks#a",
    definitionHash: "h1",
    step: "0",
    seq: 4,
  } as const;
  const allowedHere = { ...base, verdict: "allowed", stoppedFor: null } as const;
  const stoppedThere = {
    ...base,
    verdict: "stopped",
    stoppedFor: "bob@dohc.test",
    seq: 9,
  } as const;
  const heldThere = { ...base, verdict: "held", stoppedFor: "bob@dohc.test", seq: 9 } as const;

  it("keeps a step stopped or held on either host, and takes an allowed step only where there is none", () => {
    expect(mergedReachVerdict(allowedHere, stoppedThere)).toEqual(stoppedThere);
    expect(mergedReachVerdict(allowedHere, heldThere)).toEqual(heldThere);
    expect(
      mergedReachVerdict({ ...stoppedThere, seq: 2 }, { ...allowedHere, seq: 9 }),
    ).toBeUndefined();
    expect(mergedReachVerdict(allowedHere, { ...allowedHere, seq: 9 })).toBeUndefined();
    expect(mergedReachVerdict(undefined, allowedHere)).toEqual(allowedHere);
    // An incoming held verdict overrides a local stopped verdict with auto-resume proof.
    const stoppedWithProof = {
      ...stoppedThere,
      seq: 2,
      wasAllowed: true as const,
      allowedCodeDigest: "code-hash-1",
    };
    expect(mergedReachVerdict(stoppedWithProof, heldThere)).toEqual(heldThere);
    // An incoming stopped verdict without matching auto-resume proof strips local auto-resume proof.
    expect(mergedReachVerdict(stoppedWithProof, stoppedThere)).toEqual({
      ...stoppedThere,
      seq: 2,
    });
    // An incoming stopped verdict with matching proof keeps local proof intact.
    expect(
      mergedReachVerdict(stoppedWithProof, {
        ...stoppedThere,
        wasAllowed: true,
        allowedCodeDigest: "code-hash-1",
      }),
    ).toBeUndefined();
    // An incoming allowed verdict with missing or differing digest strips stale local digest.
    expect(
      mergedReachVerdict({ ...allowedHere, allowedCodeDigest: "code-hash-1" }, allowedHere),
    ).toEqual(allowedHere);
    expect(
      mergedReachVerdict(
        { ...allowedHere, allowedCodeDigest: "code-hash-1" },
        { ...allowedHere, allowedCodeDigest: "code-hash-2" },
      ),
    ).toEqual(allowedHere);
  });

  it("reads a release's verdicts, and none from anything else", () => {
    expect(
      parseReachHandover({
        version: 2,
        verdicts: [stoppedThere],
        unproven: ["k"],
        unprovenAll: false,
        unprovenPaths: [],
        unprovenFolders: ["Tasks"],
      }),
    ).toEqual({
      version: 2,
      verdicts: [stoppedThere],
      unproven: ["k"],
      unprovenAll: false,
      unprovenPaths: [],
      unprovenFolders: ["Tasks"],
    });
    expect(parseReachHandover({ version: 2, verdicts: [stoppedThere] })).toBeNull();
    expect(parseReachHandover({ version: 2, verdicts: [] })).toBeNull();
    expect(
      parseReachHandover({ version: 2, verdicts: [{ ...stoppedThere, verdict: "maybe" }] }),
    ).toBeNull();
    expect(
      parseReachHandover({
        version: 1,
        verdicts: [stoppedThere],
        unproven: [],
        unprovenAll: false,
        unprovenFolders: ["Tasks"],
      }),
    ).toBeNull();
    expect(parseReachHandover(null)).toBeNull();
  });
});
