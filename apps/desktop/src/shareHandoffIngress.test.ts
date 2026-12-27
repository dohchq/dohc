import { parseShareHandoffUrl } from "@dohc/workspace-contracts/deep-links";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifyShareHandoffArguments,
  createShareHandoffIntentSlot,
  receiveShareHandoffArguments,
} from "./shareHandoffIngress";

const CODE_A = "A".repeat(43);
const RELAY_A = "https://relay-a.example";
const RELAY_B = "https://relay-b.example";
const VALID_URL = `dohc://open/${CODE_A}?relay=${encodeURIComponent(RELAY_A)}`;

const INVALID_URLS = [
  ["coordinate-less form", `dohc://open/${CODE_A}`],
  ["duplicate relay", `${VALID_URL}&relay=${encodeURIComponent(RELAY_B)}`],
  [
    "relay credentials",
    `dohc://open/${CODE_A}?relay=${encodeURIComponent("https://user:pass@relay-a.example")}`,
  ],
] as const;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("share handoff URL parser", () => {
  it.each(INVALID_URLS)("rejects %s", (_label, rawArgument) => {
    expect(parseShareHandoffUrl(rawArgument)).toBeNull();
  });
});

describe("share handoff delivery", () => {
  it("keeps the newest thing asked for, a share link or a canvas invitation", () => {
    const slot = createShareHandoffIntentSlot();
    const invitation = `dohc://canvas/share-1?server=${encodeURIComponent(RELAY_A)}`;
    expect(classifyShareHandoffArguments(["dohc.exe", invitation])).toBe("accepted");
    expect(classifyShareHandoffArguments([`${invitation}&x=1`])).toBe("rejected");
    receiveShareHandoffArguments([VALID_URL], slot);
    expect(receiveShareHandoffArguments(["dohc.exe", invitation], slot)).toBe(true);
    const first = slot.snapshot();
    expect(first.intent).toEqual({ shareId: "share-1", serverUrl: RELAY_A });
    receiveShareHandoffArguments([invitation], slot);
    expect(slot.snapshot().generation).toBe(first.generation);
    receiveShareHandoffArguments([invitation.replace("share-1", "share-2")], slot);
    expect(slot.settle(first.intent!)).toBe(false);
    expect(slot.snapshot().intent).toEqual({ shareId: "share-2", serverUrl: RELAY_A });
  });

  it("does not write accepted or rejected protocol arguments to console recorders", () => {
    const recorders = [
      vi.spyOn(console, "debug").mockImplementation(() => undefined),
      vi.spyOn(console, "info").mockImplementation(() => undefined),
      vi.spyOn(console, "log").mockImplementation(() => undefined),
      vi.spyOn(console, "warn").mockImplementation(() => undefined),
      vi.spyOn(console, "error").mockImplementation(() => undefined),
    ];
    const slot = createShareHandoffIntentSlot();

    receiveShareHandoffArguments([VALID_URL, `${VALID_URL}?must-not-be-recorded=1`], slot);

    for (const recorder of recorders) expect(recorder).not.toHaveBeenCalled();
  });
});
