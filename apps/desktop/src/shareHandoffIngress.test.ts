import { parseShareHandoffUrl } from "@dohc/workspace-contracts/deep-links";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createShareHandoffIntentSlot,
  focusShareHandoffWindow,
  receiveShareHandoffArguments,
  registerShareHandoffProtocol,
} from "./shareHandoffIngress";

const CODE_A = "A".repeat(43);
const RELAY_A = "https://relay-a.example";
const RELAY_B = "https://relay-b.example";
const COORDINATE_URL = `dohc://open/${CODE_A}?relay=${encodeURIComponent(RELAY_A)}`;
const VALID_URL = COORDINATE_URL;

const INVALID_URLS = [
  ["coordinate-less form", `dohc://open/${CODE_A}`],
  ["extra query", `${VALID_URL}&source=browser`],
  ["duplicate relay", `${VALID_URL}&relay=${encodeURIComponent(RELAY_B)}`],
  ["fragment", `${VALID_URL}#handoff`],
  ["credentials", `dohc://user@open/${CODE_A}?relay=${encodeURIComponent(RELAY_A)}`],
  ["port", `dohc://open:443/${CODE_A}?relay=${encodeURIComponent(RELAY_A)}`],
  ["extra path segment", `dohc://open/${CODE_A}/extra?relay=${encodeURIComponent(RELAY_A)}`],
  ["empty path segment", `dohc://open//${CODE_A}?relay=${encodeURIComponent(RELAY_A)}`],
  ["empty code", `dohc://open/?relay=${encodeURIComponent(RELAY_A)}`],
  ["trailing slash", `dohc://open/${CODE_A}/?relay=${encodeURIComponent(RELAY_A)}`],
  ["percent-encoded code", `dohc://open/${"A".repeat(42)}%41?relay=${encodeURIComponent(RELAY_A)}`],
  ["unencoded relay", `dohc://open/${CODE_A}?relay=${RELAY_A}`],
  [
    "relay credentials",
    `dohc://open/${CODE_A}?relay=${encodeURIComponent("https://user:pass@relay-a.example")}`,
  ],
  [
    "relay query",
    `dohc://open/${CODE_A}?relay=${encodeURIComponent("https://relay-a.example?token=secret")}`,
  ],
  [
    "relay fragment",
    `dohc://open/${CODE_A}?relay=${encodeURIComponent("https://relay-a.example#secret")}`,
  ],
  [
    "noncanonical relay host",
    `dohc://open/${CODE_A}?relay=${encodeURIComponent("https://Relay-A.Example/")}`,
  ],
  ["invalid relay encoding", `dohc://open/${CODE_A}?relay=%ZZ`],
  ["leading whitespace", ` ${VALID_URL}`],
  ["trailing whitespace", `${VALID_URL} `],
  ["trailing line feed", `${VALID_URL}\n`],
  ["trailing carriage return", `${VALID_URL}\r`],
  ["wrong scheme", `https://open/${CODE_A}?relay=${encodeURIComponent(RELAY_A)}`],
  ["wrong host", `dohc://handoff/${CODE_A}?relay=${encodeURIComponent(RELAY_A)}`],
  ["single-slash lookalike", `dohc:/open/${CODE_A}?relay=${encodeURIComponent(RELAY_A)}`],
  ["prefixed-scheme lookalike", `xdohc://open/${CODE_A}`],
  ["host-suffix lookalike", `dohc://open.example/${CODE_A}?relay=${encodeURIComponent(RELAY_A)}`],
  ["short code", `dohc://open/${"A".repeat(42)}?relay=${encodeURIComponent(RELAY_A)}`],
  ["long code", `dohc://open/${"A".repeat(44)}?relay=${encodeURIComponent(RELAY_A)}`],
  [
    "forbidden code character",
    `dohc://open/${"A".repeat(42)}.?relay=${encodeURIComponent(RELAY_A)}`,
  ],
  [
    "Unicode case-folding code character",
    `dohc://open/${"A".repeat(42)}K?relay=${encodeURIComponent(RELAY_A)}`,
  ],
] as const;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("share handoff URL parser", () => {
  it("parses the code and canonical issuer relay as one intent", () => {
    expect(parseShareHandoffUrl(COORDINATE_URL)).toEqual({
      code: CODE_A,
      relayUrl: RELAY_A,
    });
  });

  it.each(INVALID_URLS)("rejects %s", (_label, rawArgument) => {
    expect(parseShareHandoffUrl(rawArgument)).toBeNull();
  });
});

describe("share handoff delivery", () => {
  it("ignores an invalid lookalike without changing focus or pending intent", () => {
    const slot = createShareHandoffIntentSlot();
    const calls: string[] = [];
    const window = {
      isMinimized: () => true,
      restore: () => calls.push("restore"),
      show: () => calls.push("show"),
      focus: () => calls.push("focus"),
    };
    expect(receiveShareHandoffArguments([VALID_URL], slot)).toBe(true);

    const accepted = receiveShareHandoffArguments([`${VALID_URL}?lookalike=1`], slot);
    if (accepted) focusShareHandoffWindow(window);

    expect(accepted).toBe(false);
    expect(calls).toEqual([]);
    expect(slot.pending()).toEqual({ code: CODE_A, relayUrl: RELAY_A });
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

describe("share handoff runtime registration", () => {
  it.each([true, false])(
    "leaves the OS handler untouched for isolated QA (defaultApp=%s)",
    (defaultApp) => {
      const setAsDefaultProtocolClient = vi.fn(() => true);
      expect(
        registerShareHandoffProtocol(
          { setAsDefaultProtocolClient },
          {
            platform: "win32",
            defaultApp,
            execPath: "dohc.exe",
            argv: [
              "dohc.exe",
              "--dohc-isolated-test",
              `--user-data-dir=${resolve("isolated-profile")}`,
            ],
          },
        ),
      ).toBe(false);
      expect(setAsDefaultProtocolClient).not.toHaveBeenCalled();
    },
  );

  it.each([
    [],
    ["--user-data-dir=relative"],
    ["--user-data-dir="],
    [`--user-data-dir=${resolve("one")}`, `--user-data-dir=${resolve("two")}`],
  ])("rejects an isolated launch without one absolute profile: %j", (...profileArgs) => {
    const setAsDefaultProtocolClient = vi.fn(() => true);
    expect(() =>
      registerShareHandoffProtocol(
        { setAsDefaultProtocolClient },
        {
          platform: "win32",
          execPath: "dohc.exe",
          argv: ["dohc.exe", "--dohc-isolated-test", ...profileArgs],
        },
      ),
    ).toThrow("one absolute --user-data-dir");
    expect(setAsDefaultProtocolClient).not.toHaveBeenCalled();
  });
});
