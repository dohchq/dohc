import { describe, expect, it } from "vitest";
import { shareSkipNoticeLines } from "./shareSkipNotice";

const boundary = {
  code: "share-boundary-violation",
  detail:
    "replicated moment is outside the share boundary: the share granted " +
    "version main, the relay offered version version-other",
};
const malformed = {
  code: "invalid-input",
  detail:
    "invalid replication input: payload exceeds the relay limit: at most " +
    "262144 bytes, offered 300000 bytes",
};

// An authentic shared file over this recipient's content-kind ceiling,
// verbatim from the engine (`RelayError::ShareBlobOverCeiling`).
const oversized = {
  code: "share-blob-over-ceiling",
  detail:
    "shared blob exceeds MAX_CAPTURE_BINARY_FILE_BYTES: limit 5242880 " +
    "bytes, observed 5242881 bytes — docs/report.bin",
};

describe("what a share's skipped ops say", () => {
  it("names the share and its granter for a boundary refusal", () => {
    const [line, ...rest] = shareSkipNoticeLines({ ops: [boundary], more: 0 }, "granter@dohc.test");
    expect(rest).toEqual([]);
    expect(line?.kind).toBe("boundary");
    expect(
      line?.text,
      "a boundary refusal that stops naming the share hides the one cause the reader can act on",
    ).toBe(
      "dohc skipped 1 update outside this share. Ask granter@dohc.test to check what is shared.",
    );
  });

  it("claims no cause and no next step for a malformed refusal", () => {
    const [line, ...rest] = shareSkipNoticeLines(
      { ops: [malformed], more: 0 },
      "granter@dohc.test",
    );
    expect(rest).toEqual([]);
    expect(line?.kind).toBe("malformed");
    expect(
      line?.text,
      "telling the reader to ask the granter about a malformed envelope is a false cause and a false instruction",
    ).toBe("dohc could not apply 1 update this share sent.");
    expect(line?.text).not.toContain("granter@dohc.test");
    expect(line?.text).not.toContain("outside this share");
    expect(
      line?.detail,
      "the persisted detail claims the op was outside the share, contradicting the notice it is attached to",
    ).not.toContain("outside the share boundary");
  });

  it("tells the reader how to recover an update refused for size", () => {
    const [line, ...rest] = shareSkipNoticeLines(
      { ops: [oversized], more: 0 },
      "granter@dohc.test",
    );
    expect(rest).toEqual([]);
    expect(
      line?.kind,
      "an oversized update is classed as unappliable and the reader is told nothing can be done",
    ).toBe("oversized");
    expect(line?.text).toBe(
      "dohc skipped 1 update with files over the size limit. Ask granter@dohc.test to make them smaller and share them again.",
    );
    expect(line?.detail).toContain("MAX_CAPTURE_BINARY_FILE_BYTES");
  });
});
